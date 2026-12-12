import { randomUUID } from 'node:crypto';
import type { Db, DbOrTx } from '../db.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PROVIDER_OK, type ProviderClient, type ProviderEnvelope } from '../provider/client.js';
import { ConflictError, isUniqueViolation } from './errors.js';
import { refreshOrderStatus } from './orderStatus.js';

const DEFAULT_BATCH_SIZE = 20;
const CLAIM_LEASE_MS = 60_000;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const MAX_BACKOFF_EXPONENT = 10;

/** Provider answers that will never succeed on a retry: the eSIM was not bought. */
const DEFINITIVE_SUB_CODES = new Set(['4001', '4009', '4010', '4013', '5013']);
const DEFINITIVE_CODES = new Set(['1003', '2001']);

interface ClaimedPurchase {
  id: number;
  idempotencyKey: string;
  unitId: number;
  sendAttempts: number;
}

type Outcome = 'sent' | 'failed' | 'retrying';

export function isDefinitiveFailure(envelope: ProviderEnvelope): boolean {
  if (DEFINITIVE_CODES.has(envelope.code)) return true;
  return (
    envelope.code === '5000' &&
    envelope.subCode !== undefined &&
    DEFINITIVE_SUB_CODES.has(envelope.subCode)
  );
}

/**
 * Takes a batch of due purchases. SKIP LOCKED means two workers never take the same row, and the
 * lease means a worker that crashes after claiming releases the row by itself.
 */
async function claimDuePurchases(db: Db, now: Date, batchSize: number): Promise<ClaimedPurchase[]> {
  const leaseEnd = new Date(now.getTime() + CLAIM_LEASE_MS);
  return db.$queryRaw<ClaimedPurchase[]>`
    UPDATE "ProviderPurchase" p
    SET "lockedUntil" = ${leaseEnd}, "sendAttempts" = p."sendAttempts" + 1
    WHERE p."id" IN (
      SELECT pp."id" FROM "ProviderPurchase" pp
      JOIN "OrderUnit" u ON u."id" = pp."unitId"
      WHERE pp."status" = 'PENDING'
        AND pp."nextAttemptAt" <= ${now}
        AND (pp."lockedUntil" IS NULL OR pp."lockedUntil" < ${now})
        AND u."status" <> 'REFUNDED'
      ORDER BY pp."id"
      LIMIT ${batchSize}
      FOR UPDATE OF pp SKIP LOCKED
    )
    RETURNING p."id", p."idempotencyKey", p."unitId", p."sendAttempts"`;
}

/** Marks a purchase and its unit failed (the eSIM was not issued) and flags the order. */
export async function markPurchaseFailed(
  tx: Prisma.TransactionClient,
  purchaseId: number,
  code: string,
  message: string,
): Promise<void> {
  const purchase = await tx.providerPurchase.update({
    where: { id: purchaseId },
    data: { status: 'FAILED', failureCode: code, failureMessage: message, lockedUntil: null },
    include: { unit: { select: { id: true, orderId: true } } },
  });
  await tx.orderUnit.updateMany({
    where: { id: purchase.unit.id, status: { in: ['PENDING_PURCHASE', 'AWAITING_ESIM'] } },
    data: { status: 'FAILED' },
  });
  await refreshOrderStatus(tx, purchase.unit.orderId);
}

async function applyEnvelope(
  db: Db,
  claim: ClaimedPurchase,
  envelope: ProviderEnvelope<{ orderNo: string }>,
  now: Date,
): Promise<Outcome> {
  if (envelope.code === PROVIDER_OK && envelope.data?.orderNo) {
    // updateMany + status guard: if the webhook already issued the eSIM, we must not step back.
    await db.$transaction(async (tx) => {
      await tx.providerPurchase.updateMany({
        where: { id: claim.id, status: 'PENDING' },
        data: { status: 'SENT', providerOrderNo: envelope.data?.orderNo, lockedUntil: null },
      });
      await tx.orderUnit.updateMany({
        where: { id: claim.unitId, status: 'PENDING_PURCHASE' },
        data: { status: 'AWAITING_ESIM' },
      });
    });
    return 'sent';
  }
  if (isDefinitiveFailure(envelope)) {
    await db.$transaction((tx) =>
      markPurchaseFailed(
        tx,
        claim.id,
        envelope.subCode ?? envelope.code,
        envelope.subMsg ?? envelope.msg,
      ),
    );
    return 'failed';
  }
  await scheduleRetry(db, claim, now, `${envelope.code}/${envelope.subCode ?? ''} ${envelope.msg}`);
  return 'retrying';
}

/** Same idempotency key on every retry, so a timeout that actually bought the eSIM cannot double-buy. */
async function scheduleRetry(
  db: Db,
  claim: ClaimedPurchase,
  now: Date,
  reason: string,
): Promise<void> {
  const exponent = Math.min(claim.sendAttempts, MAX_BACKOFF_EXPONENT);
  const delay = Math.min(BASE_BACKOFF_MS * 2 ** exponent, MAX_BACKOFF_MS);
  await db.providerPurchase.updateMany({
    where: { id: claim.id, status: 'PENDING' },
    data: {
      lockedUntil: null,
      nextAttemptAt: new Date(now.getTime() + delay),
      failureMessage: reason,
    },
  });
}

async function sendOne(
  db: Db,
  provider: ProviderClient,
  claim: ClaimedPurchase,
  now: Date,
): Promise<Outcome> {
  const unit = await db.orderUnit.findUniqueOrThrow({
    where: { id: claim.unitId },
    select: {
      channelOrderNo: true,
      item: { select: { product: { select: { productCode: true } } } },
    },
  });
  let envelope: ProviderEnvelope<{ orderNo: string }>;
  try {
    envelope = await provider.createOrder({
      productCode: unit.item.product.productCode,
      channelOrderNo: unit.channelOrderNo,
      idempotencyKey: claim.idempotencyKey,
    });
  } catch (error) {
    await scheduleRetry(db, claim, now, error instanceof Error ? error.message : String(error));
    return 'retrying';
  }
  return applyEnvelope(db, claim, envelope, now);
}

export async function processPendingPurchases(
  db: Db,
  provider: ProviderClient,
  options: { batchSize?: number; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const claimed = await claimDuePurchases(db, now, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const result: Record<Outcome, number> = { sent: 0, failed: 0, retrying: 0 };
  for (const claim of claimed) {
    result[await sendOne(db, provider, claim, now)] += 1;
  }
  return result;
}

/** Admin action: buy again after a definitive failure. A new attempt gets a new idempotency key. */
export async function retryFailedUnit(db: Db, unitId: number) {
  try {
    return await db.$transaction(async (tx) => {
      const unit = await tx.orderUnit.findUniqueOrThrow({
        where: { id: unitId },
        include: { purchases: { select: { attempt: true } } },
      });
      if (unit.status !== 'FAILED') {
        throw new ConflictError(
          `Unit ${unitId} is ${unit.status}, only FAILED units can be retried`,
        );
      }
      const attempt = Math.max(...unit.purchases.map((p) => p.attempt)) + 1;
      const purchase = await tx.providerPurchase.create({
        data: { unitId, attempt, idempotencyKey: randomUUID() },
      });
      await tx.orderUnit.update({ where: { id: unitId }, data: { status: 'PENDING_PURCHASE' } });
      await refreshOrderStatus(tx, unit.orderId);
      return purchase;
    });
  } catch (error) {
    if (isUniqueViolation(error))
      throw new ConflictError(`Unit ${unitId} already has a live purchase`);
    throw error;
  }
}

export type { DbOrTx };
