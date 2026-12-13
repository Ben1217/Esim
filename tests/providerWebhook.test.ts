import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildIssueFailedEvent,
  buildIssuedEvent,
  buildOrderStatusEvent,
} from '../src/provider/events.js';
import { processDeliveries, type EsimMessage, type Notifier } from '../src/services/delivery.js';
import { retryFailedUnit } from '../src/services/fulfilment.js';
import { ingestOrder } from '../src/services/orders.js';
import { handleProviderWebhook } from '../src/services/providerWebhook.js';
import { closeTestDb, resetDatabase, testDb } from './helpers/db.js';
import {
  PROVIDER_SECRET,
  fulfil,
  issueEsims,
  newContext,
  pickVariation,
  resetTransactionalData,
  runPurchases,
  seedCatalogue,
} from './helpers/fixtures.js';

const db = testDb();
const ctx = newContext(db);
let sku: string;
const ACK = { code: '0000', msg: 'success' };

beforeAll(async () => {
  await resetDatabase(db);
  await seedCatalogue(db);
  sku = (await pickVariation(db, 'WEBSITE', 'TH')).sku;
});
beforeEach(async () => {
  await resetTransactionalData(db);
  ctx.provider.bought.clear();
  ctx.provider.calls.length = 0;
  ctx.notifier.sent.length = 0;
});
afterAll(() => closeTestDb());

async function placeOrder(quantity = 1) {
  const { order } = await ingestOrder(db, {
    channel: 'WEBSITE',
    externalOrderId: `k-${Math.random()}`,
    buyerEmail: 'buyer@example.com',
    items: [{ sku, quantity }],
  });
  return order;
}

async function firstPurchase() {
  return db.providerPurchase.findFirstOrThrow({ include: { unit: true }, orderBy: { id: 'asc' } });
}

function issuedEvent(p: Awaited<ReturnType<typeof firstPurchase>>, iccid = '8997250230000111194') {
  return buildIssuedEvent(
    {
      idempotencyKey: p.idempotencyKey,
      orderNo: 'PV20251110111104020001',
      channelOrderNo: p.unit.channelOrderNo,
      iccid,
      qrCode: 'LPA:1$rsp.provider.example$7ADBC7BBD32B47438D0BB3F411111DB6',
    },
    PROVIDER_SECRET,
  );
}

describe('eSIM issued (eventType 1, success)', () => {
  it('stores the ICCID and QR code on the unit it belongs to and acknowledges exactly as required', async () => {
    const order = await placeOrder(2);
    await runPurchases(ctx);
    const purchases = await db.providerPurchase.findMany({
      include: { unit: true },
      orderBy: { id: 'asc' },
    });
    const second = purchases[1]!;

    const result = await handleProviderWebhook(
      db,
      issuedEvent(second, '8997250230000222222'),
      PROVIDER_SECRET,
    );
    expect(result).toEqual({ status: 200, body: ACK });

    const units = await db.orderUnit.findMany({
      where: { orderId: order.id },
      orderBy: { unitNo: 'asc' },
    });
    expect(units[0]).toMatchObject({ iccid: null, qrCode: null, status: 'AWAITING_ESIM' });
    expect(units[1]).toMatchObject({
      iccid: '8997250230000222222',
      status: 'READY',
      providerStatus: 'NOTACTIVE',
    });
    expect(units[1]?.qrCode).toMatch(/^LPA:1\$/);
    expect((await db.providerPurchase.findUniqueOrThrow({ where: { id: second.id } })).status).toBe(
      'ISSUED',
    );
  });

  it('delivers once, then the order is fulfilled', async () => {
    const order = await placeOrder(2);
    await fulfil(ctx, order.orderNo);
    expect(ctx.notifier.sent).toHaveLength(2);
    expect(ctx.notifier.sent[0]).toMatchObject({ method: 'EMAIL', recipient: 'buyer@example.com' });
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'FULFILLED',
    );
    expect((await db.orderUnit.findMany()).every((u) => u.status === 'DELIVERED')).toBe(true);
  });

  it('is idempotent: the same webhook five times in parallel delivers one eSIM', async () => {
    await placeOrder();
    await runPurchases(ctx);
    const event = issuedEvent(await firstPurchase());

    const results = await Promise.all(
      Array.from({ length: 5 }, () => handleProviderWebhook(db, event, PROVIDER_SECRET)),
    );
    expect(
      results.every((r) => r.status === 200 && JSON.stringify(r.body) === JSON.stringify(ACK)),
    ).toBe(true);
    await processDeliveries(db, ctx.notifier);
    await processDeliveries(db, ctx.notifier);

    expect(await db.delivery.count()).toBe(1);
    expect(ctx.notifier.sent).toHaveLength(1);
    expect(await db.orderUnit.count({ where: { iccid: { not: null } } })).toBe(1);
  });

  it('is idempotent when the webhook is replayed long after delivery', async () => {
    const order = await placeOrder();
    await fulfil(ctx, order.orderNo);
    await handleProviderWebhook(db, issuedEvent(await firstPurchase()), PROVIDER_SECRET);
    await processDeliveries(db, ctx.notifier);
    expect(ctx.notifier.sent).toHaveLength(1);
    expect(await db.delivery.count()).toBe(1);
  });

  it('keeps a failed delivery pending and sends it once on a later run', async () => {
    await placeOrder();
    await runPurchases(ctx);
    await issueEsims(ctx, (await db.order.findFirstOrThrow()).orderNo);
    ctx.notifier.failNext = 1;
    expect(await processDeliveries(db, ctx.notifier)).toMatchObject({ sent: 0, failed: 1 });
    expect(await processDeliveries(db, ctx.notifier)).toMatchObject({ sent: 1, failed: 0 });
    expect(ctx.notifier.sent).toHaveLength(1);
  });

  it('reports why a delivery failed instead of dropping the error', async () => {
    await placeOrder();
    await runPurchases(ctx);
    await issueEsims(ctx, (await db.order.findFirstOrThrow()).orderNo);
    ctx.notifier.failNext = 1;
    const delivery = await db.delivery.findFirstOrThrow();

    const result = await processDeliveries(db, ctx.notifier);

    expect(result.failures).toEqual([
      { deliveryId: delivery.id, error: 'delivery channel unavailable' },
    ]);
  });

  it('sends each eSIM exactly once when the delivery channel is slow', async () => {
    // Two sends of 3 s each take longer than Prisma's default 5 s interactive transaction.
    const SLOW_SEND_MS = 3_000;
    const sent: EsimMessage[] = [];
    const slowNotifier: Notifier = {
      async sendEsim(message) {
        await new Promise((resolve) => setTimeout(resolve, SLOW_SEND_MS));
        sent.push(message);
      },
    };
    const order = await placeOrder(2);
    await runPurchases(ctx);
    await issueEsims(ctx, order.orderNo);

    await processDeliveries(db, slowNotifier);
    await processDeliveries(db, slowNotifier);

    expect(sent.map((m) => m.unitNo).sort()).toEqual([1, 2]);
    expect(await db.delivery.count({ where: { status: 'SENT' } })).toBe(2);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'FULFILLED',
    );
  });

  it('accepts the webhook even if it arrives before the create call was answered', async () => {
    await placeOrder();
    const purchase = await firstPurchase(); // still PENDING: order/create has not been sent
    await handleProviderWebhook(db, issuedEvent(purchase), PROVIDER_SECRET);
    expect(
      (await db.providerPurchase.findUniqueOrThrow({ where: { id: purchase.id } })).status,
    ).toBe('ISSUED');

    await runPurchases(ctx); // the worker must not buy it a second time
    expect(ctx.provider.calls).toHaveLength(0);
  });

  it('does not let a late order/create answer step the purchase back from ISSUED', async () => {
    await placeOrder();
    await runPurchases(ctx);
    const purchase = await firstPurchase();
    await handleProviderWebhook(db, issuedEvent(purchase), PROVIDER_SECRET);
    // Simulate the worker's SENT update arriving after the webhook.
    const stale = await db.providerPurchase.updateMany({
      where: { id: purchase.id, status: 'PENDING' },
      data: { status: 'SENT' },
    });
    expect(stale.count).toBe(0);
  });
});

describe('eSIM issue failed (eventType 1, non-0000 code)', () => {
  it('marks the unit failed and flags the order', async () => {
    const order = await placeOrder();
    await runPurchases(ctx);
    const purchase = await firstPurchase();
    const event = buildIssueFailedEvent(
      { idempotencyKey: purchase.idempotencyKey, channelOrderNo: purchase.unit.channelOrderNo },
      PROVIDER_SECRET,
    );
    expect((await handleProviderWebhook(db, event, PROVIDER_SECRET)).body).toEqual(ACK);

    expect(
      (await db.providerPurchase.findUniqueOrThrow({ where: { id: purchase.id } })).failureCode,
    ).toBe('5044');
    expect((await db.orderUnit.findFirstOrThrow()).status).toBe('FAILED');
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'NEEDS_ATTENTION',
    );
    expect(await db.delivery.count()).toBe(0);
  });

  it('ignores a failure that arrives after the eSIM was already issued', async () => {
    await placeOrder();
    await runPurchases(ctx);
    const purchase = await firstPurchase();
    await handleProviderWebhook(db, issuedEvent(purchase), PROVIDER_SECRET);
    await handleProviderWebhook(
      db,
      buildIssueFailedEvent(
        { idempotencyKey: purchase.idempotencyKey, channelOrderNo: purchase.unit.channelOrderNo },
        PROVIDER_SECRET,
      ),
      PROVIDER_SECRET,
    );
    expect((await db.orderUnit.findFirstOrThrow()).status).toBe('READY');
  });

  it('ignores a repeated failure for an old attempt while an admin retry is under way', async () => {
    const order = await placeOrder();
    await runPurchases(ctx);
    const first = await firstPurchase();
    const failure = buildIssueFailedEvent(
      { idempotencyKey: first.idempotencyKey, channelOrderNo: first.unit.channelOrderNo },
      PROVIDER_SECRET,
    );
    await handleProviderWebhook(db, failure, PROVIDER_SECRET);
    await retryFailedUnit(db, first.unitId);

    // The provider may deliver the same event more than once.
    expect((await handleProviderWebhook(db, failure, PROVIDER_SECRET)).body).toEqual(ACK);

    expect((await db.orderUnit.findFirstOrThrow()).status).toBe('PENDING_PURCHASE');
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('RECEIVED');
    expect((await db.providerPurchase.findFirstOrThrow({ where: { attempt: 2 } })).status).toBe(
      'PENDING',
    );

    // The retry still completes normally.
    await runPurchases(ctx);
    await issueEsims(ctx, order.orderNo);
    expect((await db.orderUnit.findFirstOrThrow()).status).toBe('READY');
  });
});

describe('rejecting and tolerating odd events', () => {
  it('rejects a wrong signature and changes nothing', async () => {
    await placeOrder();
    await runPurchases(ctx);
    const event = issuedEvent(await firstPurchase());
    const result = await handleProviderWebhook(
      db,
      { ...event, sign: '0'.repeat(32) },
      PROVIDER_SECRET,
    );
    expect(result.status).toBe(401);
    expect((await db.orderUnit.findFirstOrThrow()).iccid).toBeNull();
    expect(
      await db.inboundEvent.count({ where: { outcome: 'REJECTED', signatureValid: false } }),
    ).toBe(1);
  });

  it('rejects an event signed with another secret', async () => {
    await placeOrder();
    const event = issuedEvent(await firstPurchase());
    const forged = {
      ...event,
      data: { ...event.data, orderInfo: { ...event.data.orderInfo, iccid: '1' } },
    };
    expect((await handleProviderWebhook(db, forged, PROVIDER_SECRET)).status).toBe(401);
  });

  it('acknowledges an event for an order we cannot find, and records it', async () => {
    const event = buildIssuedEvent(
      {
        idempotencyKey: 'unknown-key',
        orderNo: 'PV9',
        channelOrderNo: 'NOPE-1',
        iccid: '1',
        qrCode: 'LPA:1$x$y',
      },
      PROVIDER_SECRET,
    );
    expect(await handleProviderWebhook(db, event, PROVIDER_SECRET)).toEqual({
      status: 200,
      body: ACK,
    });
    expect((await db.inboundEvent.findFirstOrThrow()).outcome).toBe('UNMATCHED');
  });

  it('acknowledges a signed event it cannot parse instead of triggering endless retries', async () => {
    const { buildSignature } = await import('../src/provider/signature.js');
    const body = { code: '0000', surprise: true };
    const result = await handleProviderWebhook(
      db,
      { ...body, sign: buildSignature(body, PROVIDER_SECRET) },
      PROVIDER_SECRET,
    );
    expect(result).toEqual({ status: 200, body: ACK });
  });
});

describe('status events (eventType 5)', () => {
  it('records the provider status, and a late older event cannot overwrite a newer one', async () => {
    const order = await placeOrder();
    await fulfil(ctx, order.orderNo);
    const unit = await db.orderUnit.findFirstOrThrow();
    const base = { orderNo: 'PV1', channelOrderNo: unit.channelOrderNo, iccid: unit.iccid! };
    const future = Date.now() + 3_600_000;

    await handleProviderWebhook(
      db,
      buildOrderStatusEvent(
        { ...base, orderStatus: 'USED', at: new Date(future + 2000) },
        PROVIDER_SECRET,
      ),
      PROVIDER_SECRET,
    );
    await handleProviderWebhook(
      db,
      buildOrderStatusEvent(
        { ...base, orderStatus: 'INUSE', at: new Date(future + 1000) },
        PROVIDER_SECRET,
      ),
      PROVIDER_SECRET,
    );
    expect((await db.orderUnit.findFirstOrThrow()).providerStatus).toBe('USED');
  });
});
