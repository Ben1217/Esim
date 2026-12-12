import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import type { AppConfig } from '../config.js';
import type { Db } from '../db.js';
import { CHANNELS } from '../domain/types.js';
import { AppError, UnauthorizedError, ValidationError } from '../services/errors.js';
import { listBuyerEsims } from '../services/esims.js';
import { retryFailedUnit } from '../services/fulfilment.js';
import { recordInboundEvent } from '../services/inbound.js';
import { listListings } from '../services/listingService.js';
import { ingestOrder } from '../services/orders.js';
import {
  clearPriceOverride,
  setPriceOverride,
  updatePricingConfig,
} from '../services/pricingService.js';
import { computeOrderProfit, profitReport, recordSettlement } from '../services/profit.js';
import { handleProviderWebhook } from '../services/providerWebhook.js';
import { recordProviderCredit, requestRefund } from '../services/refunds.js';

const API = '/api/v1';
const MAX_BODY_BYTES = 256 * 1024;
const MIN_IDEMPOTENCY_KEY_LENGTH = 8;
const MAX_IDEMPOTENCY_KEY_LENGTH = 100;
const HTTP_UNPROCESSABLE = 422;
const IDEMPOTENCY_KEY = z.string().min(MIN_IDEMPOTENCY_KEY_LENGTH).max(MAX_IDEMPOTENCY_KEY_LENGTH);
const channelSchema = z.enum(CHANNELS);
const marketplaceSchema = z.enum(['shopee', 'lazada']);
const MARKETPLACE_CHANNEL = { shopee: 'SHOPEE', lazada: 'LAZADA' } as const;
const MARKETPLACE_REFUND_SOURCE = { shopee: 'SHOPEE_CALLBACK', lazada: 'LAZADA_CALLBACK' } as const;

declare module 'fastify' {
  interface FastifyRequest {
    /** The exact bytes received: marketplace signatures are computed over them. */
    rawBody?: string;
  }
}

const orderBody = z.strictObject({
  email: z.email().max(254),
  name: z.string().max(200).optional(),
  items: z
    .array(z.strictObject({ sku: z.string().min(1).max(200), quantity: z.number().int() }))
    .min(1),
});

const websiteRefundBody = z
  .strictObject({
    email: z.email(),
    reason: z.string().min(1).max(500),
    quantity: z.number().int().min(1).optional(),
    unitIds: z.array(z.number().int()).min(1).optional(),
  })
  .refine((b) => (b.quantity === undefined) !== (b.unitIds === undefined), {
    message: 'Give either quantity or unitIds',
  });

const marketplaceOrderBody = z.strictObject({
  orderId: z.string().min(1).max(100),
  buyerEmail: z.email().optional(),
  buyerName: z.string().max(200).optional(),
  placedAt: z.iso.datetime().optional(),
  items: z
    .array(
      z.strictObject({
        itemId: z.string().max(100).optional(),
        sku: z.string().min(1).max(200),
        quantity: z.number().int(),
        unitPriceSen: z.number().int(),
      }),
    )
    .min(1),
});

const marketplaceRefundBody = z.strictObject({
  refundId: z.string().min(1).max(100),
  orderId: z.string().min(1).max(100),
  quantity: z.number().int().min(1),
  amountSen: z.number().int().min(0),
  reason: z.string().max(500).default('platform refund'),
});

const skuParams = z.object({ channel: channelSchema, sku: z.string().min(1) });
const orderNoParams = z.object({ orderNo: z.string().min(1) });
const idParams = z.object({ id: z.coerce.number().int() });

const settlementBody = z.strictObject({
  source: z.enum(['WEBSITE_PAYMENT', 'SHOPEE_ESCROW', 'LAZADA_FINANCE']),
  netRevenueSen: z.number().int(),
  feesSen: z.number().int(),
  refundsReflected: z.boolean(),
  isFinal: z.boolean(),
});

/** Compares via a fixed-length digest so the comparison is constant-time whatever the lengths. */
function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

interface RefundView {
  id: number;
  status: string;
  lines: Array<{
    id: number;
    unitId: number;
    buyerRefundSen: number;
    providerCreditUsdCents: number | null;
  }>;
}

function refundView(refund: RefundView) {
  return {
    refundId: refund.id,
    status: refund.status,
    lines: refund.lines.map((line) => ({
      lineId: line.id,
      unitId: line.unitId,
      buyerRefundSen: line.buyerRefundSen,
      providerCreditUsdCents: line.providerCreditUsdCents,
    })),
  };
}

/** The query string can hold a buyer's email address, which must stay out of the logs. */
export function requestLogView(request: { method: string; url: string }) {
  return { method: request.method, url: request.url.split('?')[0] };
}

export function buildApp(db: Db, config: AppConfig): FastifyInstance {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      redact: ['req.headers["x-admin-key"]', 'req.headers["x-signature"]'],
      serializers: {
        req: requestLogView,
      },
    },
    bodyLimit: MAX_BODY_BYTES,
  });
  const policy = { usedRefundPercent: config.REFUND_USED_PERCENT };

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    request.rawBody = text;
    try {
      done(null, text === '' ? {} : JSON.parse(text));
    } catch {
      done(new ValidationError('Body is not valid JSON'), undefined);
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      reply
        .code(HTTP_UNPROCESSABLE)
        .send({ message: 'Validation failed', errors: z.flattenError(error).fieldErrors });
      return;
    }
    if (error instanceof AppError) {
      reply.code(error.status).send({ message: error.message, errors: error.errors ?? {} });
      return;
    }
    request.log.error({ err: error }, 'unhandled error');
    reply.code(500).send({ message: 'Internal server error', errors: {} });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ message: 'Not found', errors: {} }),
  );

  const idempotencyKey = (request: FastifyRequest) =>
    IDEMPOTENCY_KEY.parse(request.headers['idempotency-key']);

  const requireAdmin = (request: FastifyRequest): string => {
    const provided = request.headers['x-admin-key'];
    if (typeof provided !== 'string' || !sameSecret(provided, config.ADMIN_API_KEY)) {
      throw new UnauthorizedError();
    }
    return 'admin';
  };

  const requireMarketplaceSignature = (request: FastifyRequest) => {
    const provided = request.headers['x-signature'];
    const expected = createHmac('sha256', config.MARKETPLACE_WEBHOOK_SECRET)
      .update(request.rawBody ?? '')
      .digest('hex');
    if (typeof provided !== 'string' || !sameSecret(provided, expected)) {
      throw new UnauthorizedError('Invalid signature');
    }
  };

  app.get('/health', async () => {
    await db.$queryRaw`SELECT 1`;
    return { status: 'ok' };
  });

  app.get(`${API}/listings`, async (request) => {
    const { channel } = z.strictObject({ channel: channelSchema }).parse(request.query);
    return { listings: await listListings(db, channel) };
  });

  // ---- Website ----
  app.post(`${API}/website/orders`, async (request, reply) => {
    const body = orderBody.parse(request.body);
    const { order, created } = await ingestOrder(db, {
      channel: 'WEBSITE',
      externalOrderId: idempotencyKey(request),
      buyerEmail: body.email,
      buyerName: body.name,
      items: body.items,
    });
    return reply.code(created ? 201 : 200).send({
      orderNo: order.orderNo,
      status: order.status,
      totalSen: order.totalSen,
      units: order.units.map((unit) => ({ unitNo: unit.unitNo, status: unit.status })),
    });
  });

  app.get(`${API}/website/orders/:orderNo/esims`, async (request) => {
    const { orderNo } = orderNoParams.parse(request.params);
    const { email } = z.strictObject({ email: z.email() }).parse(request.query);
    return { esims: await listBuyerEsims(db, { orderNo, email }) };
  });

  app.post(`${API}/website/orders/:orderNo/refunds`, async (request, reply) => {
    const { orderNo } = orderNoParams.parse(request.params);
    const body = websiteRefundBody.parse(request.body);
    await listBuyerEsims(db, { orderNo, email: body.email }); // proves the caller owns the order
    const { refund, created } = await requestRefund(
      db,
      {
        channel: 'WEBSITE',
        source: 'WEBSITE_BUYER',
        requestKey: idempotencyKey(request),
        order: { orderNo },
        reason: body.reason,
        quantity: body.quantity,
        unitIds: body.unitIds,
      },
      policy,
    );
    return reply.code(created ? 201 : 200).send(refundView(refund));
  });

  // ---- Provider webhook: the response is whatever the provider's contract requires ----
  app.post(`${API}/webhooks/provider`, async (request, reply) => {
    const result = await handleProviderWebhook(db, request.body, config.PROVIDER_WEBHOOK_SECRET);
    return reply.code(result.status).send(result.body);
  });

  // ---- Shopee and Lazada pushes (our own normalised contract: see README "What is stubbed") ----
  app.post(`${API}/webhooks/:marketplace/orders`, async (request, reply) => {
    const { marketplace } = z.object({ marketplace: marketplaceSchema }).parse(request.params);
    requireMarketplaceSignature(request);
    const body = marketplaceOrderBody.parse(request.body);
    const channel = MARKETPLACE_CHANNEL[marketplace];
    await recordInboundEvent(db, {
      source: channel,
      eventKey: `order:${body.orderId}`,
      type: 'order',
      payload: body,
      signatureValid: true,
      outcome: 'RECEIVED',
    });
    const { order, created } = await ingestOrder(db, {
      channel,
      externalOrderId: body.orderId,
      buyerEmail: body.buyerEmail,
      buyerName: body.buyerName,
      placedAt: body.placedAt ? new Date(body.placedAt) : undefined,
      items: body.items.map((item) => ({
        sku: item.sku,
        quantity: item.quantity,
        unitPriceSen: item.unitPriceSen,
        externalItemId: item.itemId,
      })),
    });
    return reply.code(200).send({ orderNo: order.orderNo, created });
  });

  app.post(`${API}/webhooks/:marketplace/refunds`, async (request, reply) => {
    const { marketplace } = z.object({ marketplace: marketplaceSchema }).parse(request.params);
    requireMarketplaceSignature(request);
    const body = marketplaceRefundBody.parse(request.body);
    const channel = MARKETPLACE_CHANNEL[marketplace];
    await recordInboundEvent(db, {
      source: channel,
      eventKey: `refund:${body.refundId}`,
      type: 'refund',
      payload: body,
      signatureValid: true,
      outcome: 'RECEIVED',
    });
    const { refund, created } = await requestRefund(
      db,
      {
        channel,
        source: MARKETPLACE_REFUND_SOURCE[marketplace],
        requestKey: body.refundId,
        order: { externalOrderId: body.orderId },
        reason: body.reason,
        quantity: body.quantity,
        buyerRefundSen: body.amountSen,
      },
      policy,
    );
    return reply.code(created ? 201 : 200).send(refundView(refund));
  });

  // ---- Admin ----
  app.put(`${API}/admin/prices/:channel/:sku`, async (request) => {
    const actor = requireAdmin(request);
    const params = skuParams.parse(request.params);
    const { priceSen } = z.strictObject({ priceSen: z.number().int() }).parse(request.body);
    return setPriceOverride(db, { ...params, priceSen, actor });
  });

  app.delete(`${API}/admin/prices/:channel/:sku`, async (request) => {
    requireAdmin(request);
    return clearPriceOverride(db, skuParams.parse(request.params));
  });

  app.put(`${API}/admin/pricing`, async (request) => {
    requireAdmin(request);
    const body = z
      .strictObject({ markup: z.string().optional(), usdMyrRate: z.string().optional() })
      .parse(request.body);
    return updatePricingConfig(db, body);
  });

  app.post(`${API}/admin/refund-lines/:id/provider-credit`, async (request) => {
    const actor = requireAdmin(request);
    const { id } = idParams.parse(request.params);
    const { creditUsdCents } = z
      .strictObject({ creditUsdCents: z.number().int() })
      .parse(request.body);
    return recordProviderCredit(db, { refundLineId: id, creditUsdCents, actor });
  });

  app.post(`${API}/admin/units/:id/retry-purchase`, async (request, reply) => {
    requireAdmin(request);
    const { id } = idParams.parse(request.params);
    const purchase = await retryFailedUnit(db, id);
    return reply.code(201).send({ attempt: purchase.attempt, status: purchase.status });
  });

  app.put(`${API}/admin/orders/:orderNo/settlement`, async (request) => {
    requireAdmin(request);
    const { orderNo } = orderNoParams.parse(request.params);
    return recordSettlement(db, { orderNo, ...settlementBody.parse(request.body) });
  });

  app.get(`${API}/admin/orders/:orderNo/profit`, async (request) => {
    requireAdmin(request);
    const { orderNo } = orderNoParams.parse(request.params);
    return computeOrderProfit(db, orderNo);
  });

  app.get(`${API}/admin/reports/profit`, async (request) => {
    requireAdmin(request);
    const query = z
      .strictObject({
        from: z.iso.datetime(),
        to: z.iso.datetime(),
        channel: channelSchema.optional(),
      })
      .parse(request.query);
    const rows = await profitReport(db, {
      from: new Date(query.from),
      to: new Date(query.to),
      channel: query.channel,
    });
    return { rows };
  });

  return app;
}
