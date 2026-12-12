import { describe, expect, it } from 'vitest';
import {
  PriceOverrideError,
  assertOverrideAllowed,
  effectivePriceSen,
} from '../src/domain/pricing.js';

describe('effectivePriceSen', () => {
  it('uses the default price when there is no override', () => {
    expect(effectivePriceSen(1728, null)).toBe(1728);
  });

  it('prefers an admin override', () => {
    expect(effectivePriceSen(1728, 1999)).toBe(1999);
  });
});

describe('assertOverrideAllowed', () => {
  const siblings = [
    { productCode: 'A', priceSen: 1000 },
    { productCode: 'B', priceSen: 3000 },
    { productCode: 'C', priceSen: 7000 },
  ];

  it('accepts a Shopee override that keeps the listing within 7x', () => {
    expect(() =>
      assertOverrideAllowed({ channel: 'SHOPEE', siblings, productCode: 'B', newPriceSen: 2000 }),
    ).not.toThrow();
  });

  it('accepts a price exactly at the 7x boundary', () => {
    expect(() =>
      assertOverrideAllowed({ channel: 'SHOPEE', siblings, productCode: 'C', newPriceSen: 7000 }),
    ).not.toThrow();
  });

  it('rejects a Shopee override that pushes the highest price above 7x the lowest', () => {
    expect(() =>
      assertOverrideAllowed({ channel: 'SHOPEE', siblings, productCode: 'C', newPriceSen: 7001 }),
    ).toThrow(PriceOverrideError);
  });

  it('rejects a Shopee override that pushes the lowest price below a seventh of the highest', () => {
    expect(() =>
      assertOverrideAllowed({ channel: 'SHOPEE', siblings, productCode: 'A', newPriceSen: 999 }),
    ).toThrow(PriceOverrideError); // 7000 / 999 = 7.007
  });

  it('does not apply a ratio limit on Lazada or the website', () => {
    for (const channel of ['LAZADA', 'WEBSITE'] as const) {
      expect(() =>
        assertOverrideAllowed({ channel, siblings, productCode: 'C', newPriceSen: 900000 }),
      ).not.toThrow();
    }
  });

  it.each([0, -5, 12.5])('rejects the invalid price %s', (newPriceSen) => {
    expect(() =>
      assertOverrideAllowed({ channel: 'LAZADA', siblings, productCode: 'A', newPriceSen }),
    ).toThrow(PriceOverrideError);
  });

  it('rejects an unknown variation', () => {
    expect(() =>
      assertOverrideAllowed({ channel: 'SHOPEE', siblings, productCode: 'Z', newPriceSen: 1000 }),
    ).toThrow(/not in this listing/);
  });
});
