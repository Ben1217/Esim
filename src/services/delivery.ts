import type { Db } from '../db.js';
import type { Channel } from '../domain/types.js';
import { refreshOrderStatus } from './orderStatus.js';

const DEFAULT_BATCH_SIZE = 20;
/** Longest wait for one send before it counts as failed (it may still arrive: at-least-once). */
const SEND_TIMEOUT_MS = 10_000;
/** One send plus the row lock and status updates around it; Prisma's default (5 s) is too short. */
const DELIVERY_TX_TIMEOUT_MS = SEND_TIMEOUT_MS + 5_000;

/** How the eSIM reaches the buyer. Both marketplace routes are stubs (no credentials). */
export const DELIVERY_METHOD: Record<Channel, string> = {
  WEBSITE: 'EMAIL',
  SHOPEE: 'SHOPEE_CHAT',
  LAZADA: 'LAZADA_CHAT',
};

export interface EsimMessage {
  method: string;
  recipient: string | null;
  orderNo: string;
  unitNo: number;
  qrCode: string;
}

export interface Notifier {
  /**
   * Sends one eSIM. A thrown error's message is reported to the caller and logged, so it must not
   * contain the recipient's address or the QR code.
   */
  sendEsim(message: EsimMessage): Promise<void>;
}

export class InMemoryNotifier implements Notifier {
  readonly sent: EsimMessage[] = [];
  failNext = 0;

  async sendEsim(message: EsimMessage): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('delivery channel unavailable');
    }
    this.sent.push(message);
  }
}

interface DueDelivery {
  id: number;
}

export interface DeliveryFailure {
  deliveryId: number;
  error: string;
}

export interface DeliveryRunResult {
  sent: number;
  cancelled: number;
  failed: number;
  /** Why each failed delivery failed; they stay pending for the next run. */
  failures: DeliveryFailure[];
}

type DeliveryOutcome =
  | { kind: 'sent' }
  | { kind: 'cancelled' }
  | { kind: 'skipped' }
  | { kind: 'failed'; error: string };

/**
 * Sends pending deliveries. There is exactly one Delivery row per unit (unique unitId), so a
 * repeated provider webhook cannot create a second one. The notifier is called at least once;
 * a crash between sending and committing can repeat one message, never create a second eSIM.
 * A refunded unit is cancelled here instead of being sent.
 */
export async function processDeliveries(
  db: Db,
  notifier: Notifier,
  batchSize = DEFAULT_BATCH_SIZE,
): Promise<DeliveryRunResult> {
  const due = await db.delivery.findMany({
    where: { status: 'PENDING' },
    orderBy: { id: 'asc' },
    take: batchSize,
    select: { id: true },
  });
  const result: DeliveryRunResult = { sent: 0, cancelled: 0, failed: 0, failures: [] };
  for (const { id } of due) {
    const outcome = await deliverOne(db, notifier, id);
    if (outcome.kind === 'sent') result.sent += 1;
    if (outcome.kind === 'cancelled') result.cancelled += 1;
    if (outcome.kind === 'failed') {
      result.failed += 1;
      result.failures.push({ deliveryId: id, error: outcome.error });
    }
  }
  return result;
}

/**
 * One delivery per transaction. A batch in a single transaction would hold every row lock across
 * every send; once a slow channel pushed it past the transaction timeout, the SENT marks of the
 * messages already sent were rolled back and the next run sent them again.
 */
async function deliverOne(db: Db, notifier: Notifier, id: number): Promise<DeliveryOutcome> {
  return db.$transaction(
    async (tx): Promise<DeliveryOutcome> => {
      // SKIP LOCKED: a delivery another worker is sending right now is left to that worker.
      const claimed = await tx.$queryRaw<DueDelivery[]>`
        SELECT "id" FROM "Delivery" WHERE "id" = ${id} AND "status" = 'PENDING'
        FOR UPDATE SKIP LOCKED`;
      if (claimed.length === 0) return { kind: 'skipped' };

      const delivery = await tx.delivery.findUniqueOrThrow({
        where: { id },
        include: { unit: { include: { order: { select: { orderNo: true } } } } },
      });
      const { unit } = delivery;
      if (unit.status === 'REFUNDED' || !unit.qrCode) {
        await tx.delivery.update({ where: { id }, data: { status: 'CANCELLED' } });
        return { kind: 'cancelled' };
      }
      try {
        await withTimeout(
          notifier.sendEsim({
            method: delivery.method,
            recipient: delivery.recipient,
            orderNo: unit.order.orderNo,
            unitNo: unit.unitNo,
            qrCode: unit.qrCode,
          }),
          SEND_TIMEOUT_MS,
        );
      } catch (error) {
        await tx.delivery.update({ where: { id }, data: { attempts: { increment: 1 } } });
        return { kind: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
      await tx.delivery.update({
        where: { id },
        data: { status: 'SENT', sentAt: new Date(), attempts: { increment: 1 } },
      });
      await tx.orderUnit.updateMany({
        where: { id: unit.id, status: 'READY' },
        data: { status: 'DELIVERED' },
      });
      await refreshOrderStatus(tx, unit.orderId);
      return { kind: 'sent' };
    },
    { timeout: DELIVERY_TX_TIMEOUT_MS },
  );
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`send timed out after ${ms} ms`)), ms);
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}
