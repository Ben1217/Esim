import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildApp, requestLogView } from '../src/http/app.js';
import { buildIssuedEvent } from '../src/provider/events.js';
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
const config = loadConfig({
  DATABASE_URL: 'unused',
  PROVIDER_WEBHOOK_SECRET: 'test-provider-secret',
  MARKETPLACE_WEBHOOK_SECRET: 'test-marketplace-secret',
  ADMIN_API_KEY: 'test-admin-key',
} as NodeJS.ProcessEnv);
const API = '/api/v1';
let app: FastifyInstance;
let websiteSku: string;
let shopeeSku: string;
const ADMIN = { 'x-admin-key': 'test-admin-key' };

beforeAll(async () => {
  await resetDatabase(db);
  await seedCatalogue(db);
  app = buildApp(db, config);
  websiteSku = (await pickVariation(db, 'WEBSITE', 'TH')).sku;
  shopeeSku = (await pickVariation(db, 'SHOPEE', 'TH')).sku;
});
beforeEach(() => resetTransactionalData(db));
afterAll(async () => {
  await app.close();
  await closeTestDb();
});

const placeOrder = (key: string, items = [{ sku: websiteSku, quantity: 2 }]) =>
  app.inject({
    method: 'POST',
    url: `${API}/website/orders`,
    headers: { 'idempotency-key': key },
    payload: { email: 'buyer@example.com', items },
  });

const signed = (body: object) => {
  const raw = JSON.stringify(body);
  return {
    raw,
    headers: {
      'content-type': 'application/json',
      'x-signature': createHmac('sha256', 'test-marketplace-secret').update(raw).digest('hex'),
    },
  };
};

describe('website orders', () => {
  it('answers 201 first and 200 with the same order on a retry of the same Idempotency-Key', async () => {
    const first = await placeOrder('website-key-1');
    const retry = await placeOrder('website-key-1');
    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().orderNo).toBe(first.json().orderNo);
    expect(first.json().units).toHaveLength(2);
  });

  it('answers 409 when the key is reused for another order', async () => {
    await placeOrder('website-key-2');
    const clash = await placeOrder('website-key-2', [{ sku: websiteSku, quantity: 1 }]);
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toHaveProperty('message');
  });

  it('answers 422 with field errors when the Idempotency-Key header is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `${API}/website/orders`,
      payload: { email: 'b@example.com', items: [{ sku: websiteSku, quantity: 1 }] },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ message: 'Validation failed' });
  });

  it('rejects unknown fields, a bad email and a bad quantity', async () => {
    const extra = await app.inject({
      method: 'POST',
      url: `${API}/website/orders`,
      headers: { 'idempotency-key': 'website-key-3' },
      payload: { email: 'b@example.com', items: [{ sku: websiteSku, quantity: 1 }], price: 1 },
    });
    expect(extra.statusCode).toBe(422);
    const badEmail = await app.inject({
      method: 'POST',
      url: `${API}/website/orders`,
      headers: { 'idempotency-key': 'website-key-4' },
      payload: { email: 'not-an-email', items: [{ sku: websiteSku, quantity: 1 }] },
    });
    expect(badEmail.statusCode).toBe(422);
    const noQty = await placeOrder('website-key-5', [{ sku: websiteSku, quantity: 0 }]);
    expect(noQty.statusCode).toBe(422);
    expect(noQty.json().errors).toBeDefined();
  });

  it('lists listings for a channel with prices', async () => {
    const res = await app.inject({ method: 'GET', url: `${API}/listings?channel=SHOPEE` });
    expect(res.statusCode).toBe(200);
    expect(res.json().listings).toHaveLength(35);
  });

  it('does not show eSIMs to someone who does not own the order', async () => {
    const order = (await placeOrder('website-key-6')).json();
    const res = await app.inject({
      method: 'GET',
      url: `${API}/website/orders/${order.orderNo}/esims?email=other@example.com`,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('provider webhook', () => {
  it('acknowledges with exactly {"code":"0000","msg":"success"}, and rejects a bad signature with 401', async () => {
    const order = (await placeOrder('website-key-7', [{ sku: websiteSku, quantity: 1 }])).json();
    await runPurchases(ctx);
    const purchase = await db.providerPurchase.findFirstOrThrow({ include: { unit: true } });
    const event = buildIssuedEvent(
      {
        idempotencyKey: purchase.idempotencyKey,
        orderNo: 'PV1',
        channelOrderNo: purchase.unit.channelOrderNo,
        iccid: '8997250230000555555',
        qrCode: 'LPA:1$x$y',
      },
      'test-provider-secret',
    );

    const ok = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/provider`,
      payload: event,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('{"code":"0000","msg":"success"}');
    const bad = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/provider`,
      payload: { ...event, sign: 'f'.repeat(32) },
    });
    expect(bad.statusCode).toBe(401);
    expect(order.orderNo).toBeDefined();
  });
});

describe('Shopee webhooks', () => {
  const orderBody = {
    orderId: 'SHP-9001',
    buyerEmail: 'a@example.com',
    items: [{ itemId: 'I1', sku: '', quantity: 1, unitPriceSen: 1500 }],
  };

  it('accepts a signed order push once and treats a re-push as the same order', async () => {
    const body = { ...orderBody, items: [{ ...orderBody.items[0]!, sku: shopeeSku }] };
    const { raw, headers } = signed(body);
    const first = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/shopee/orders`,
      headers,
      payload: raw,
    });
    const second = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/shopee/orders`,
      headers,
      payload: raw,
    });
    expect(first.json().created).toBe(true);
    expect(second.json().created).toBe(false);
    expect(await db.order.count()).toBe(1);
    expect(await db.inboundEvent.count()).toBe(1);
  });

  it('rejects an unsigned or wrongly signed push with 401 and creates nothing', async () => {
    const body = { ...orderBody, items: [{ ...orderBody.items[0]!, sku: shopeeSku }] };
    const none = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/shopee/orders`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });
    const wrong = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/shopee/orders`,
      headers: { 'content-type': 'application/json', 'x-signature': '0'.repeat(64) },
      payload: JSON.stringify(body),
    });
    expect([none.statusCode, wrong.statusCode]).toEqual([401, 401]);
    expect(await db.order.count()).toBe(0);
  });

  it('records a refund callback once, and a repeat of it changes nothing', async () => {
    const body = { ...orderBody, items: [{ ...orderBody.items[0]!, sku: shopeeSku, quantity: 2 }] };
    const order = signed(body);
    await app.inject({
      method: 'POST',
      url: `${API}/webhooks/shopee/orders`,
      headers: order.headers,
      payload: order.raw,
    });
    const refund = signed({
      refundId: 'R-1',
      orderId: 'SHP-9001',
      quantity: 1,
      amountSen: 1500,
      reason: 'cancelled',
    });
    const first = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/shopee/refunds`,
      headers: refund.headers,
      payload: refund.raw,
    });
    const repeat = await app.inject({
      method: 'POST',
      url: `${API}/webhooks/shopee/refunds`,
      headers: refund.headers,
      payload: refund.raw,
    });
    expect([first.statusCode, repeat.statusCode]).toEqual([201, 200]);
    expect(first.json().lines[0]).toMatchObject({
      buyerRefundSen: 1500,
      providerCreditUsdCents: null,
    });
    expect(await db.refundLine.count()).toBe(1);
  });
});

describe('admin endpoints', () => {
  it('require the admin key', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `${API}/admin/pricing`,
      payload: { usdMyrRate: '4.2' },
    });
    expect(res.statusCode).toBe(401);
    const wrong = await app.inject({
      method: 'PUT',
      url: `${API}/admin/pricing`,
      headers: { 'x-admin-key': 'nope' },
      payload: { usdMyrRate: '4.2' },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('set a price override and answer 422 for a Shopee price that breaks the 7x limit', async () => {
    const listings = (
      await app.inject({ method: 'GET', url: `${API}/listings?channel=SHOPEE` })
    ).json().listings as Array<{ variations: Array<{ sku: string; priceSen: number }> }>;
    const vs = [...listings[0]!.variations].sort((a, b) => a.priceSen - b.priceSen);
    const ok = await app.inject({
      method: 'PUT',
      url: `${API}/admin/prices/SHOPEE/${encodeURIComponent(vs[0]!.sku)}`,
      headers: ADMIN,
      payload: { priceSen: vs[0]!.priceSen + 1 },
    });
    expect(ok.statusCode).toBe(200);
    const tooHigh = await app.inject({
      method: 'PUT',
      url: `${API}/admin/prices/SHOPEE/${encodeURIComponent(vs[vs.length - 1]!.sku)}`,
      headers: ADMIN,
      payload: { priceSen: vs[0]!.priceSen * 8 },
    });
    expect(tooHigh.statusCode).toBe(422);
  });

  it('record a provider credit through the refund flow and expose the order profit', async () => {
    const order = (await placeOrder('website-key-8', [{ sku: websiteSku, quantity: 1 }])).json();
    await runPurchases(ctx);
    const purchase = await db.providerPurchase.findFirstOrThrow({ include: { unit: true } });
    await app.inject({
      method: 'POST',
      url: `${API}/webhooks/provider`,
      payload: buildIssuedEvent(
        {
          idempotencyKey: purchase.idempotencyKey,
          orderNo: 'PV2',
          channelOrderNo: purchase.unit.channelOrderNo,
          iccid: '8997250230000444444',
          qrCode: 'LPA:1$x$z',
        },
        'test-provider-secret',
      ),
    });

    const refund = await app.inject({
      method: 'POST',
      url: `${API}/website/orders/${order.orderNo}/refunds`,
      headers: { 'idempotency-key': 'refund-key-1' },
      payload: { email: 'buyer@example.com', quantity: 1, reason: 'changed my mind' },
    });
    expect(refund.statusCode).toBe(201);
    const lineId = refund.json().lines[0].lineId;
    const credit = await app.inject({
      method: 'POST',
      url: `${API}/admin/refund-lines/${lineId}/provider-credit`,
      headers: ADMIN,
      payload: { creditUsdCents: 0 },
    });
    expect(credit.statusCode).toBe(200);
    const profit = await app.inject({
      method: 'GET',
      url: `${API}/admin/orders/${order.orderNo}/profit`,
      headers: ADMIN,
    });
    expect(profit.json()).toMatchObject({
      currency: 'MYR',
      status: 'SETTLED',
      pendingProviderCredits: 0,
    });
  });

  it('use one JSON error shape for unknown routes and server-side lookups', async () => {
    const missing = await app.inject({
      method: 'GET',
      url: `${API}/admin/orders/NOPE/profit`,
      headers: ADMIN,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ message: 'Order not found', errors: {} });
    const unknown = await app.inject({ method: 'GET', url: '/nope' });
    expect(unknown.json()).toEqual({ message: 'Not found', errors: {} });
  });
});

describe('logging', () => {
  it('keeps the buyer email in the query string out of the request log', () => {
    const logged = requestLogView({
      method: 'GET',
      url: '/api/v1/website/orders/WEB-1/esims?email=buyer@example.com',
    });
    expect(JSON.stringify(logged)).not.toContain('buyer@example.com');
    expect(logged.url).toBe('/api/v1/website/orders/WEB-1/esims');
  });
});
