import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeTestDb, resetDatabase, testDb } from './helpers/db.js';

const db = testDb();

async function createUnit() {
  const product = await db.providerProduct.create({
    data: {
      productCode: 'P-1',
      name: 'Thailand 1GB/Day 3 Days',
      type: 'DAILY_PACK',
      destinationKey: 'TH',
      destinationName: 'Thailand',
      countryCodes: ['TH'],
      costUsdCents: 300,
      usagePeriod: 3,
      validityPeriod: 60,
      allowanceGb: 1,
      activeType: 'AUTO_ACTIVATE',
      ruleDesc: 'x',
      mccList: [],
      contentHash: 'h',
      lastSyncedAt: new Date(),
    },
  });
  const listing = await db.listing.create({
    data: {
      channel: 'WEBSITE',
      destinationKey: 'TH',
      type: 'DAILY_PACK',
      title: 'T',
      tier1Name: 'Data',
      tier2Name: 'Days',
    },
  });
  const variation = await db.variation.create({
    data: {
      listingId: listing.id,
      productId: product.id,
      channel: 'WEBSITE',
      tier1Value: '1GB',
      tier2Value: '3',
      sku: 'WEB-P-1',
    },
  });
  const order = await db.order.create({
    data: {
      orderNo: 'WEB-1',
      channel: 'WEBSITE',
      externalOrderId: 'k1',
      requestHash: 'h',
      totalSen: 1800,
      fxUsdMyrRate: '4.00',
      placedAt: new Date(),
      items: {
        create: {
          variationId: variation.id,
          productId: product.id,
          quantity: 1,
          unitPriceSen: 1800,
        },
      },
    },
    include: { items: true },
  });
  const unit = await db.orderUnit.create({
    data: {
      orderId: order.id,
      orderItemId: order.items[0]!.id,
      unitNo: 1,
      channelOrderNo: 'WEB-1-1',
      costUsdCents: 300,
    },
  });
  return { product, variation, order, unit, listing };
}

beforeEach(() => resetDatabase(db));
afterAll(() => closeTestDb());

describe('database integrity rules', () => {
  it('rejects a second live purchase for the same unit', async () => {
    const { unit } = await createUnit();
    await db.providerPurchase.create({
      data: { unitId: unit.id, attempt: 1, idempotencyKey: 'key-1' },
    });
    await expect(
      db.providerPurchase.create({
        data: { unitId: unit.id, attempt: 2, idempotencyKey: 'key-2' },
      }),
    ).rejects.toThrow();
  });

  it('allows a new attempt once the previous one failed', async () => {
    const { unit } = await createUnit();
    await db.providerPurchase.create({
      data: { unitId: unit.id, attempt: 1, idempotencyKey: 'key-1', status: 'FAILED' },
    });
    await expect(
      db.providerPurchase.create({
        data: { unitId: unit.id, attempt: 2, idempotencyKey: 'key-2' },
      }),
    ).resolves.toBeDefined();
  });

  it('rejects a reused idempotency key and a reused provider order number', async () => {
    const { unit } = await createUnit();
    await db.providerPurchase.create({
      data: {
        unitId: unit.id,
        attempt: 1,
        idempotencyKey: 'key-1',
        status: 'FAILED',
        providerOrderNo: 'PV1',
      },
    });
    await expect(
      db.providerPurchase.create({
        data: { unitId: unit.id, attempt: 2, idempotencyKey: 'key-1', status: 'FAILED' },
      }),
    ).rejects.toThrow();
    await expect(
      db.providerPurchase.create({
        data: {
          unitId: unit.id,
          attempt: 3,
          idempotencyKey: 'key-3',
          status: 'FAILED',
          providerOrderNo: 'PV1',
        },
      }),
    ).rejects.toThrow();
  });

  it('rejects a second order with the same channel and external id', async () => {
    const { order, variation, product } = await createUnit();
    await expect(
      db.order.create({
        data: {
          orderNo: 'WEB-2',
          channel: order.channel,
          externalOrderId: order.externalOrderId,
          requestHash: 'h',
          totalSen: 1,
          fxUsdMyrRate: '4.00',
          placedAt: new Date(),
          items: {
            create: {
              variationId: variation.id,
              productId: product.id,
              quantity: 1,
              unitPriceSen: 1,
            },
          },
        },
      }),
    ).rejects.toThrow();
  });

  it('allows only one variation per product per channel', async () => {
    const { product, listing } = await createUnit();
    await expect(
      db.variation.create({
        data: {
          listingId: listing.id,
          productId: product.id,
          channel: 'WEBSITE',
          tier1Value: 'x',
          tier2Value: 'y',
          sku: 'WEB-OTHER',
        },
      }),
    ).rejects.toThrow();
  });

  it('allows only one refund line per unit', async () => {
    const { unit, order } = await createUnit();
    const refund = await db.refund.create({
      data: {
        orderId: order.id,
        channel: 'WEBSITE',
        source: 'WEBSITE_BUYER',
        requestKey: 'r1',
        reason: 'test',
      },
    });
    await db.refundLine.create({
      data: { refundId: refund.id, unitId: unit.id, buyerRefundSen: 1800 },
    });
    const second = await db.refund.create({
      data: {
        orderId: order.id,
        channel: 'WEBSITE',
        source: 'WEBSITE_BUYER',
        requestKey: 'r2',
        reason: 'test',
      },
    });
    await expect(
      db.refundLine.create({
        data: { refundId: second.id, unitId: unit.id, buyerRefundSen: 1800 },
      }),
    ).rejects.toThrow();
  });

  it('keeps the buyer refund and the provider credit in separate columns, credit null until recorded', async () => {
    const { unit, order } = await createUnit();
    const refund = await db.refund.create({
      data: {
        orderId: order.id,
        channel: 'WEBSITE',
        source: 'WEBSITE_BUYER',
        requestKey: 'r1',
        reason: 'test',
      },
    });
    const line = await db.refundLine.create({
      data: { refundId: refund.id, unitId: unit.id, buyerRefundSen: 1800 },
    });
    expect(line.providerCreditUsdCents).toBeNull();
    const recorded = await db.refundLine.update({
      where: { id: line.id },
      data: { providerCreditUsdCents: 0 },
    });
    expect(recorded.providerCreditUsdCents).toBe(0);
    expect(recorded.buyerRefundSen).toBe(1800);
  });

  it.each([
    [
      'a zero quantity',
      (id: number, v: number, p: number) =>
        db.orderItem.create({
          data: { orderId: id, variationId: v, productId: p, quantity: 0, unitPriceSen: 1 },
        }),
    ],
    [
      'a negative price',
      (id: number, v: number, p: number) =>
        db.orderItem.create({
          data: { orderId: id, variationId: v, productId: p, quantity: 1, unitPriceSen: -1 },
        }),
    ],
  ])('rejects %s on an order item', async (_label, create) => {
    const { order, variation, product } = await createUnit();
    await expect(create(order.id, variation.id, product.id)).rejects.toThrow();
  });

  it('rejects a negative provider credit and a zero price override', async () => {
    const { unit, order, product } = await createUnit();
    const refund = await db.refund.create({
      data: {
        orderId: order.id,
        channel: 'WEBSITE',
        source: 'WEBSITE_BUYER',
        requestKey: 'r1',
        reason: 'test',
      },
    });
    await expect(
      db.refundLine.create({
        data: {
          refundId: refund.id,
          unitId: unit.id,
          buyerRefundSen: 1,
          providerCreditUsdCents: -1,
        },
      }),
    ).rejects.toThrow();
    await expect(
      db.priceOverride.create({
        data: { channel: 'SHOPEE', productId: product.id, priceSen: 0, setBy: 'a' },
      }),
    ).rejects.toThrow();
  });
});
