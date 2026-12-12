import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Provider webhook signature (API doc section 7.5).
 *
 * The doc does not say how arrays are flattened. Rule chosen: an array element is addressed by
 * its index in the dot path (`data.data.0.iccidOrderList.1`). It keeps one `key + value` pair
 * per scalar, is deterministic, and extends the doc's "dot path" rule without inventing a
 * separator. This must be confirmed against the provider before going live.
 */

const SIGN_FIELD = 'sign';
const SIGNATURE_PATTERN = /^[0-9a-f]{32}$/;

type FlatPair = [path: string, value: string];

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

function collect(value: unknown, path: string, pairs: FlatPair[]): void {
  if (isEmpty(value)) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collect(item, `${path}.${index}`, pairs));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      collect(child, `${path}.${key}`, pairs);
    }
    return;
  }
  pairs.push([path, String(value)]);
}

export function flattenForSignature(body: Record<string, unknown>): FlatPair[] {
  const pairs: FlatPair[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (key !== SIGN_FIELD) collect(value, key, pairs);
  }
  return pairs;
}

export function buildSignature(body: Record<string, unknown>, secret: string): string {
  const joined = flattenForSignature(body)
    .map(([path, value]) => `${path}${value}`)
    .sort()
    .join('');
  return createHash('md5').update(`${secret}${joined}${secret}`).digest('hex');
}

export function verifySignature(body: unknown, secret: string): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  const provided = record[SIGN_FIELD];
  if (typeof provided !== 'string' || !SIGNATURE_PATTERN.test(provided)) return false;
  const expected = buildSignature(record, secret);
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
