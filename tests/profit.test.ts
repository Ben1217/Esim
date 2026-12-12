import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ingestOrder } from '../src/services/orders.js';
import { updatePricingConfig } from '../src/services/pricingService.js';
import { computeOrderProfit, profitReport, recordSettlement } from '../src/services/profit.js';
import { recordProviderCredit, requestRefund } from '../src/services/refunds.js';
import { closeTestDb, resetDatabase, testDb } from './helpers/db.js';
import {
  USED_REFUND_PERCENT,
  fulfil,
  newContext,
  pickVariation,
  resetTransactionalData,
  runPurchases,
  seedCatalogue,
} from './helpers/fixtures.js';

const db = testDb();
const ctx = newContext(db);
const policy = { usedRefundPercent: USED_REFUND_PERCENT };
let websiteSku: string;
let shopeeSku: string;
let counter = 0;
const key = () => `profit-${(counter += 1)}`;
const FX = 4; // the default rate, USD cents -> MYR sen

beforeAll(async () => {
  await resetDatabase(db);
  await seedCatalogue(db);
  websiteSku = (await pickVariation(db, 'WEBSITE', 'TH')).sku;
  shopeeSku = (await pickVariation(db, 'SHOPEE', 'TH')).sku;
});
beforeEach(async () => {
  await resetTransactionalData(db);
  ctx.provider.bought.clear();
  ctx.provider.calls.length = 0;
});
afterAll(() => closeTestDb());

async function fulfilledWebsiteOrder(quantity = 1) {
  const { order } = await ingestOrder(db, {
    channel: 'WEBSITE',
    externalOrderId: key(),
    buyerEmail: 'b@example.com',
    items: [{ sku: websiteSku, quantity }],
  });
  await fulfil(ctx, order.orderNo);
  const stored = await db.order.findUniqueOrThrow({
    where: { id: order.id },
    include: { units: { orderBy: { unitNo: 'asc' } } },
  });
  return {
    order: stored,
    price: stored.totalSen / quantity,
    costCents: stored.units[0]!.costUsdCents,
  };
}

const refundUnit = (orderNo: string, quantity = 1, buyerRefundSen?: number) =>
  requestRefund(
    db,
    {
      channel: 'WEBSITE',
      source: buyerRefundSen === undefined ? 'WEBSITE_BUYER' : 'ADMIN',
      requestKey: key(),
      order: { orderNo },
      reason: 'test',
      quantity,
      buyerRefundSen,
    },
    policy,
  );

describe('profit per order', () => {
  it('is price minus the cost converted at the order exchange rate', async () => {
    const { order, price, costCents } = await fulfilledWebsiteOrder();
    const profit = await computeOrderProfit(db, order.orderNo);
    expect(profit).toMatchObject({
      currency: 'MYR',
      fxUsdMyrRate: '4',
      revenueSource: 'ORDER_TOTAL',
      status: 'SETTLED',
      revenueSen: price,
      providerCostSen: costCents * FX,
    });
    expect(profit.profitSen).toBe(price - costCents * FX);
  });

  it('is zero when the buyer is refunded in full and the provider credits the full cost', async () => {
    const { order, costCents } = await fulfilledWebsiteOrder();
    const { refund } = await refundUnit(order.orderNo);
    await recordProviderCredit(db, {
      refundLineId: refund.lines[0]!.id,
      creditUsdCents: costCents,
      actor: 'admin',
    });
    expect((await computeOrderProfit(db, order.orderNo)).profitSen).toBe(0);
  });

  it('loses exactly the cost when the buyer is refunded and the provider credits nothing', async () => {
    const { order, costCents } = await fulfilledWebsiteOrder();
    const { refund } = await refundUnit(order.orderNo);
    await recordProviderCredit(db, {
      refundLineId: refund.lines[0]!.id,
      creditUsdCents: 0,
      actor: 'admin',
    });
    const profit = await computeOrderProfit(db, order.orderNo);
    expect(profit.profitSen).toBe(-costCents * FX);
    expect(profit).toMatchObject({ buyerRefundsSen: order.totalSen, providerCreditSen: 0 });
  });

  it('stays ESTIMATED while a provider credit is still to be recorded', async () => {
    const { order } = await fulfilledWebsiteOrder();
    const { refund } = await refundUnit(order.orderNo);
    const pending = await computeOrderProfit(db, order.orderNo);
    expect(pending).toMatchObject({ status: 'ESTIMATED', pendingProviderCredits: 1 });
    await recordProviderCredit(db, {
      refundLineId: refund.lines[0]!.id,
      creditUsdCents: 0,
      actor: 'admin',
    });
    expect((await computeOrderProfit(db, order.orderNo)).status).toBe('SETTLED');
  });

  it('counts only the eSIMs that were refunded when an order is partly refunded', async () => {
    const { order, price, costCents } = await fulfilledWebsiteOrder(3);
    const { refund } = await refundUnit(order.orderNo, 1);
    await recordProviderCredit(db, {
      refundLineId: refund.lines[0]!.id,
      creditUsdCents: costCents,
      actor: 'admin',
    });
    const profit = await computeOrderProfit(db, order.orderNo);
    expect(profit.profitSen).toBe(2 * (price - costCents * FX));
  });

  it('charges no cost for an eSIM that was never issued', async () => {
    const { order } = await ingestOrder(db, {
      channel: 'WEBSITE',
      externalOrderId: key(),
      buyerEmail: 'b@example.com',
      items: [{ sku: websiteSku, quantity: 1 }],
    });
    ctx.provider.failNext('5000', '4010');
    await runPurchases(ctx);
    expect((await computeOrderProfit(db, order.orderNo)).providerCostSen).toBe(0);
  });

  it('keeps the exchange rate the order was placed with after the rate changes', async () => {
    const { order } = await fulfilledWebsiteOrder();
    const before = await computeOrderProfit(db, order.orderNo);
    await updatePricingConfig(db, { usdMyrRate: '5' });
    expect(await computeOrderProfit(db, order.orderNo)).toEqual(before);
  });
});

describe('marketplace settlement', () => {
  async function shopeeOrder() {
    const { order } = await ingestOrder(db, {
      channel: 'SHOPEE',
      externalOrderId: key(),
      items: [{ sku: shopeeSku, quantity: 1, unitPriceSen: 2000 }],
    });
    await fulfil(ctx, order.orderNo);
    return order;
  }

  it('is an estimate from the order total until the platform settles it', async () => {
    const order = await shopeeOrder();
    expect(await computeOrderProfit(db, order.orderNo)).toMatchObject({
      status: 'ESTIMATED',
      revenueSource: 'ORDER_TOTAL',
      revenueSen: 2000,
    });
  });

  it('uses the net amount the platform pays (escrow) once settled', async () => {
    const order = await shopeeOrder();
    await recordSettlement(db, {
      orderNo: order.orderNo,
      source: 'SHOPEE_ESCROW',
      netRevenueSen: 1750,
      feesSen: 250,
      refundsReflected: false,
      isFinal: true,
    });
    expect(await computeOrderProfit(db, order.orderNo)).toMatchObject({
      status: 'SETTLED',
      revenueSource: 'SHOPEE_ESCROW',
      revenueSen: 1750,
    });
  });

  it('does not subtract a buyer refund again when the settlement already deducted it', async () => {
    const order = await shopeeOrder();
    await requestRefund(
      db,
      {
        channel: 'SHOPEE',
        source: 'SHOPEE_CALLBACK',
        requestKey: key(),
        order: { externalOrderId: order.externalOrderId },
        reason: 'x',
        quantity: 1,
        buyerRefundSen: 2000,
      },
      policy,
    );
    await recordSettlement(db, {
      orderNo: order.orderNo,
      source: 'SHOPEE_ESCROW',
      netRevenueSen: 0,
      feesSen: 0,
      refundsReflected: true,
      isFinal: true,
    });
    const profit = await computeOrderProfit(db, order.orderNo);
    expect(profit.buyerRefundsSen).toBe(0);
    expect(profit.revenueSen).toBe(0);
  });
});

describe('report: profit and refund rate by channel and destination', () => {
  it('adds up exactly to the sum of the order profits', async () => {
    const a = await fulfilledWebsiteOrder(2);
    const b = await fulfilledWebsiteOrder(1);
    const { refund } = await refundUnit(a.order.orderNo, 1);
    await recordProviderCredit(db, {
      refundLineId: refund.lines[0]!.id,
      creditUsdCents: 0,
      actor: 'admin',
    });

    const rows = await profitReport(db, {
      from: new Date(0),
      to: new Date(Date.now() + 86_400_000),
    });
    expect(rows).toHaveLength(1);
    const orderProfits = await Promise.all(
      [a, b].map((o) => computeOrderProfit(db, o.order.orderNo)),
    );
    expect(rows[0]).toMatchObject({
      channel: 'WEBSITE',
      destinationKey: 'TH',
      unitsSold: 3,
      unitsRefunded: 1,
    });
    expect(rows[0]?.refundRate).toBeCloseTo(1 / 3);
    expect(rows[0]?.profitSen).toBe(orderProfits.reduce((s, p) => s + p.profitSen, 0));
  });

  it('can be limited to one channel and a date range', async () => {
    await fulfilledWebsiteOrder();
    const none = await profitReport(db, {
      from: new Date(Date.now() + 86_400_000),
      to: new Date(Date.now() + 2 * 86_400_000),
    });
    expect(none).toEqual([]);
    expect(
      await profitReport(db, {
        from: new Date(0),
        to: new Date(Date.now() + 86_400_000),
        channel: 'SHOPEE',
      }),
    ).toEqual([]);
  });
});
