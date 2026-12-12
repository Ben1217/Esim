import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildSignature, flattenForSignature, verifySignature } from '../src/provider/signature.js';

const SECRET = 'test-secret';
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

describe('flattenForSignature', () => {
  it('flattens nested objects with dot paths', () => {
    expect(flattenForSignature({ data: { orderInfo: { iccid: '89' } } })).toEqual([
      ['data.orderInfo.iccid', '89'],
    ]);
  });

  it('flattens arrays with the element index in the path', () => {
    const pairs = flattenForSignature({
      data: { data: [{ iccid: '1', iccidOrderList: ['A', 'B'] }] },
    });
    expect(pairs).toEqual([
      ['data.data.0.iccid', '1'],
      ['data.data.0.iccidOrderList.0', 'A'],
      ['data.data.0.iccidOrderList.1', 'B'],
    ]);
  });

  it('skips null, undefined and empty values, and the top-level sign', () => {
    const pairs = flattenForSignature({
      a: null,
      b: undefined,
      c: '',
      d: [],
      e: {},
      sign: 'x',
      f: 0,
    });
    expect(pairs).toEqual([['f', '0']]);
  });

  it('stringifies numbers and booleans', () => {
    expect(flattenForSignature({ n: 1, t: true, x: false })).toEqual([
      ['n', '1'],
      ['t', 'true'],
      ['x', 'false'],
    ]);
  });
});

describe('buildSignature', () => {
  it("reproduces the provider doc's example ordering: bar2foo1foo_bar3foobar4", () => {
    const body = { foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' };
    expect(buildSignature(body, SECRET)).toBe(md5(`${SECRET}bar2foo1foo_bar3foobar4${SECRET}`));
  });

  it('does not depend on the key order of the body', () => {
    expect(buildSignature({ a: 1, b: 2 }, SECRET)).toBe(buildSignature({ b: 2, a: 1 }, SECRET));
  });

  it('returns 32 lowercase hex characters', () => {
    expect(buildSignature({ a: 1 }, SECRET)).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('verifySignature', () => {
  const event = {
    code: '0000',
    msg: 'success',
    timestamp: '2025-11-10T14:26:05Z',
    data: {
      eventType: 1,
      businessType: 'ESIM',
      idempotencyKey: '550e8400-e29b-41d4-a716-446655440000',
      orderInfo: { orderNo: 'PV1', channelOrderNo: 'SHP-1-1', iccid: '8997250230000111194' },
    },
  };
  const signed = { ...event, sign: buildSignature(event, SECRET) };

  it('accepts an untouched event', () => {
    expect(verifySignature(signed, SECRET)).toBe(true);
  });

  it('rejects an event whose body was changed', () => {
    const tampered = {
      ...signed,
      data: { ...signed.data, orderInfo: { ...signed.data.orderInfo, iccid: '1' } },
    };
    expect(verifySignature(tampered, SECRET)).toBe(false);
  });

  it('rejects the wrong secret', () => {
    expect(verifySignature(signed, 'other')).toBe(false);
  });

  it.each([undefined, '', 'short', 123, 'A'.repeat(32)])('rejects a bad sign value %s', (sign) => {
    expect(verifySignature({ ...event, sign }, SECRET)).toBe(false);
  });

  it('rejects a body that is not an object', () => {
    expect(verifySignature(null, SECRET)).toBe(false);
    expect(verifySignature('text', SECRET)).toBe(false);
    expect(verifySignature([], SECRET)).toBe(false);
  });
});
