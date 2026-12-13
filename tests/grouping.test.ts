import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCatalogue } from '../src/domain/catalogue.js';
import {
  CHANNEL_LIMITS,
  findListingViolations,
  findPlanViolations,
  groupCatalogue,
  type CatalogueEntry,
  type ListingPlan,
} from '../src/domain/grouping.js';
import { toCatalogueEntries } from '../src/domain/entries.js';
import { CHANNELS, type Channel } from '../src/domain/types.js';

const catalogue = parseCatalogue(JSON.parse(readFileSync('data/provider-products.json', 'utf8')));
const entries = toCatalogueEntries(catalogue);

const plans = Object.fromEntries(CHANNELS.map((c) => [c, groupCatalogue(entries, c)])) as Record<
  Channel,
  ListingPlan[]
>;

describe('groupCatalogue: every channel', () => {
  it.each(CHANNELS)('%s: covers each product exactly once and drops none', (channel) => {
    expect(findPlanViolations(entries, plans[channel], CHANNEL_LIMITS[channel])).toEqual([]);
    const placed = plans[channel].flatMap((l) => l.variations.map((v) => v.productCode));
    expect(placed).toHaveLength(570);
  });

  it.each(CHANNELS)('%s: every listing respects its platform limits', (channel) => {
    for (const listing of plans[channel]) {
      expect(findListingViolations(listing, CHANNEL_LIMITS[channel]), listing.title).toEqual([]);
    }
  });

  it.each(CHANNELS)('%s: is deterministic', (channel) => {
    expect(groupCatalogue(entries, channel)).toEqual(plans[channel]);
  });
});

describe('groupCatalogue: counts and shape', () => {
  it('uses one listing per destination and type on the website', () => {
    expect(plans.WEBSITE).toHaveLength(10);
  });

  it('needs the minimum number of listings on Shopee and Lazada', () => {
    expect(plans.SHOPEE).toHaveLength(35);
    expect(plans.LAZADA).toHaveLength(15);
  });

  it('never mixes Unlimited with GB allowances on a marketplace', () => {
    for (const channel of ['SHOPEE', 'LAZADA'] as const) {
      for (const listing of plans[channel]) {
        const values = listing.variations.map((v) => v.allowanceLabel);
        const hasUnlimited = values.includes('Unlimited');
        expect(!hasUnlimited || values.every((v) => v === 'Unlimited'), listing.title).toBe(true);
      }
    }
  });

  it('uses at most two tiers and unique variation pairs per listing', () => {
    for (const channel of CHANNELS) {
      for (const listing of plans[channel]) {
        expect(listing.tiers).toHaveLength(2);
        const pairs = listing.variations.map((v) => `${v.tier1Value}|${v.tier2Value}`);
        expect(new Set(pairs).size).toBe(pairs.length);
      }
    }
  });

  it('titles listings in the README style', () => {
    const titles = plans.SHOPEE.map((l) => l.title);
    expect(titles.some((t) => /^China Unlimited Data, \d+–\d+ Days$/.test(t))).toBe(true);
    expect(titles.some((t) => /^China Daily 1GB\/2GB\/3GB, \d+–\d+ Days$/.test(t))).toBe(true);
    expect(titles.some((t) => /^China Data Plan .*GB, 3–30 Days$/.test(t))).toBe(true);
  });

  it('lets the website carry Unlimited as an ordinary allowance value', () => {
    const china = plans.WEBSITE.find((l) => l.destinationKey === 'CN' && l.type === 'DAILY_PACK');
    expect(china?.variations).toHaveLength(60);
    expect(china?.tiers[0].values).toEqual(['1GB', '2GB', '3GB', 'Unlimited']);
  });
});

describe('README China examples are valid Shopee listings', () => {
  const cn = entries.filter((e) => e.destinationKey === 'CN');
  const shopee = CHANNEL_LIMITS.SHOPEE;

  function ratioAndCount(type: string, gbs: (number | null)[], days: number[]) {
    const cells = cn.filter(
      (e) => e.type === type && gbs.includes(e.allowanceGb) && days.includes(e.usagePeriod),
    );
    const prices = cells.map((c) => c.priceSen);
    return {
      count: cells.length,
      min: Math.min(...prices),
      max: Math.max(...prices),
      ratio: Math.max(...prices) / Math.min(...prices),
    };
  }

  it.each([
    ['DAILY_PACK', [1, 2, 3], [4, 5, 6, 7, 8, 9, 10, 12], 24, 1728, 11388],
    ['DAILY_PACK', [null], [3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20], 11, 5484, 35100],
    ['DATA_PACK', [1, 3, 5], [3, 5, 7, 10, 15, 30], 18, 732, 3144],
    ['DATA_PACK', [10, 20, 30, 50], [3, 5, 7, 10, 15, 30], 24, 4392, 23040],
  ] as const)('%s %j matches the README table', (type, gbs, days, count, min, max) => {
    const r = ratioAndCount(type, [...gbs], [...days]);
    expect(r).toMatchObject({ count, min, max });
    expect(r.count).toBeLessThanOrEqual(shopee.maxSkus!);
    expect(r.ratio).toBeLessThanOrEqual(shopee.maxPriceRatio!);
  });
});

describe('groupCatalogue: edge cases', () => {
  const entry = (
    code: string,
    gb: number | null,
    days: number,
    priceSen: number,
  ): CatalogueEntry => ({
    productCode: code,
    destinationKey: 'TH',
    destinationName: 'Thailand',
    type: 'DAILY_PACK',
    allowanceGb: gb,
    usagePeriod: days,
    priceSen,
  });

  it('splits a range that exceeds 7x into separate Shopee listings', () => {
    const wide = [entry('a', 1, 1, 100), entry('b', 1, 2, 500), entry('c', 1, 3, 800)];
    const listings = groupCatalogue(wide, 'SHOPEE');
    expect(listings).toHaveLength(2);
    expect(findPlanViolations(wide, listings, CHANNEL_LIMITS.SHOPEE)).toEqual([]);
  });

  it('keeps the same range together on Lazada, which has no ratio limit', () => {
    const wide = [entry('a', 1, 1, 100), entry('b', 1, 2, 500), entry('c', 1, 3, 800)];
    expect(groupCatalogue(wide, 'LAZADA')).toHaveLength(1);
  });

  it('allows a price exactly 7x the lowest in one Shopee listing', () => {
    const edge = [entry('a', 1, 1, 100), entry('b', 1, 2, 700)];
    expect(groupCatalogue(edge, 'SHOPEE')).toHaveLength(1);
  });

  it('is safe with a hole in the grid (a delisted product)', () => {
    const holey = [entry('a', 1, 1, 100), entry('b', 1, 2, 120), entry('c', 2, 2, 150)];
    const listings = groupCatalogue(holey, 'SHOPEE');
    expect(findPlanViolations(holey, listings, CHANNEL_LIMITS.SHOPEE)).toEqual([]);
    // Every listing stays a full grid: no Data x Days choice that has no product behind it.
    for (const listing of listings) {
      const [tier1, tier2] = listing.tiers;
      expect(listing.variations).toHaveLength(tier1.values.length * tier2.values.length);
    }
  });

  it('flags a listing whose tiers offer a combination that has no variation', () => {
    const holey = [entry('a', 1, 1, 100), entry('b', 1, 2, 120), entry('c', 2, 2, 150)];
    const listing: ListingPlan = {
      channel: 'LAZADA',
      destinationKey: 'TH',
      type: 'DAILY_PACK',
      title: 'Thailand Daily 1GB/2GB, 1–2 Days',
      tiers: [
        { name: 'Data', values: ['1GB', '2GB'] },
        { name: 'Days', values: ['1', '2'] },
      ],
      variations: holey.map((e) => ({
        productCode: e.productCode,
        allowanceLabel: `${e.allowanceGb}GB`,
        days: e.usagePeriod,
        tier1Value: `${e.allowanceGb}GB`,
        tier2Value: String(e.usagePeriod),
        priceSen: e.priceSen,
      })),
    };
    expect(findListingViolations(listing, CHANNEL_LIMITS.LAZADA).join(' ')).toMatch(
      /3 variations do not fill the 2×2 tier grid/,
    );
  });

  it('detects a coverage violation when a product is missing from the plan', () => {
    const e = [entry('a', 1, 1, 100), entry('b', 1, 2, 120)];
    const plan = groupCatalogue(e, 'LAZADA');
    plan[0]!.variations.pop();
    expect(findPlanViolations(e, plan, CHANNEL_LIMITS.LAZADA).join(' ')).toMatch(/missing/i);
  });

  it('detects a SKU-cap violation', () => {
    const e = Array.from({ length: 61 }, (_, i) => entry(`p${i}`, 1, i + 1, 100));
    const listing = groupCatalogue(e, 'WEBSITE')[0]!;
    expect(findListingViolations(listing, CHANNEL_LIMITS.LAZADA).join(' ')).toMatch(/60/);
  });
});
