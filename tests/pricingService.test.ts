import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PRICING } from '../src/domain/entries.js';
import { InMemoryMarketplaceGateway } from '../src/marketplace/gateway.js';
import { ConflictError, ValidationError } from '../src/services/errors.js';
import { listListings, rebuildListings } from '../src/services/listingService.js';
import { ingestOrder } from '../src/services/orders.js';
import {
  clearPriceOverride,
  getPricingConfig,
  processPriceSyncs,
  setPriceOverride,
  updatePricingConfig,
} from '../src/services/pricingService.js';
import { closeTestDb, resetDatabase, testDb } from './helpers/db.js';
import { resetTransactionalData, seedCatalogue } from './helpers/fixtures.js';

const db = testDb();

beforeAll(async () => {
  await resetDatabase(db);
  await seedCatalogue(db);
});
beforeEach(() => resetTransactionalData(db));
afterAll(() => closeTestDb());

/** A Shopee listing whose price range leaves room to move inside the 7x limit. */
async function roomyShopeeListing() {
  const listings = await listListings(db, 'SHOPEE');
  const listing = listings.find((l) => {
    const prices = l.variations.map((v) => v.priceSen);
    return Math.max(...prices) / Math.min(...prices) < 6 && Math.min(...prices) > 100;
  });
  if (!listing) throw new Error('no suitable listing');
  const sorted = [...listing.variations].sort((a, b) => a.priceSen - b.priceSen);
  return { listing, lowest: sorted[0]!, highest: sorted[sorted.length - 1]! };
}

describe('stored listings', () => {
  it('create the planned number of listings and place every product once per channel', async () => {
    for (const [channel, listings] of [
      ['WEBSITE', 10],
      ['SHOPEE', 35],
      ['LAZADA', 15],
    ] as const) {
      expect(await db.listing.count({ where: { channel } })).toBe(listings);
      expect(await db.variation.count({ where: { channel } })).toBe(570);
    }
    expect(
      new Set((await db.variation.findMany({ select: { sku: true } })).map((v) => v.sku)).size,
    ).toBe(1710);
  });

  it('keep every Shopee listing within 7x and 50 SKUs and every Lazada listing within 60 SKUs', async () => {
    for (const l of await listListings(db, 'SHOPEE')) {
      const prices = l.variations.map((v) => v.priceSen);
      expect(l.variations.length).toBeLessThanOrEqual(50);
      expect(Math.max(...prices)).toBeLessThanOrEqual(7 * Math.min(...prices));
    }
    for (const l of await listListings(db, 'LAZADA')) {
      expect(l.variations.length).toBeLessThanOrEqual(60);
    }
  });

  it('can be rebuilt while no order uses them, and refuse once an order does', async () => {
    await expect(rebuildListings(db, 'SHOPEE', DEFAULT_PRICING)).resolves.toEqual({
      listings: 35,
      variations: 570,
    });
    const variation = await db.variation.findFirstOrThrow({ where: { channel: 'LAZADA' } });
    await ingestOrder(db, {
      channel: 'LAZADA',
      externalOrderId: 'L1',
      items: [{ sku: variation.sku, quantity: 1 }],
    });
    await expect(rebuildListings(db, 'LAZADA', DEFAULT_PRICING)).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(await db.variation.count({ where: { channel: 'LAZADA' } })).toBe(570);
  });
});

describe('price overrides', () => {
  it('lets an admin set a different price on each channel for the same product', async () => {
    const web = await db.variation.findFirstOrThrow({
      where: { channel: 'WEBSITE' },
      include: { product: true },
    });
    const shopee = await db.variation.findFirstOrThrow({
      where: { channel: 'SHOPEE', productId: web.productId },
    });
    await setPriceOverride(db, {
      channel: 'WEBSITE',
      sku: web.sku,
      priceSen: 1234,
      actor: 'admin',
    });
    const priceOf = async (channel: 'WEBSITE' | 'SHOPEE', sku: string) =>
      (await listListings(db, channel)).flatMap((l) => l.variations).find((v) => v.sku === sku);
    expect(await priceOf('WEBSITE', web.sku)).toMatchObject({
      priceSen: 1234,
      priceSource: 'OVERRIDE',
    });
    expect(await priceOf('SHOPEE', shopee.sku)).toMatchObject({ priceSource: 'DEFAULT' });
  });

  it('does not queue a platform push for the website', async () => {
    const web = await db.variation.findFirstOrThrow({ where: { channel: 'WEBSITE' } });
    await setPriceOverride(db, { channel: 'WEBSITE', sku: web.sku, priceSen: 999, actor: 'admin' });
    expect(await db.priceSync.count()).toBe(0);
  });

  it('pushes a Shopee price change to the platform, and keeps it pending if the push fails', async () => {
    const { lowest } = await roomyShopeeListing();
    const newPrice = lowest.priceSen + 50;
    await setPriceOverride(db, {
      channel: 'SHOPEE',
      sku: lowest.sku,
      priceSen: newPrice,
      actor: 'admin',
    });
    const gateway = new InMemoryMarketplaceGateway();
    gateway.failPushes = 1;

    expect(await processPriceSyncs(db, gateway)).toEqual({ sent: 0, failed: 1 });
    expect((await db.priceSync.findFirstOrThrow()).status).toBe('PENDING');
    expect(await processPriceSyncs(db, gateway)).toEqual({ sent: 1, failed: 0 });
    expect(gateway.pushed).toEqual([
      { channel: 'SHOPEE', sku: lowest.sku, externalId: null, priceSen: newPrice },
    ]);
    expect(await processPriceSyncs(db, gateway)).toEqual({ sent: 0, failed: 0 });
  });

  it('never leaves an older price live when a failed push is retried after a newer change', async () => {
    const { lowest } = await roomyShopeeListing();
    const olderPrice = lowest.priceSen + 50;
    const newerPrice = lowest.priceSen + 80;
    await setPriceOverride(db, {
      channel: 'SHOPEE',
      sku: lowest.sku,
      priceSen: olderPrice,
      actor: 'admin',
    });
    await setPriceOverride(db, {
      channel: 'SHOPEE',
      sku: lowest.sku,
      priceSen: newerPrice,
      actor: 'admin',
    });
    const gateway = new InMemoryMarketplaceGateway();
    gateway.failPushes = 1; // the platform rejects the first push, e.g. a brief outage

    for (let run = 0; run < 3; run++) await processPriceSyncs(db, gateway);

    // Only the current price ever reaches the platform, so the last price it holds is the newest.
    expect(gateway.pushed.filter((p) => p.sku === lowest.sku).map((p) => p.priceSen)).toEqual([
      newerPrice,
    ]);
    expect(await db.priceSync.count({ where: { status: 'PENDING' } })).toBe(0);
  });

  it('does not push anything when the override equals the current price', async () => {
    const { lowest } = await roomyShopeeListing();
    await setPriceOverride(db, {
      channel: 'SHOPEE',
      sku: lowest.sku,
      priceSen: lowest.priceSen,
      actor: 'admin',
    });
    expect(await db.priceSync.count()).toBe(0);
  });

  it('refuses a Shopee price that breaks the 7x limit and leaves the data unchanged', async () => {
    const { lowest, highest } = await roomyShopeeListing();
    await expect(
      setPriceOverride(db, {
        channel: 'SHOPEE',
        sku: highest.sku,
        priceSen: lowest.priceSen * 7 + 1,
        actor: 'admin',
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await db.priceOverride.count()).toBe(0);
    expect(await db.priceSync.count()).toBe(0);
  });

  it('applies the same big price on Lazada, which has no ratio limit', async () => {
    const variation = await db.variation.findFirstOrThrow({ where: { channel: 'LAZADA' } });
    await expect(
      setPriceOverride(db, {
        channel: 'LAZADA',
        sku: variation.sku,
        priceSen: 99_999_999,
        actor: 'admin',
      }),
    ).resolves.toBeDefined();
  });

  it('never lets two simultaneous overrides jointly break the Shopee limit', async () => {
    const { lowest, highest } = await roomyShopeeListing();
    const results = await Promise.allSettled([
      setPriceOverride(db, {
        channel: 'SHOPEE',
        sku: highest.sku,
        priceSen: lowest.priceSen * 7,
        actor: 'a',
      }),
      setPriceOverride(db, {
        channel: 'SHOPEE',
        sku: lowest.sku,
        priceSen: lowest.priceSen - 1,
        actor: 'b',
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const prices = (await listListings(db, 'SHOPEE'))
      .find((l) => l.variations.some((v) => v.sku === lowest.sku))!
      .variations.map((v) => v.priceSen);
    expect(Math.max(...prices)).toBeLessThanOrEqual(7 * Math.min(...prices));
  });

  it('returns to the default price when an override is cleared, and pushes that too', async () => {
    const { lowest } = await roomyShopeeListing();
    await setPriceOverride(db, {
      channel: 'SHOPEE',
      sku: lowest.sku,
      priceSen: lowest.priceSen + 10,
      actor: 'admin',
    });
    await clearPriceOverride(db, { channel: 'SHOPEE', sku: lowest.sku });
    const syncs = await db.priceSync.findMany({ orderBy: { id: 'asc' } });
    expect(syncs.map((s) => s.reason)).toEqual(['OVERRIDE', 'OVERRIDE_CLEARED']);
    expect(syncs[1]?.priceSen).toBe(lowest.priceSen);
  });
});

describe('pricing rule (markup and exchange rate)', () => {
  it('starts at cost x 1.5 at 4.00 and is configurable', async () => {
    expect(await getPricingConfig(db)).toEqual({ markup: '1.5', usdMyrRate: '4' });
    const result = await updatePricingConfig(db, { usdMyrRate: '4.5' });
    expect(result.config.usdMyrRate).toBe('4.5');
  });

  it('re-prices non-overridden marketplace variations, keeps overrides, and queues pushes', async () => {
    const { lowest } = await roomyShopeeListing();
    await setPriceOverride(db, {
      channel: 'SHOPEE',
      sku: lowest.sku,
      priceSen: lowest.priceSen + 7,
      actor: 'admin',
    });
    await db.priceSync.deleteMany();

    const { queuedPriceSyncs } = await updatePricingConfig(db, { usdMyrRate: '4.5' });
    expect(queuedPriceSyncs).toBe(570 * 2 - 1); // Shopee + Lazada, minus the overridden one
    expect(await db.priceSync.count({ where: { channel: 'WEBSITE' } })).toBe(0);
    expect(await db.priceSync.count({ where: { variation: { sku: lowest.sku } } })).toBe(0);
    const after = (await listListings(db, 'SHOPEE'))
      .flatMap((l) => l.variations)
      .find((v) => v.sku === lowest.sku);
    expect(after).toMatchObject({ priceSen: lowest.priceSen + 7, priceSource: 'OVERRIDE' });
  });

  it('keeps the old exchange rate on orders already placed', async () => {
    const variation = await db.variation.findFirstOrThrow({ where: { channel: 'WEBSITE' } });
    const { order } = await ingestOrder(db, {
      channel: 'WEBSITE',
      externalOrderId: 'fx-1',
      items: [{ sku: variation.sku, quantity: 1 }],
    });
    await updatePricingConfig(db, { usdMyrRate: '5' });
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: order.id } })).fxUsdMyrRate.toFixed(),
    ).toBe('4');
  });

  it('refuses a zero or malformed rate', async () => {
    await expect(updatePricingConfig(db, { usdMyrRate: '0' })).rejects.toThrow();
    await expect(updatePricingConfig(db, { markup: 'abc' })).rejects.toThrow();
    expect(await getPricingConfig(db)).toEqual({ markup: '1.5', usdMyrRate: '4' });
  });
});
