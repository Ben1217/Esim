import type { DbOrTx } from '../db.js';
import { NotFoundError } from './errors.js';

export interface BuyerEsim {
  unitNo: number;
  status: string;
  /** LPA string for the install QR code. Null while pending and always null once refunded. */
  qrCode: string | null;
}

/**
 * What the website shows a buyer for their order. A refunded eSIM is never shown again: its
 * QR code is withheld even though we keep it stored. The buyer's email stands in for login in
 * this take-home; a real site would use the buyer's session.
 */
export async function listBuyerEsims(
  db: DbOrTx,
  input: { orderNo: string; email: string },
): Promise<BuyerEsim[]> {
  const order = await db.order.findUnique({
    where: { orderNo: input.orderNo },
    include: { units: { orderBy: { unitNo: 'asc' } } },
  });
  const sameBuyer = order?.buyerEmail?.toLowerCase() === input.email.trim().toLowerCase();
  if (!order || order.channel !== 'WEBSITE' || !sameBuyer) {
    throw new NotFoundError('Order not found');
  }
  return order.units.map((u) => ({
    unitNo: u.unitNo,
    status: u.status,
    qrCode: u.status === 'READY' || u.status === 'DELIVERED' ? u.qrCode : null,
  }));
}
