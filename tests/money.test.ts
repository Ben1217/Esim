import { describe, expect, it } from 'vitest';
import { computeDefaultPriceSen, formatMinor, usdToCents } from '../src/domain/money.js';

describe('usdToCents', () => {
  it.each([
    [10.64, 1064],
    [1.1, 110],
    [0.78, 78],
    ['87.76', 8776],
    [5, 500],
  ])('converts %s USD to %s cents without float drift', (input, expected) => {
    expect(usdToCents(input)).toBe(expected);
  });

  it('rejects values with more than two decimals', () => {
    expect(() => usdToCents(1.005)).toThrow(/decimals/);
  });

  it('rejects negative and non-numeric values', () => {
    expect(() => usdToCents(-1)).toThrow();
    expect(() => usdToCents('abc')).toThrow();
  });
});

describe('computeDefaultPriceSen', () => {
  const defaults = { markup: '1.5', usdMyrRate: '4.00' };

  it('applies cost x 1.5 x 4.00 exactly (README example: 2.88 USD -> 17.28 MYR)', () => {
    expect(computeDefaultPriceSen(288, defaults)).toBe(1728);
  });

  it('follows a changed markup and rate', () => {
    expect(computeDefaultPriceSen(288, { markup: '2', usdMyrRate: '4.5' })).toBe(2592);
  });

  it.each([
    [1, '1.5', '3.00', 5], // 4.5 rounds half up
    [10, '1.25', '4.10', 51], // 51.25 rounds down
    [2, '1.5', '4.10', 12], // 12.3 rounds down
    [1, '1.5', '4.35', 7], // 6.525 rounds up
  ])('rounds half up to the sen: cost %s x %s x %s = %s', (cost, markup, rate, expected) => {
    expect(computeDefaultPriceSen(cost, { markup, usdMyrRate: rate })).toBe(expected);
  });

  it('rejects a non-positive or malformed config', () => {
    expect(() => computeDefaultPriceSen(100, { markup: '0', usdMyrRate: '4' })).toThrow();
    expect(() => computeDefaultPriceSen(100, { markup: '1.5', usdMyrRate: '-4' })).toThrow();
    expect(() => computeDefaultPriceSen(100, { markup: 'x', usdMyrRate: '4' })).toThrow();
  });
});

describe('formatMinor', () => {
  it('formats minor units with two decimals', () => {
    expect(formatMinor(1728)).toBe('17.28');
    expect(formatMinor(5)).toBe('0.05');
    expect(formatMinor(35100)).toBe('351.00');
  });
});
