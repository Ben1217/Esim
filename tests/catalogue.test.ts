import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCatalogue, normalizeProduct, type RawProduct } from '../src/domain/catalogue.js';

const raw: unknown = JSON.parse(readFileSync('data/provider-products.json', 'utf8'));
const products = parseCatalogue(raw);

describe('parseCatalogue', () => {
  it('reads all 570 products with unique codes', () => {
    expect(products).toHaveLength(570);
    expect(new Set(products.map((p) => p.productCode)).size).toBe(570);
  });

  it('counts 5 destinations x 2 types', () => {
    const counts = new Map<string, number>();
    for (const p of products) {
      const key = `${p.destinationKey}|${p.type}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({
      'HK-MO|DAILY_PACK': 120,
      'HK-MO|DATA_PACK': 42,
      'CN|DAILY_PACK': 60,
      'CN|DATA_PACK': 42,
      'VN|DAILY_PACK': 60,
      'VN|DATA_PACK': 42,
      'TH|DAILY_PACK': 60,
      'TH|DATA_PACK': 42,
      'SG|DAILY_PACK': 60,
      'SG|DATA_PACK': 42,
    });
  });

  it('treats Hong Kong & Macau as one destination', () => {
    const hk = products.find((p) => p.destinationKey === 'HK-MO');
    expect(hk?.countryCodes).toEqual(['HK', 'MO']);
    expect(hk?.destinationName).toBe('Hong Kong & Macau');
  });

  it('derives Unlimited from ruleDesc when highSpeed is absent', () => {
    const unlimited = products.filter((p) => p.type === 'DAILY_PACK' && p.allowanceGb === null);
    expect(unlimited).toHaveLength(60);
    expect(unlimited.every((p) => p.destinationKey !== 'HK-MO')).toBe(true);
  });

  it('keeps HK & Macau 100GB/day as a numeric allowance, not Unlimited', () => {
    const big = products.filter((p) => p.destinationKey === 'HK-MO' && p.allowanceGb === 100);
    expect(big).toHaveLength(30);
  });

  it('stores cost as integer USD cents', () => {
    const sample = products.find((p) => p.productCode === 'A-0136-ES-AU-ab2-D-13D/60D-1GB');
    expect(sample?.costUsdCents).toBe(672);
    expect(products.every((p) => Number.isInteger(p.costUsdCents) && p.costUsdCents > 0)).toBe(
      true,
    );
  });

  it('leaves the five fields missing from the provider data as null', () => {
    const p = products[0]!;
    expect([p.mccList, p.periodType, p.limitSpeed, p.cardType, p.lastModifiedTime]).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('rejects an envelope that is not a successful provider response', () => {
    expect(() => parseCatalogue({ code: '2000', msg: 'busy', data: null })).toThrow();
  });
});

describe('normalizeProduct', () => {
  const base: RawProduct = {
    productCode: 'X-1',
    productName: '[eSIM] Thailand 10GB/7 Days (60-Day Validity)',
    productType: 'DATA_PACK',
    countryCodeList: ['TH'],
    netPrice: 10.64,
    usagePeriod: 7,
    validityPeriod: 60,
    dataLimited: 'Y',
    dataTotal: 10,
    dataUnit: 'GB',
    ruleDesc: '10GB high-speed data in total, valid until used up or expired',
    activeType: 'AUTO_ACTIVATE',
  };

  it('produces a stable content hash that changes when the price changes', () => {
    const a = normalizeProduct(base);
    expect(normalizeProduct({ ...base }).contentHash).toBe(a.contentHash);
    expect(normalizeProduct({ ...base, netPrice: 10.65 }).contentHash).not.toBe(a.contentHash);
  });

  it('rejects a product whose allowance cannot be determined', () => {
    expect(() =>
      normalizeProduct({
        ...base,
        productType: 'DAILY_PACK',
        dataLimited: 'N',
        dataTotal: undefined,
        dataUnit: undefined,
        ruleDesc: 'something odd',
      }),
    ).toThrow(/allowance/i);
  });

  it('rejects an unknown destination', () => {
    expect(() => normalizeProduct({ ...base, countryCodeList: ['JP'] })).toThrow(/destination/i);
  });
});
