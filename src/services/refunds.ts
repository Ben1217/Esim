import type { Db } from '../db.js';
import type { Channel } from '../domain/types.js';
import type { RefundSource } from '../generated/prisma/client.js';
import { ConflictError, NotFoundError, ValidationError, isUniqueViolation } from './errors.js';
import { refreshOrderStatus } from './orderStatus.js';

const NOT_ACTIVATED_STATUSES = new Set(['NOTACTIVE']);
const PERCENT = 100;

export interface RefundRequest {
  channel: Channel;
  source: RefundSource;
  /** Idempotency: the platform's refund id, or the website request's Idempotency-Key. */
  requestKey: string;
  order: { orderNo: string } | { externalOrderId: string };
  reason: string;
  /** Which eSIMs: explicit units, or a quantity (the least-used ones are chosen first). */
  unitIds?: number[];
  quantity?: number;
  /** Total the buyer gets back, MYR sen. Required from marketplaces; optional elsewhere. */
  buyerRefundSen?: number;
}

export interface RefundPolicy {
  /** Share of the paid price refunded for an eSIM that has already been activated. */
  usedRefundPercent: number;
}

const isActivated = (providerStatus: string | null) =>
  providerStatus !== null && !NOT_ACTIVATED_STATUSES.has(providerStatus);

function splitEvenly(total: number, parts: number): number[] {
  const base = Math.floor(total / parts);
  const remainder = total - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < remainder ? 1 : 0));
}

/**
 * Refunds the chosen eSIMs. The refund line stores what the BUYER gets back; what the PROVIDER
 * credits us is recorded later by an admin on the same line (recordProviderCredit). The refunded
 * units stop being delivered or shown at once; a purchase that was never sent is cancelled.
 */
export async function requestRefund(db: Db, request: RefundRequest, policy: RefundPolicy) {
  if (request.channel !== 'WEBSITE' && request.buyerRefundSen === undefined) {
    throw new ValidationError('The marketplace refund amount is required', {
      buyerRefundSen: ['Required for Shopee and Lazada refunds'],
    });
  }
  try {
    return await db.$transaction((tx) => createRefund(tx, request, policy));
  } catch (error) {
    if (isUniqueViolation(error)) {
      const existing = await db.refund.findUnique({
        where: { channel_requestKey: { channel: request.channel, requestKey: request.requestKey } },
        include: { lines: true },
      });
      if (existing) return { refund: existing, created: false };
      throw new ConflictError('One of these eSIMs has already been refunded');
    }
    throw error;
  }
}

async function createRefund(
  tx: Parameters<Parameters<Db['$transaction']>[0]>[0],
  request: RefundRequest,
  policy: RefundPolicy,
) {
  const order = await tx.order.findFirst({
    where: { channel: request.channel, ...request.order },
  });
  if (!order) throw new NotFoundError('Order not found');

  const existing = await tx.refund.findUnique({
    where: { channel_requestKey: { channel: request.channel, requestKey: request.requestKey } },
    include: { lines: true },
  });
  if (existing) {
    if (existing.orderId !== order.id)
      throw new ConflictError('This refund key belongs to another order');
    return { refund: existing, created: false };
  }

  // One refund at a time per order: serialises "refund 1 of 3" arriving twice.
  await tx.$queryRaw`SELECT "id" FROM "OrderUnit" WHERE "orderId" = ${order.id} FOR UPDATE`;
  const units = await tx.orderUnit.findMany({
    where: { orderId: order.id },
    orderBy: { unitNo: 'asc' },
    include: { item: { select: { unitPriceSen: true } } },
  });
  const chosen = chooseUnits(units, request);

  const prices = chosen.map((u) => u.item.unitPriceSen);
  const amounts =
    request.buyerRefundSen === undefined
      ? chosen.map((u, i) => policyAmount(prices[i] ?? 0, u.providerStatus, policy))
      : splitTotal(request.buyerRefundSen, prices);

  const refund = await tx.refund.create({
    data: {
      orderId: order.id,
      channel: request.channel,
      source: request.source,
      requestKey: request.requestKey,
      reason: request.reason,
      lines: {
        create: chosen.map((u, i) => ({
          unitId: u.id,
          buyerRefundSen: amounts[i] ?? 0,
          providerStatusAtRefund: u.providerStatus,
        })),
      },
    },
    include: { lines: true },
  });

  const ids = chosen.map((u) => u.id);
  await tx.orderUnit.updateMany({
    where: { id: { in: ids } },
    data: { status: 'REFUNDED', refundedAt: new Date() },
  });
  // Never sent to the provider: nothing was bought, so cancel it and save the cost.
  await tx.providerPurchase.updateMany({
    where: { unitId: { in: ids }, status: 'PENDING', sendAttempts: 0 },
    data: { status: 'CANCELLED' },
  });
  await tx.delivery.updateMany({
    where: { unitId: { in: ids }, status: 'PENDING' },
    data: { status: 'CANCELLED' },
  });
  await refreshOrderStatus(tx, order.id);
  return { refund, created: true };
}

type UnitRow = Awaited<ReturnType<Db['orderUnit']['findMany']>>[number] & {
  item: { unitPriceSen: number };
};

function chooseUnits(units: UnitRow[], request: RefundRequest): UnitRow[] {
  const refundable = units.filter((u) => u.status !== 'REFUNDED');
  if (request.unitIds && request.unitIds.length > 0) {
    const byId = new Map(units.map((u) => [u.id, u]));
    return request.unitIds.map((id) => {
      const unit = byId.get(id);
      if (!unit) throw new ValidationError(`Unit ${id} is not part of this order`);
      if (unit.status === 'REFUNDED')
        throw new ConflictError(`Unit ${id} has already been refunded`);
      return unit;
    });
  }
  if (request.quantity === undefined || request.quantity < 1) {
    throw new ValidationError('Say which eSIMs to refund: unitIds or a quantity');
  }
  if (request.quantity > refundable.length) {
    throw new ConflictError(
      `Only ${refundable.length} eSIM(s) of this order can still be refunded`,
    );
  }
  // Prefer eSIMs that were never activated (full provider credit is likelier), then the newest.
  return [...refundable]
    .sort(
      (a, b) =>
        Number(isActivated(a.providerStatus)) - Number(isActivated(b.providerStatus)) ||
        b.unitNo - a.unitNo,
    )
    .slice(0, request.quantity);
}

function policyAmount(
  priceSen: number,
  providerStatus: string | null,
  policy: RefundPolicy,
): number {
  return isActivated(providerStatus)
    ? Math.floor((priceSen * policy.usedRefundPercent) / PERCENT)
    : priceSen;
}

function splitTotal(total: number, prices: number[]): number[] {
  if (!Number.isInteger(total) || total < 0) {
    throw new ValidationError('The refund amount must be a non-negative whole number of sen');
  }
  const paid = prices.reduce((a, b) => a + b, 0);
  if (total > paid) {
    throw new ValidationError(
      `The refund (${total}) is more than the ${paid} paid for these eSIMs`,
    );
  }
  return splitEvenly(total, prices.length);
}

/**
 * Admin records what the provider credited us for one refunded eSIM (0 is a valid answer).
 * It is a separate fact from what the buyer got back, and it is write-once: the same value again
 * is accepted (a retry), a different value is refused.
 */
export async function recordProviderCredit(
  db: Db,
  input: { refundLineId: number; creditUsdCents: number; actor: string },
) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "RefundLine" WHERE "id" = ${input.refundLineId} FOR UPDATE`;
    const line = await tx.refundLine.findUnique({
      where: { id: input.refundLineId },
      include: { unit: { select: { costUsdCents: true, iccid: true } } },
    });
    if (!line) throw new NotFoundError('Refund line not found');
    const { creditUsdCents } = input;
    if (!Number.isInteger(creditUsdCents) || creditUsdCents < 0) {
      throw new ValidationError('The credit must be a non-negative whole number of USD cents');
    }
    if (creditUsdCents > line.unit.costUsdCents) {
      throw new ValidationError(
        `The credit cannot exceed what the eSIM cost (${line.unit.costUsdCents} cents)`,
      );
    }
    if (creditUsdCents > 0 && line.unit.iccid === null) {
      throw new ValidationError('No eSIM was bought for this unit, so there is nothing to credit');
    }
    if (line.providerCreditUsdCents !== null) {
      if (line.providerCreditUsdCents === creditUsdCents) return line;
      throw new ConflictError('A different provider credit was already recorded for this eSIM');
    }
    const updated = await tx.refundLine.update({
      where: { id: line.id },
      data: {
        providerCreditUsdCents: creditUsdCents,
        providerCreditRecordedAt: new Date(),
        providerCreditRecordedBy: input.actor,
      },
    });
    const open = await tx.refundLine.count({
      where: { refundId: line.refundId, providerCreditUsdCents: null },
    });
    if (open === 0)
      await tx.refund.update({ where: { id: line.refundId }, data: { status: 'SETTLED' } });
    return updated;
  });
}
