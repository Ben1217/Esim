/**
 * Money is kept in integer minor units: USD cents for provider costs, MYR sen for prices.
 * The markup and the exchange rate are decimal strings, multiplied with BigInt, so no
 * floating point value ever touches an amount.
 */

const DECIMAL_PATTERN = /^\d+(\.\d+)?$/;
const RATE_SCALE_DIGITS = 6;
const RATE_SCALE = 10n ** BigInt(RATE_SCALE_DIGITS);
const MINOR_UNITS_PER_MAJOR = 100;

export interface PricingConfig {
  /** Selling price = cost x markup, e.g. "1.5". */
  markup: string;
  /** MYR per 1 USD, e.g. "4.00". */
  usdMyrRate: string;
}

export function usdToCents(value: number | string): number {
  const text = typeof value === 'number' ? String(value) : value.trim();
  if (!DECIMAL_PATTERN.test(text)) {
    throw new Error(`Invalid USD amount: ${text}`);
  }
  const [whole = '0', fraction = ''] = text.split('.');
  if (fraction.length > 2) {
    throw new Error(`USD amount has more than two decimals: ${text}`);
  }
  return Number(whole) * MINOR_UNITS_PER_MAJOR + Number(fraction.padEnd(2, '0'));
}

function parseScaled(value: string, label: string): bigint {
  const text = value.trim();
  if (!DECIMAL_PATTERN.test(text)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  const [whole = '0', fraction = ''] = text.split('.');
  if (fraction.length > RATE_SCALE_DIGITS) {
    throw new Error(`${label} has more than ${RATE_SCALE_DIGITS} decimals: "${value}"`);
  }
  const scaled = BigInt(whole) * RATE_SCALE + BigInt(fraction.padEnd(RATE_SCALE_DIGITS, '0'));
  if (scaled <= 0n) {
    throw new Error(`${label} must be greater than zero`);
  }
  return scaled;
}

/** cost (USD cents) x markup x rate = price (MYR sen), rounded half up to the sen. */
export function computeDefaultPriceSen(costUsdCents: number, config: PricingConfig): number {
  if (!Number.isInteger(costUsdCents) || costUsdCents < 0) {
    throw new Error(`Cost must be a non-negative integer of cents, got ${costUsdCents}`);
  }
  const markup = parseScaled(config.markup, 'markup');
  const rate = parseScaled(config.usdMyrRate, 'USD to MYR rate');
  const numerator = BigInt(costUsdCents) * markup * rate;
  const denominator = RATE_SCALE * RATE_SCALE;
  return Number((numerator * 2n + denominator) / (2n * denominator));
}

/** Converts USD cents to MYR sen with the same rounding as the selling price. */
export function convertUsdCentsToMyrSen(usdCents: number, usdMyrRate: string): number {
  return computeDefaultPriceSen(usdCents, { markup: '1', usdMyrRate });
}

export function formatMinor(minorUnits: number): string {
  const sign = minorUnits < 0 ? '-' : '';
  const absolute = Math.abs(minorUnits);
  const whole = Math.trunc(absolute / MINOR_UNITS_PER_MAJOR);
  const fraction = String(absolute % MINOR_UNITS_PER_MAJOR).padStart(2, '0');
  return `${sign}${whole}.${fraction}`;
}
