import type { Db } from '../db.js';
import { convertUsdCentsToMyrSen } from '../domain/money.js';
import type { Channel } from '../domain/types.js';
import type { SettlementSource } from '../generated/prisma/client.js';
import { NotFoundError, ValidationError } from './errors.js';

/**
 * Profit in MYR sen. Where each number comes from:
 *  - revenue: what the channel actually pays us (Shopee escrow amount, Lazada finance
 *    transactions) stored in OrderSettlement. Without it: the order total, flagged ESTIMATED for
 *    marketplaces (their fees are unknown). Website: the order total, no payment fee assumed.
 *  - buyer refunds: RefundLine.buyerRefundSen (MYR). Skipped when the settlement already
 *    deducts them (refundsReflected), so nothing is subtracted twice.
 *  - cost: the provider cost (USD cents) of every eSIM that was actually issued, converted with
 *    the USD to MYR rate stored on the order when it was placed.
 *  - provider credit: what the provider credited back (USD cents, recorded by an admin), converted
 *    with the same rate. Credits not yet recorded count as 0 and keep the status ESTIMATED.
 * Each unit is converted on its own, so order, day and channel totals always add up exactly.
 */

export type ProfitStatus = 'SETTLED' | 'ESTIMATED';

export interface UnitLedgerRow {
  unitId: number;
  destinationKey: string;
  refunded: boolean;
  revenueSen: number;
  buyerRefundSen: number;
  costSen: number;
  creditSen: number;
}

export interface OrderProfit {
  orderNo: string;
  channel: Channel;
  currency: 'MYR';
  fxUsdMyrRate: string;
  status: ProfitStatus;
  revenueSource: SettlementSource | 'ORDER_TOTAL';
  revenueSen: number;
  buyerRefundsSen: number;
  providerCostSen: number;
  providerCreditSen: number;
  pendingProviderCredits: number;
  profitSen: number;
  units: UnitLedgerRow[];
}

const orderForProfit = {
  settlement: true,
  items: { include: { product: { select: { destinationKey: true } } } },
  units: { include: { refundLines: true }, orderBy: { unitNo: 'asc' as const } },
};

type OrderRow = Awaited<ReturnType<Db['order']['findMany']>>[number] & {
  settlement: {
    netRevenueSen: number;
    refundsReflected: boolean;
    isFinal: boolean;
    source: SettlementSource;
  } | null;
  items: Array<{ id: number; unitPriceSen: number; product: { destinationKey: string } }>;
  units: Array<{
    id: number;
    orderItemId: number;
    status: string;
    iccid: string | null;
    costUsdCents: number;
    refundLines: Array<{ buyerRefundSen: number; providerCreditUsdCents: number | null }>;
  }>;
};

export function profitOfOrder(order: OrderRow): OrderProfit {
  const rate = order.fxUsdMyrRate.toFixed();
  const itemById = new Map(order.items.map((i) => [i.id, i]));
  const netRevenue = order.settlement?.netRevenueSen ?? order.totalSen;
  const refundsReflected = order.settlement?.refundsReflected ?? false;

  // Revenue per unit: its share of what the channel paid; the first unit absorbs the remainder.
  const shares = order.units.map((u) => {
    const price = itemById.get(u.orderItemId)?.unitPriceSen ?? 0;
    return order.totalSen === 0 ? 0 : Math.floor((price * netRevenue) / order.totalSen);
  });
  if (shares.length > 0)
    shares[0] = (shares[0] ?? 0) + (netRevenue - shares.reduce((a, b) => a + b, 0));

  let pending = 0;
  const units = order.units.map((u, i): UnitLedgerRow => {
    const line = u.refundLines[0];
    const credit = line?.providerCreditUsdCents ?? null;
    if (line && credit === null) pending += 1;
    return {
      unitId: u.id,
      destinationKey: itemById.get(u.orderItemId)?.product.destinationKey ?? '',
      refunded: u.status === 'REFUNDED',
      revenueSen: shares[i] ?? 0,
      buyerRefundSen: refundsReflected ? 0 : (line?.buyerRefundSen ?? 0),
      costSen: u.iccid ? convertUsdCentsToMyrSen(u.costUsdCents, rate) : 0,
      creditSen: credit === null ? 0 : convertUsdCentsToMyrSen(credit, rate),
    };
  });

  const sum = (pick: (u: UnitLedgerRow) => number) =>
    units.reduce((total, u) => total + pick(u), 0);
  const revenueSen = sum((u) => u.revenueSen);
  const buyerRefundsSen = sum((u) => u.buyerRefundSen);
  const providerCostSen = sum((u) => u.costSen);
  const providerCreditSen = sum((u) => u.creditSen);

  const channel = order.channel as Channel;
  const settled = order.settlement ? order.settlement.isFinal : channel === 'WEBSITE';
  return {
    orderNo: order.orderNo,
    channel,
    currency: 'MYR',
    fxUsdMyrRate: rate,
    status: settled && pending === 0 ? 'SETTLED' : 'ESTIMATED',
    revenueSource: order.settlement?.source ?? 'ORDER_TOTAL',
    revenueSen,
    buyerRefundsSen,
    providerCostSen,
    providerCreditSen,
    pendingProviderCredits: pending,
    profitSen: revenueSen - buyerRefundsSen - providerCostSen + providerCreditSen,
    units,
  };
}

export async function computeOrderProfit(db: Db, orderNo: string): Promise<OrderProfit> {
  const order = await db.order.findUnique({ where: { orderNo }, include: orderForProfit });
  if (!order) throw new NotFoundError('Order not found');
  return profitOfOrder(order as unknown as OrderRow);
}

/** Records what the channel actually pays for an order (a Shopee escrow, a Lazada finance row...). */
export async function recordSettlement(
  db: Db,
  input: {
    orderNo: string;
    source: SettlementSource;
    netRevenueSen: number;
    feesSen: number;
    refundsReflected: boolean;
    isFinal: boolean;
  },
) {
  if (!Number.isInteger(input.netRevenueSen) || input.netRevenueSen < 0 || input.feesSen < 0) {
    throw new ValidationError('Settlement amounts must be non-negative whole numbers of sen');
  }
  const order = await db.order.findUnique({
    where: { orderNo: input.orderNo },
    select: { id: true },
  });
  if (!order) throw new NotFoundError('Order not found');
  const data = {
    source: input.source,
    netRevenueSen: input.netRevenueSen,
    feesSen: input.feesSen,
    refundsReflected: input.refundsReflected,
    isFinal: input.isFinal,
  };
  return db.orderSettlement.upsert({
    where: { orderId: order.id },
    update: { ...data, fetchedAt: new Date() },
    create: { ...data, orderId: order.id, fetchedAt: new Date() },
  });
}

export interface ReportRow {
  channel: Channel;
  destinationKey: string;
  unitsSold: number;
  unitsRefunded: number;
  refundRate: number;
  revenueSen: number;
  buyerRefundsSen: number;
  providerCostSen: number;
  providerCreditSen: number;
  profitSen: number;
}

/**
 * Profit and refund rate by channel and destination. Chosen because the business question this
 * data answers is "is each marketplace worth listing each destination on, after fees, refunds
 * and what the provider does not give back?"
 */
export async function profitReport(
  db: Db,
  range: { from: Date; to: Date; channel?: Channel },
): Promise<ReportRow[]> {
  const orders = await db.order.findMany({
    where: {
      placedAt: { gte: range.from, lt: range.to },
      ...(range.channel ? { channel: range.channel } : {}),
    },
    include: orderForProfit,
  });
  const rows = new Map<string, ReportRow>();
  for (const order of orders) {
    const profit = profitOfOrder(order as unknown as OrderRow);
    for (const unit of profit.units) {
      const key = `${profit.channel}|${unit.destinationKey}`;
      const row =
        rows.get(key) ??
        ({
          channel: profit.channel,
          destinationKey: unit.destinationKey,
          unitsSold: 0,
          unitsRefunded: 0,
          refundRate: 0,
          revenueSen: 0,
          buyerRefundsSen: 0,
          providerCostSen: 0,
          providerCreditSen: 0,
          profitSen: 0,
        } satisfies ReportRow);
      row.unitsSold += 1;
      row.unitsRefunded += unit.refunded ? 1 : 0;
      row.revenueSen += unit.revenueSen;
      row.buyerRefundsSen += unit.buyerRefundSen;
      row.providerCostSen += unit.costSen;
      row.providerCreditSen += unit.creditSen;
      row.profitSen += unit.revenueSen - unit.buyerRefundSen - unit.costSen + unit.creditSen;
      row.refundRate = row.unitsRefunded / row.unitsSold;
      rows.set(key, row);
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.channel.localeCompare(b.channel) || a.destinationKey.localeCompare(b.destinationKey),
  );
}
