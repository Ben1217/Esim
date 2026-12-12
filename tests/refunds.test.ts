import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildIssuedEvent, buildOrderStatusEvent } from '../src/provider/events.js';
import { processDeliveries } from '../src/services/delivery.js';
import { listBuyerEsims } from '../src/services/esims.js';
import { ConflictError, NotFoundError, ValidationError } from '../src/services/errors.js';
import { ingestOrder } from '../src/services/orders.js';
import { handleProviderWebhook } from '../src/services/providerWebhook.js';
import {
  recordProviderCredit,
  requestRefund,
  type RefundRequest,
} from '../src/services/refunds.js';
import { closeTestDb, resetDatabase, testDb } from './helpers/db.js';
import {
  PROVIDER_SECRET,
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
const EMAIL = 'buyer@example.com';
let websiteSku: string;
let shopeeSku: string;
let lazadaSku: string;

beforeAll(async () => {
  await resetDatabase(db);
  await seedCatalogue(db);
  websiteSku = (await pickVariation(db, 'WEBSITE', 'TH')).sku;
  shopeeSku = (await pickVariation(db, 'SHOPEE', 'TH')).sku;
  lazadaSku = (await pickVariation(db, 'LAZADA', 'TH')).sku;
});
beforeEach(async () => {
  await resetTransactionalData(db);
  ctx.provider.bought.clear();
  ctx.provider.calls.length = 0;
  ctx.notifier.sent.length = 0;
});
afterAll(() => closeTestDb());

let counter = 0;
const nextKey = () => `refund-${(counter += 1)}`;

async function deliveredOrder(quantity = 1, channel: 'WEBSITE' | 'SHOPEE' | 'LAZADA' = 'WEBSITE') {
  const sku = { WEBSITE: websiteSku, SHOPEE: shopeeSku, LAZADA: lazadaSku }[channel];
  const { order } = await ingestOrder(db, {
    channel,
    externalOrderId: `order-${nextKey()}`,
    buyerEmail: EMAIL,
    items: [{ sku, quantity, ...(channel === 'WEBSITE' ? {} : { unitPriceSen: 2000 }) }],
  });
  await fulfil(ctx, order.orderNo);
  return db.order.findUniqueOrThrow({
    where: { id: order.id },
    include: { units: { orderBy: { unitNo: 'asc' } }, items: true },
  });
}

const websiteRefund = (orderNo: string, extra: Partial<RefundRequest> = {}): RefundRequest => ({
  channel: 'WEBSITE',
  source: 'WEBSITE_BUYER',
  requestKey: nextKey(),
  order: { orderNo },
  reason: 'changed my mind',
  ...extra,
});

async function markUsed(iccid: string, orderNo: string, channelOrderNo: string, status = 'INUSE') {
  await handleProviderWebhook(
    db,
    buildOrderStatusEvent(
      {
        orderNo: 'PV1',
        channelOrderNo,
        iccid,
        orderStatus: status,
        at: new Date(Date.now() + 3_600_000),
      },
      PROVIDER_SECRET,
    ),
    PROVIDER_SECRET,
  );
  void orderNo;
}

describe('case 1: refund before activation', () => {
  it('gives the buyer the full price, hides the eSIM, and leaves the provider credit to be recorded', async () => {
    const order = await deliveredOrder();
    const price = order.items[0]!.unitPriceSen;
    expect((await listBuyerEsims(db, { orderNo: order.orderNo, email: EMAIL }))[0]?.qrCode).toMatch(
      /^LPA:1\$/,
    );

    const { refund, created } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 1 }),
      policy,
    );
    expect(created).toBe(true);
    expect(refund.lines).toHaveLength(1);
    expect(refund.lines[0]).toMatchObject({
      buyerRefundSen: price,
      providerCreditUsdCents: null,
      providerStatusAtRefund: 'NOTACTIVE',
    });

    const unit = await db.orderUnit.findFirstOrThrow();
    expect(unit.status).toBe('REFUNDED');
    expect(unit.qrCode).not.toBeNull(); // kept for audit...
    const shown = await listBuyerEsims(db, { orderNo: order.orderNo, email: EMAIL });
    expect(shown[0]).toMatchObject({ status: 'REFUNDED', qrCode: null }); // ...but never shown again
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('REFUNDED');
  });

  it('records the provider credit separately and settles the refund', async () => {
    const order = await deliveredOrder();
    const { refund } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 1 }),
      policy,
    );
    const line = refund.lines[0]!;
    const unit = await db.orderUnit.findFirstOrThrow();

    const recorded = await recordProviderCredit(db, {
      refundLineId: line.id,
      creditUsdCents: unit.costUsdCents,
      actor: 'admin',
    });
    expect(recorded.providerCreditUsdCents).toBe(unit.costUsdCents);
    expect(recorded.buyerRefundSen).toBe(line.buyerRefundSen); // untouched
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'SETTLED',
    );
  });
});

describe('case 2: refund after a few days of use', () => {
  it('refunds the buyer by policy while the provider credits less, even nothing', async () => {
    const order = await deliveredOrder();
    const unit = order.units[0]!;
    await markUsed(unit.iccid!, order.orderNo, unit.channelOrderNo);
    const price = order.items[0]!.unitPriceSen;

    const { refund } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 1 }),
      policy,
    );
    const line = refund.lines[0]!;
    expect(line.buyerRefundSen).toBe(Math.floor((price * USED_REFUND_PERCENT) / 100));
    expect(line.providerStatusAtRefund).toBe('INUSE');

    const recorded = await recordProviderCredit(db, {
      refundLineId: line.id,
      creditUsdCents: 0,
      actor: 'admin',
    });
    expect(recorded.providerCreditUsdCents).toBe(0); // recorded as nothing, not "unknown"
    expect(recorded.buyerRefundSen).toBeGreaterThan(0); // the two amounts are independent
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'SETTLED',
    );
  });

  it('lets an admin refund a different amount than the policy', async () => {
    const order = await deliveredOrder();
    await markUsed(order.units[0]!.iccid!, order.orderNo, order.units[0]!.channelOrderNo);
    const { refund } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 1, source: 'ADMIN', buyerRefundSen: 100 }),
      policy,
    );
    expect(refund.lines[0]?.buyerRefundSen).toBe(100);
  });
});

describe('case 3: partial refund (3 eSIMs, refund 1)', () => {
  it('refunds one eSIM and leaves the other two active and visible', async () => {
    const order = await deliveredOrder(3);
    const { refund } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 1 }),
      policy,
    );
    expect(refund.lines).toHaveLength(1);

    const units = await db.orderUnit.findMany({ orderBy: { unitNo: 'asc' } });
    expect(units.filter((u) => u.status === 'REFUNDED')).toHaveLength(1);
    expect(units.filter((u) => u.status === 'DELIVERED')).toHaveLength(2);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PARTIALLY_REFUNDED',
    );

    const shown = await listBuyerEsims(db, { orderNo: order.orderNo, email: EMAIL });
    expect(shown.filter((e) => e.qrCode !== null)).toHaveLength(2);
  });

  it('chooses the eSIM that has not been activated, not one in use', async () => {
    const order = await deliveredOrder(3);
    const [u1, u2] = order.units;
    await markUsed(u1!.iccid!, order.orderNo, u1!.channelOrderNo);
    await markUsed(u2!.iccid!, order.orderNo, u2!.channelOrderNo);

    await requestRefund(db, websiteRefund(order.orderNo, { quantity: 1 }), policy);
    const refunded = await db.orderUnit.findFirstOrThrow({ where: { status: 'REFUNDED' } });
    expect(refunded.unitNo).toBe(3);
  });

  it('refunds exactly the named eSIM when the unit is given', async () => {
    const order = await deliveredOrder(3);
    const target = order.units[0]!;
    await requestRefund(db, websiteRefund(order.orderNo, { unitIds: [target.id] }), policy);
    expect((await db.orderUnit.findUniqueOrThrow({ where: { id: target.id } })).status).toBe(
      'REFUNDED',
    );
    expect(await db.orderUnit.count({ where: { status: 'REFUNDED' } })).toBe(1);
  });

  it('refuses to refund more eSIMs than remain', async () => {
    const order = await deliveredOrder(3);
    await requestRefund(db, websiteRefund(order.orderNo, { quantity: 2 }), policy);
    await expect(
      requestRefund(db, websiteRefund(order.orderNo, { quantity: 2 }), policy),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('Shopee and Lazada refund callbacks', () => {
  it.each([
    ['SHOPEE', 'SHOPEE_CALLBACK'],
    ['LAZADA', 'LAZADA_CALLBACK'],
  ] as const)(
    '%s: uses the amount the platform reports and splits it across the eSIMs',
    async (channel, source) => {
      const order = await deliveredOrder(3, channel);
      const { refund } = await requestRefund(
        db,
        {
          channel,
          source,
          requestKey: `${channel}-R1`,
          order: { externalOrderId: order.externalOrderId },
          reason: 'buyer cancelled',
          quantity: 2,
          buyerRefundSen: 3001,
        },
        policy,
      );
      expect(refund.lines.map((l) => l.buyerRefundSen).sort()).toEqual([1500, 1501]);
      expect(refund.lines.every((l) => l.providerCreditUsdCents === null)).toBe(true);
    },
  );

  it('requires the amount from a marketplace and refuses more than was paid', async () => {
    const order = await deliveredOrder(1, 'SHOPEE');
    const base = {
      channel: 'SHOPEE' as const,
      source: 'SHOPEE_CALLBACK' as const,
      order: { externalOrderId: order.externalOrderId },
      reason: 'x',
      quantity: 1,
    };
    await expect(requestRefund(db, { ...base, requestKey: 'a' }, policy)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      requestRefund(db, { ...base, requestKey: 'b', buyerRefundSen: 2001 }, policy),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await db.refund.count()).toBe(0);
  });

  it('does not let one channel refund another channel’s order', async () => {
    const order = await deliveredOrder(1, 'SHOPEE');
    await expect(
      requestRefund(
        db,
        {
          channel: 'LAZADA',
          source: 'LAZADA_CALLBACK',
          requestKey: 'z',
          order: { externalOrderId: order.externalOrderId },
          reason: 'x',
          quantity: 1,
          buyerRefundSen: 100,
        },
        policy,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('duplicate and concurrent refunds', () => {
  it('returns the same refund for a repeated request key', async () => {
    const order = await deliveredOrder(2);
    const request = websiteRefund(order.orderNo, { quantity: 1 });
    const first = await requestRefund(db, request, policy);
    const second = await requestRefund(db, request, policy);
    expect(second.created).toBe(false);
    expect(second.refund.id).toBe(first.refund.id);
    expect(await db.refundLine.count()).toBe(1);
  });

  it('refunds only once when five identical requests race', async () => {
    const order = await deliveredOrder(2);
    const request = websiteRefund(order.orderNo, { quantity: 1 });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => requestRefund(db, request, policy)),
    );
    expect(new Set(results.map((r) => r.refund.id)).size).toBe(1);
    expect(await db.refund.count()).toBe(1);
    expect(await db.refundLine.count()).toBe(1);
  });

  it('refuses to refund the same eSIM again under a different request key', async () => {
    const order = await deliveredOrder();
    const unit = order.units[0]!;
    await requestRefund(db, websiteRefund(order.orderNo, { unitIds: [unit.id] }), policy);
    await expect(
      requestRefund(db, websiteRefund(order.orderNo, { unitIds: [unit.id] }), policy),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await db.refundLine.count()).toBe(1);
  });

  it('never refunds the same eSIM twice when two different requests race for the last one', async () => {
    const order = await deliveredOrder();
    const results = await Promise.allSettled([
      requestRefund(db, websiteRefund(order.orderNo, { quantity: 1 }), policy),
      requestRefund(db, websiteRefund(order.orderNo, { quantity: 1 }), policy),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.refundLine.count()).toBe(1);
  });
});

describe('refunds that overlap with fulfilment', () => {
  it('cancels a purchase that was never sent, so the provider is never asked to sell it', async () => {
    const { order } = await ingestOrder(db, {
      channel: 'WEBSITE',
      externalOrderId: nextKey(),
      buyerEmail: EMAIL,
      items: [{ sku: websiteSku, quantity: 1 }],
    });
    await requestRefund(db, websiteRefund(order.orderNo, { quantity: 1 }), policy);
    expect((await db.providerPurchase.findFirstOrThrow()).status).toBe('CANCELLED');
    expect(await runPurchases(ctx)).toEqual({ sent: 0, failed: 0, retrying: 0 });
    expect(ctx.provider.calls).toHaveLength(0);
  });

  it('stores an eSIM that arrives after its refund, but never delivers or shows it', async () => {
    const { order } = await ingestOrder(db, {
      channel: 'WEBSITE',
      externalOrderId: nextKey(),
      buyerEmail: EMAIL,
      items: [{ sku: websiteSku, quantity: 1 }],
    });
    await runPurchases(ctx); // sent to the provider; the eSIM is not issued yet
    await requestRefund(db, websiteRefund(order.orderNo, { quantity: 1 }), policy);

    const purchase = await db.providerPurchase.findFirstOrThrow({ include: { unit: true } });
    expect(purchase.status).toBe('SENT');
    await handleProviderWebhook(
      db,
      buildIssuedEvent(
        {
          idempotencyKey: purchase.idempotencyKey,
          orderNo: 'PV5',
          channelOrderNo: purchase.unit.channelOrderNo,
          iccid: '8997250230000999999',
          qrCode: 'LPA:1$x$late',
        },
        PROVIDER_SECRET,
      ),
      PROVIDER_SECRET,
    );
    await processDeliveries(db, ctx.notifier);

    const unit = await db.orderUnit.findFirstOrThrow();
    expect(unit).toMatchObject({ status: 'REFUNDED', iccid: '8997250230000999999' });
    expect(await db.delivery.count()).toBe(0);
    expect(ctx.notifier.sent).toHaveLength(0);
    expect(
      (await listBuyerEsims(db, { orderNo: order.orderNo, email: EMAIL }))[0]?.qrCode,
    ).toBeNull();
  });

  it('cancels a delivery that was queued but not yet sent', async () => {
    const { order } = await ingestOrder(db, {
      channel: 'WEBSITE',
      externalOrderId: nextKey(),
      buyerEmail: EMAIL,
      items: [{ sku: websiteSku, quantity: 1 }],
    });
    await runPurchases(ctx);
    const purchase = await db.providerPurchase.findFirstOrThrow({ include: { unit: true } });
    await handleProviderWebhook(
      db,
      buildIssuedEvent(
        {
          idempotencyKey: purchase.idempotencyKey,
          orderNo: 'PV6',
          channelOrderNo: purchase.unit.channelOrderNo,
          iccid: '8997250230000888888',
          qrCode: 'LPA:1$x$q',
        },
        PROVIDER_SECRET,
      ),
      PROVIDER_SECRET,
    );
    await requestRefund(db, websiteRefund(order.orderNo, { quantity: 1 }), policy);
    await processDeliveries(db, ctx.notifier);
    expect(ctx.notifier.sent).toHaveLength(0);
    expect((await db.delivery.findFirstOrThrow()).status).toBe('CANCELLED');
  });
});

describe('recording the provider credit', () => {
  async function refundedLine() {
    const order = await deliveredOrder();
    const { refund } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 1 }),
      policy,
    );
    return { line: refund.lines[0]!, cost: order.units[0]!.costUsdCents };
  }

  it('is write-once: the same value is accepted again, a different value is refused', async () => {
    const { line } = await refundedLine();
    await recordProviderCredit(db, { refundLineId: line.id, creditUsdCents: 100, actor: 'a' });
    await expect(
      recordProviderCredit(db, { refundLineId: line.id, creditUsdCents: 100, actor: 'a' }),
    ).resolves.toBeDefined();
    await expect(
      recordProviderCredit(db, { refundLineId: line.id, creditUsdCents: 50, actor: 'a' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('refuses a credit above the cost, and a negative one', async () => {
    const { line, cost } = await refundedLine();
    await expect(
      recordProviderCredit(db, { refundLineId: line.id, creditUsdCents: cost + 1, actor: 'a' }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      recordProviderCredit(db, { refundLineId: line.id, creditUsdCents: -1, actor: 'a' }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a credit for an eSIM that was never bought', async () => {
    const { order } = await ingestOrder(db, {
      channel: 'WEBSITE',
      externalOrderId: nextKey(),
      buyerEmail: EMAIL,
      items: [{ sku: websiteSku, quantity: 1 }],
    });
    const { refund } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 1 }),
      policy,
    );
    await expect(
      recordProviderCredit(db, {
        refundLineId: refund.lines[0]!.id,
        creditUsdCents: 1,
        actor: 'a',
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      recordProviderCredit(db, {
        refundLineId: refund.lines[0]!.id,
        creditUsdCents: 0,
        actor: 'a',
      }),
    ).resolves.toBeDefined();
  });

  it('keeps the refund open until every refunded eSIM has its credit recorded', async () => {
    const order = await deliveredOrder(2);
    const { refund } = await requestRefund(
      db,
      websiteRefund(order.orderNo, { quantity: 2 }),
      policy,
    );
    await recordProviderCredit(db, {
      refundLineId: refund.lines[0]!.id,
      creditUsdCents: 0,
      actor: 'a',
    });
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'AWAITING_PROVIDER_CREDIT',
    );
    await recordProviderCredit(db, {
      refundLineId: refund.lines[1]!.id,
      creditUsdCents: 0,
      actor: 'a',
    });
    expect((await db.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'SETTLED',
    );
  });
});

describe('who may see the eSIMs', () => {
  it('shows nothing to a different buyer or for an unknown order', async () => {
    const order = await deliveredOrder();
    await expect(
      listBuyerEsims(db, { orderNo: order.orderNo, email: 'other@example.com' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(listBuyerEsims(db, { orderNo: 'NOPE', email: EMAIL })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});
