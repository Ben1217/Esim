import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryMarketplaceGateway } from '../src/marketplace/gateway.js';
import { ConflictError, ValidationError } from '../src/services/errors.js';
import { processPendingPurchases, retryFailedUnit } from '../src/services/fulfilment.js';
import {
  ingestOrder,
  pollMarketplaceOrders,
  type IngestOrderInput,
} from '../src/services/orders.js';
import { closeTestDb, resetDatabase, testDb } from './helpers/db.js';
import {
  newContext,
  pickVariation,
  resetTransactionalData,
  runPurchases,
  seedCatalogue,
} from './helpers/fixtures.js';

const db = testDb();
const ctx = newContext(db);
let thSku: string;
let cnSku: string;

beforeAll(async () => {
  await resetDatabase(db);
  await seedCatalogue(db);
  thSku = (await pickVariation(db, 'WEBSITE', 'TH')).sku;
  cnSku = (await pickVariation(db, 'WEBSITE', 'CN', 'DAILY_PACK')).sku;
});
beforeEach(async () => {
  await resetTransactionalData(db);
  ctx.provider.bought.clear();
  ctx.provider.calls.length = 0;
  ctx.clock = new Date(Date.now() + 24 * 60 * 60 * 1000);
});
afterAll(() => closeTestDb());

const websiteOrder = (
  key: string,
  overrides: Partial<IngestOrderInput> = {},
): IngestOrderInput => ({
  channel: 'WEBSITE',
  externalOrderId: key,
  buyerEmail: 'buyer@example.com',
  items: [
    { sku: thSku, quantity: 3 },
    { sku: cnSku, quantity: 1 },
  ],
  ...overrides,
});

describe('accepting an order', () => {
  it('creates one unit and one pending purchase per eSIM, each with its own idempotency key', async () => {
    const { order, created } = await ingestOrder(db, websiteOrder('key-1'));
    expect(created).toBe(true);
    expect(order.units).toHaveLength(4);
    expect(order.units.map((u) => u.unitNo)).toEqual([1, 2, 3, 4]);
    expect(new Set(order.units.map((u) => u.channelOrderNo)).size).toBe(4);
    expect(order.units.every((u) => u.channelOrderNo.length <= 100)).toBe(true);

    const purchases = await db.providerPurchase.findMany();
    expect(purchases).toHaveLength(4);
    expect(new Set(purchases.map((p) => p.idempotencyKey)).size).toBe(4);
    expect(purchases.every((p) => p.status === 'PENDING')).toBe(true);
  });

  it('prices website orders itself and ignores a price sent by the client', async () => {
    const { order } = await ingestOrder(
      db,
      websiteOrder('key-2', { items: [{ sku: thSku, quantity: 1, unitPriceSen: 1 }] }),
    );
    expect(order.items[0]?.unitPriceSen).toBeGreaterThan(1);
    expect(order.totalSen).toBe(order.items[0]?.unitPriceSen);
  });

  it('keeps the price the marketplace buyer actually paid', async () => {
    const shopeeSku = (await pickVariation(db, 'SHOPEE', 'TH')).sku;
    const { order } = await ingestOrder(db, {
      channel: 'SHOPEE',
      externalOrderId: 'SHP-1',
      items: [{ sku: shopeeSku, quantity: 2, unitPriceSen: 999, externalItemId: 'I1' }],
    });
    expect(order.items[0]?.unitPriceSen).toBe(999);
    expect(order.totalSen).toBe(1998);
  });

  it('snapshots the exchange rate on the order and the cost on each unit', async () => {
    const { order } = await ingestOrder(db, websiteOrder('key-3'));
    const stored = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.fxUsdMyrRate.toFixed()).toBe('4');
    expect(order.units.every((u) => u.costUsdCents > 0)).toBe(true);
  });

  it('rejects an unknown sku, a bad quantity and an empty order', async () => {
    await expect(
      ingestOrder(db, websiteOrder('k', { items: [{ sku: 'WEB-NOPE', quantity: 1 }] })),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      ingestOrder(db, websiteOrder('k', { items: [{ sku: thSku, quantity: 0 }] })),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(ingestOrder(db, websiteOrder('k', { items: [] }))).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await db.order.count()).toBe(0);
  });

  it('refuses a sku from another channel', async () => {
    const shopeeSku = (await pickVariation(db, 'SHOPEE', 'TH')).sku;
    await expect(
      ingestOrder(db, websiteOrder('k', { items: [{ sku: shopeeSku, quantity: 1 }] })),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a product the provider no longer sells', async () => {
    const variation = await pickVariation(db, 'WEBSITE', 'TH');
    await db.providerProduct.update({
      where: { id: variation.productId },
      data: { status: 'DELISTED' },
    });
    await expect(
      ingestOrder(db, websiteOrder('k', { items: [{ sku: variation.sku, quantity: 1 }] })),
    ).rejects.toBeInstanceOf(ValidationError);
    await db.providerProduct.update({
      where: { id: variation.productId },
      data: { status: 'ACTIVE' },
    });
  });
});

describe('the same order arriving twice', () => {
  it('returns the original order for a repeated website Idempotency-Key', async () => {
    const first = await ingestOrder(db, websiteOrder('same-key'));
    const second = await ingestOrder(db, websiteOrder('same-key'));
    expect(second.created).toBe(false);
    expect(second.order.id).toBe(first.order.id);
    expect(await db.order.count()).toBe(1);
    expect(await db.providerPurchase.count()).toBe(4);
  });

  it('answers 409 when a website key is reused for a different order', async () => {
    await ingestOrder(db, websiteOrder('same-key'));
    await expect(
      ingestOrder(db, websiteOrder('same-key', { items: [{ sku: thSku, quantity: 1 }] })),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('creates exactly one order when ten identical requests race', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => ingestOrder(db, websiteOrder('race-key'))),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const ids = new Set(
      results.map((r) => (r as PromiseFulfilledResult<{ order: { id: number } }>).value.order.id),
    );
    expect(ids.size).toBe(1);
    expect(await db.order.count()).toBe(1);
    expect(await db.orderUnit.count()).toBe(4);
    expect(await db.providerPurchase.count()).toBe(4);
  });

  it('treats a Shopee webhook and a later poll of the same order as one order', async () => {
    const sku = (await pickVariation(db, 'SHOPEE', 'TH')).sku;
    const pushed: IngestOrderInput = {
      channel: 'SHOPEE',
      externalOrderId: 'SHP-77',
      items: [{ sku, quantity: 1, unitPriceSen: 1200, externalItemId: 'I1' }],
    };
    await ingestOrder(db, pushed);
    const gateway = new InMemoryMarketplaceGateway();
    // The poll sees the same order with an extra field the webhook did not carry.
    gateway.polled.push({ ...pushed, buyerName: 'Ali', placedAt: new Date() });
    const polled = await pollMarketplaceOrders(db, gateway, 'SHOPEE', new Date(0));
    expect(polled).toEqual({ created: 0, existing: 1 });
    expect(await db.order.count()).toBe(1);
  });

  it('keeps the same external id on two channels as two different orders', async () => {
    const shopee = (await pickVariation(db, 'SHOPEE', 'TH')).sku;
    const lazada = (await pickVariation(db, 'LAZADA', 'TH')).sku;
    await ingestOrder(db, {
      channel: 'SHOPEE',
      externalOrderId: 'X1',
      items: [{ sku: shopee, quantity: 1 }],
    });
    await ingestOrder(db, {
      channel: 'LAZADA',
      externalOrderId: 'X1',
      items: [{ sku: lazada, quantity: 1 }],
    });
    expect(await db.order.count()).toBe(2);
  });
});

describe('buying from the provider', () => {
  it('buys exactly one eSIM per unit and never again on later runs', async () => {
    await ingestOrder(db, websiteOrder('buy-1'));
    expect(await runPurchases(ctx)).toEqual({ sent: 4, failed: 0, retrying: 0 });
    expect(ctx.provider.bought.size).toBe(4);
    expect(await runPurchases(ctx)).toEqual({ sent: 0, failed: 0, retrying: 0 });
    expect(ctx.provider.calls).toHaveLength(4);
    const units = await db.orderUnit.findMany();
    expect(units.every((u) => u.status === 'AWAITING_ESIM')).toBe(true);
  });

  it('sends the unit channelOrderNo and the stored idempotency key to the provider', async () => {
    const { order } = await ingestOrder(
      db,
      websiteOrder('buy-2', { items: [{ sku: thSku, quantity: 1 }] }),
    );
    await runPurchases(ctx);
    const purchase = await db.providerPurchase.findFirstOrThrow();
    expect(ctx.provider.calls[0]).toMatchObject({
      channelOrderNo: order.units[0]?.channelOrderNo,
      idempotencyKey: purchase.idempotencyKey,
    });
  });

  it('does not double-buy when two workers run at the same time', async () => {
    await ingestOrder(db, websiteOrder('buy-3', { items: [{ sku: thSku, quantity: 6 }] }));
    const farFuture = new Date(Date.now() + 86_400_000);
    await Promise.all([
      processPendingPurchases(db, ctx.provider, { now: farFuture }),
      processPendingPurchases(db, ctx.provider, { now: farFuture }),
      processPendingPurchases(db, ctx.provider, { now: farFuture }),
    ]);
    expect(ctx.provider.calls).toHaveLength(6);
    expect(ctx.provider.bought.size).toBe(6);
  });

  it('retries a timeout with the SAME key, so an eSIM the provider did buy is not bought twice', async () => {
    await ingestOrder(db, websiteOrder('buy-4', { items: [{ sku: thSku, quantity: 1 }] }));
    ctx.provider.timeoutNext(true); // the provider bought it, but we never saw the answer
    expect(await runPurchases(ctx)).toEqual({ sent: 0, failed: 0, retrying: 1 });
    expect((await db.providerPurchase.findFirstOrThrow()).status).toBe('PENDING');

    expect(await runPurchases(ctx)).toEqual({ sent: 1, failed: 0, retrying: 0 });
    expect(ctx.provider.calls).toHaveLength(2);
    expect(ctx.provider.calls[0]?.idempotencyKey).toBe(ctx.provider.calls[1]?.idempotencyKey);
    expect(ctx.provider.bought.size).toBe(1);
  });

  it('waits before retrying (backoff) instead of hammering the provider', async () => {
    await ingestOrder(db, websiteOrder('buy-5', { items: [{ sku: thSku, quantity: 1 }] }));
    ctx.provider.failNext('2000');
    await processPendingPurchases(db, ctx.provider);
    const result = await processPendingPurchases(db, ctx.provider); // immediately again
    expect(result).toEqual({ sent: 0, failed: 0, retrying: 0 });
    expect(ctx.provider.calls).toHaveLength(1);
  });

  it('keeps the same key while the provider says the key is still processing', async () => {
    await ingestOrder(db, websiteOrder('buy-6', { items: [{ sku: thSku, quantity: 1 }] }));
    ctx.provider.failNext('5000', '5000');
    expect(await runPurchases(ctx)).toEqual({ sent: 0, failed: 0, retrying: 1 });
    await runPurchases(ctx);
    expect(ctx.provider.calls[0]?.idempotencyKey).toBe(ctx.provider.calls[1]?.idempotencyKey);
  });

  it('marks the unit failed on a definitive error and does not retry it automatically', async () => {
    const { order } = await ingestOrder(
      db,
      websiteOrder('buy-7', { items: [{ sku: thSku, quantity: 1 }] }),
    );
    ctx.provider.failNext('5000', '4010'); // balance too low
    expect(await runPurchases(ctx)).toEqual({ sent: 0, failed: 1, retrying: 0 });
    expect((await db.orderUnit.findFirstOrThrow()).status).toBe('FAILED');
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'NEEDS_ATTENTION',
    );
    expect(await runPurchases(ctx)).toEqual({ sent: 0, failed: 0, retrying: 0 });
  });

  it('lets an admin retry a failed unit with a NEW key, and only once at a time', async () => {
    await ingestOrder(db, websiteOrder('buy-8', { items: [{ sku: thSku, quantity: 1 }] }));
    ctx.provider.failNext('5000', '4010');
    await runPurchases(ctx);
    const unit = await db.orderUnit.findFirstOrThrow();

    const retried = await retryFailedUnit(db, unit.id);
    expect(retried.attempt).toBe(2);
    await expect(retryFailedUnit(db, unit.id)).rejects.toBeInstanceOf(ConflictError);

    await runPurchases(ctx);
    const keys = ctx.provider.calls.map((c) => c.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(ctx.provider.bought.size).toBe(1);
  });
});
