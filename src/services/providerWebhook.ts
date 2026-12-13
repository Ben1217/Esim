import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Channel } from '../domain/types.js';
import { PROVIDER_OK } from '../provider/client.js';
import { verifySignature } from '../provider/signature.js';
import { DELIVERY_METHOD } from './delivery.js';
import { isUniqueViolation } from './errors.js';
import { markPurchaseFailed } from './fulfilment.js';
import { markInboundEventProcessed, recordInboundEvent } from './inbound.js';
import { refreshOrderStatus } from './orderStatus.js';

/** The provider treats anything but exactly this body as a failure and retries. */
export const PROVIDER_ACK = { code: '0000', msg: 'success' } as const;

const EVENT_ORDER_CREATED = 1;
const EVENT_PROFILE_STATUS = 4;
const EVENT_ORDER_STATUS = 5;
const INITIAL_PROVIDER_STATUS = 'NOTACTIVE';
/** Purchases the provider may still answer for: the create call is queued or was sent. */
const IN_FLIGHT_PURCHASE = new Set(['PENDING', 'SENT']);

const eventSchema = z.looseObject({
  code: z.string(),
  msg: z.string().optional(),
  timestamp: z.string().optional(),
  data: z.looseObject({
    eventType: z.number(),
    idempotencyKey: z.string().optional(),
    orderInfo: z
      .looseObject({
        orderNo: z.string().optional(),
        channelOrderNo: z.string().optional(),
        iccid: z.string().optional(),
        qrCode: z.string().optional(),
      })
      .optional(),
    data: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
});
type ProviderEvent = z.infer<typeof eventSchema>;

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function handleProviderWebhook(
  db: Db,
  body: unknown,
  secret: string,
): Promise<WebhookResult> {
  if (!verifySignature(body, secret)) {
    await recordInboundEvent(db, {
      source: 'PROVIDER',
      eventKey: `rejected:${sha256(body)}`,
      type: 'unknown',
      payload: (body ?? null) as never,
      signatureValid: false,
      outcome: 'REJECTED',
    });
    return { status: 401, body: { message: 'Invalid signature' } };
  }

  const parsed = eventSchema.safeParse(body);
  if (!parsed.success) {
    await recordInboundEvent(db, {
      source: 'PROVIDER',
      eventKey: `unparsed:${sha256(body)}`,
      type: 'unknown',
      payload: body as never,
      signatureValid: true,
      outcome: 'IGNORED',
    });
    return { status: 200, body: PROVIDER_ACK };
  }

  const event = parsed.data;
  const eventKey = keyOf(event);
  const isFirstDelivery = await recordInboundEvent(db, {
    source: 'PROVIDER',
    eventKey,
    type: `eventType:${event.data.eventType}`,
    payload: body as never,
    signatureValid: true,
    outcome: 'RECEIVED',
  });

  // Processing is idempotent, so a redelivery is simply handled again: if the first attempt
  // crashed half way, the redelivery finishes it; otherwise it changes nothing.
  const outcome = await process(db, event);
  if (isFirstDelivery) await markInboundEventProcessed(db, 'PROVIDER', eventKey, outcome);
  return { status: 200, body: PROVIDER_ACK };
}

function keyOf(event: ProviderEvent): string {
  const { eventType, idempotencyKey, orderInfo } = event.data;
  if (eventType === EVENT_ORDER_CREATED) {
    return `1:${idempotencyKey ?? orderInfo?.channelOrderNo ?? sha256(event.data)}:${event.code}`;
  }
  return `${eventType}:${sha256(event.data.data ?? event.data)}`;
}

async function process(db: Db, event: ProviderEvent): Promise<string> {
  switch (event.data.eventType) {
    case EVENT_ORDER_CREATED:
      return processOrderCreated(db, event);
    case EVENT_PROFILE_STATUS:
    case EVENT_ORDER_STATUS:
      return processStatusEvent(db, event);
    default:
      return 'IGNORED';
  }
}

interface PurchaseRow {
  id: number;
  status: string;
  unitId: number;
}

async function processOrderCreated(db: Db, event: ProviderEvent): Promise<string> {
  try {
    return await db.$transaction(async (tx) => {
      const { idempotencyKey, orderInfo } = event.data;
      let rows: PurchaseRow[] = idempotencyKey
        ? await tx.$queryRaw<PurchaseRow[]>`
            SELECT "id", "status", "unitId" FROM "ProviderPurchase"
            WHERE "idempotencyKey" = ${idempotencyKey} FOR UPDATE`
        : [];
      if (rows.length === 0 && orderInfo?.channelOrderNo) {
        rows = await tx.$queryRaw<PurchaseRow[]>`
          SELECT p."id", p."status", p."unitId" FROM "ProviderPurchase" p
          JOIN "OrderUnit" u ON u."id" = p."unitId"
          WHERE u."channelOrderNo" = ${orderInfo.channelOrderNo}
            AND p."status" IN ('PENDING', 'SENT', 'ISSUED')
          FOR UPDATE OF p`;
      }
      const purchase = rows[0];
      if (!purchase) return 'UNMATCHED';
      if (purchase.status === 'ISSUED') return 'DUPLICATE';

      if (event.code !== PROVIDER_OK) {
        // A failure only applies to a purchase still in flight. A repeat of it for an attempt that
        // already failed (or was cancelled by a refund) must not touch the unit, which may by now
        // belong to an admin's newer attempt.
        if (!IN_FLIGHT_PURCHASE.has(purchase.status)) {
          return purchase.status === 'FAILED' ? 'DUPLICATE' : 'IGNORED';
        }
        await markPurchaseFailed(tx, purchase.id, event.code, event.msg ?? 'issue failed');
        return 'FAILED_RECORDED';
      }
      if (!orderInfo?.iccid || !orderInfo.qrCode) return 'INVALID';

      await tx.providerPurchase.update({
        where: { id: purchase.id },
        data: {
          status: 'ISSUED',
          issuedAt: new Date(),
          lockedUntil: null,
          failureCode: null,
          failureMessage: null,
          ...(orderInfo.orderNo ? { providerOrderNo: orderInfo.orderNo } : {}),
        },
      });
      const unit = await tx.orderUnit.findUniqueOrThrow({
        where: { id: purchase.unitId },
        include: { order: { select: { channel: true, buyerEmail: true } } },
      });
      const refunded = unit.status === 'REFUNDED';
      await tx.orderUnit.update({
        where: { id: unit.id },
        data: {
          iccid: orderInfo.iccid,
          qrCode: orderInfo.qrCode,
          providerStatus: INITIAL_PROVIDER_STATUS,
          providerStatusAt: new Date(event.timestamp ?? Date.now()),
          // A refunded eSIM is stored (we paid for it) but never delivered or shown.
          status: refunded ? 'REFUNDED' : 'READY',
        },
      });
      if (!refunded) {
        await tx.delivery.create({
          data: {
            unitId: unit.id,
            method: DELIVERY_METHOD[unit.order.channel as Channel],
            recipient: unit.order.buyerEmail,
          },
        });
      }
      await refreshOrderStatus(tx, unit.orderId);
      return 'ISSUED';
    });
  } catch (error) {
    // The provider reused an ICCID we already hold: record it for a human, do not loop on retries.
    if (isUniqueViolation(error)) return 'CONFLICT';
    throw error;
  }
}

async function processStatusEvent(db: Db, event: ProviderEvent): Promise<string> {
  const items = event.data.data ?? [];
  const isOrderStatus = event.data.eventType === EVENT_ORDER_STATUS;
  let updated = 0;
  for (const item of items) {
    const iccid = typeof item.iccid === 'string' ? item.iccid : undefined;
    const channelOrderNo =
      typeof item.channelOrderNo === 'string' ? item.channelOrderNo : undefined;
    const unit = await db.orderUnit.findFirst({
      where: {
        OR: [...(iccid ? [{ iccid }] : []), ...(channelOrderNo ? [{ channelOrderNo }] : [])],
      },
    });
    if (!unit) continue;
    if (isOrderStatus) {
      const at = new Date(String(item.statusChangeTime ?? event.timestamp ?? Date.now()));
      // updateMany with a time guard: a late retry of an older event cannot overwrite a newer one.
      const result = await db.orderUnit.updateMany({
        where: { id: unit.id, OR: [{ providerStatusAt: null }, { providerStatusAt: { lte: at } }] },
        data: { providerStatus: String(item.orderStatus), providerStatusAt: at },
      });
      updated += result.count;
    } else {
      await db.orderUnit.update({
        where: { id: unit.id },
        data: { profileState: String(item.state) },
      });
      updated += 1;
    }
  }
  return updated > 0 ? 'STATUS_UPDATED' : 'UNMATCHED';
}
