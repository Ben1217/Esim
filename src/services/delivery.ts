import type { Db } from '../db.js';
import type { Channel } from '../domain/types.js';
import { refreshOrderStatus } from './orderStatus.js';

const DEFAULT_BATCH_SIZE = 20;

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
) {
  return db.$transaction(async (tx) => {
    const due = await tx.$queryRaw<DueDelivery[]>`
      SELECT "id" FROM "Delivery" WHERE "status" = 'PENDING'
      ORDER BY "id" LIMIT ${batchSize} FOR UPDATE SKIP LOCKED`;
    const result = { sent: 0, cancelled: 0, failed: 0 };
    for (const { id } of due) {
      const delivery = await tx.delivery.findUniqueOrThrow({
        where: { id },
        include: { unit: { include: { order: { select: { orderNo: true } } } } },
      });
      const { unit } = delivery;
      if (unit.status === 'REFUNDED' || !unit.qrCode) {
        await tx.delivery.update({ where: { id }, data: { status: 'CANCELLED' } });
        result.cancelled += 1;
        continue;
      }
      try {
        await notifier.sendEsim({
          method: delivery.method,
          recipient: delivery.recipient,
          orderNo: unit.order.orderNo,
          unitNo: unit.unitNo,
          qrCode: unit.qrCode,
        });
      } catch {
        await tx.delivery.update({ where: { id }, data: { attempts: { increment: 1 } } });
        result.failed += 1;
        continue;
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
      result.sent += 1;
    }
    return result;
  });
}
