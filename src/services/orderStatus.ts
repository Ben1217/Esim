import type { Prisma, OrderStatus, UnitStatus } from '../generated/prisma/client.js';

const DELIVERABLE: readonly UnitStatus[] = ['READY', 'DELIVERED'];

/** Pure rule: derive the order status from its units' statuses. */
export function deriveOrderStatus(unitStatuses: readonly UnitStatus[]): OrderStatus {
  if (unitStatuses.length === 0) return 'RECEIVED';
  const refunded = unitStatuses.filter((s) => s === 'REFUNDED').length;
  if (refunded === unitStatuses.length) return 'REFUNDED';
  const live = unitStatuses.filter((s) => s !== 'REFUNDED');
  if (live.some((s) => s === 'FAILED')) return 'NEEDS_ATTENTION';
  if (refunded > 0) return 'PARTIALLY_REFUNDED';
  return live.every((s) => DELIVERABLE.includes(s)) ? 'FULFILLED' : 'RECEIVED';
}

export async function refreshOrderStatus(
  tx: Prisma.TransactionClient,
  orderId: number,
): Promise<OrderStatus> {
  const units = await tx.orderUnit.findMany({ where: { orderId }, select: { status: true } });
  const status = deriveOrderStatus(units.map((u) => u.status));
  await tx.order.update({ where: { id: orderId }, data: { status } });
  return status;
}
