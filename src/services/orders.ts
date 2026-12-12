import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Db, DbOrTx } from '../db.js';
import type { Channel } from '../domain/types.js';
import type { MarketplaceGateway } from '../marketplace/gateway.js';
import { ConflictError, ValidationError, isUniqueViolation } from './errors.js';
import { getEffectivePrices, getPricingConfig } from './pricingService.js';

const MAX_ITEMS_PER_ORDER = 50;
const MAX_QUANTITY_PER_ITEM = 20;
const ORDER_NO_RANDOM_BYTES = 4;
const ORDER_PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };
const FIRST_ATTEMPT = 1;

export interface IngestItem {
  sku: string;
  quantity: number;
  /** What the buyer paid per eSIM (marketplaces). Ignored on the website: we price it ourselves. */
  unitPriceSen?: number;
  externalItemId?: string;
}

export interface IngestOrderInput {
  channel: Channel;
  /** Website: the client's Idempotency-Key. Shopee/Lazada: the platform's order id. */
  externalOrderId: string;
  buyerEmail?: string | null;
  buyerName?: string | null;
  placedAt?: Date;
  items: IngestItem[];
}

function requestHashOf(input: IngestOrderInput): string {
  const items = input.items
    .map((i) => ({
      sku: i.sku,
      q: i.quantity,
      p: i.unitPriceSen ?? null,
      x: i.externalItemId ?? null,
    }))
    .sort((a, b) => `${a.sku}|${a.x}`.localeCompare(`${b.sku}|${b.x}`));
  return createHash('sha256')
    .update(
      JSON.stringify({
        c: input.channel,
        o: input.externalOrderId,
        e: input.buyerEmail ?? null,
        items,
      }),
    )
    .digest('hex');
}

function newOrderNo(channel: Channel, now: Date): string {
  const day = now.toISOString().slice(0, 10).replaceAll('-', '');
  return `${ORDER_PREFIX[channel]}-${day}-${randomBytes(ORDER_NO_RANDOM_BYTES).toString('hex').toUpperCase()}`;
}

function validate(input: IngestOrderInput): void {
  const errors: Record<string, string[]> = {};
  if (input.items.length === 0 || input.items.length > MAX_ITEMS_PER_ORDER) {
    errors.items = [`An order needs 1 to ${MAX_ITEMS_PER_ORDER} items`];
  }
  for (const item of input.items) {
    if (
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_QUANTITY_PER_ITEM
    ) {
      errors[`items.${item.sku}.quantity`] = [
        `Quantity must be a whole number from 1 to ${MAX_QUANTITY_PER_ITEM}`,
      ];
    }
    if (
      item.unitPriceSen !== undefined &&
      (!Number.isInteger(item.unitPriceSen) || item.unitPriceSen < 0)
    ) {
      errors[`items.${item.sku}.unitPriceSen`] = [
        'Price must be a non-negative whole number of sen',
      ];
    }
  }
  if (Object.keys(errors).length > 0) throw new ValidationError('Invalid order', errors);
}

const orderWithUnits = { items: true, units: { orderBy: { unitNo: 'asc' as const } } };

async function findExisting(db: DbOrTx, channel: Channel, externalOrderId: string) {
  return db.order.findUnique({
    where: { channel_externalOrderId: { channel, externalOrderId } },
    include: orderWithUnits,
  });
}

/**
 * Accepts an order exactly once. The same (channel, externalOrderId) always returns the same
 * order: the website retries with its Idempotency-Key, and Shopee/Lazada deliver by webhook AND
 * polling. A website retry with a different payload is a client bug and gets 409.
 */
export async function ingestOrder(db: Db, input: IngestOrderInput) {
  validate(input);
  const requestHash = requestHashOf(input);

  const reuse = async () => {
    const existing = await findExisting(db, input.channel, input.externalOrderId);
    if (!existing) return null;
    if (input.channel === 'WEBSITE' && existing.requestHash !== requestHash) {
      throw new ConflictError('This Idempotency-Key was already used for a different order');
    }
    return { order: existing, created: false };
  };

  const already = await reuse();
  if (already) return already;

  try {
    const order = await db.$transaction(async (tx) => createOrder(tx, input, requestHash));
    return { order, created: true };
  } catch (error) {
    if (isUniqueViolation(error)) {
      const raced = await reuse();
      if (raced) return raced;
    }
    throw error;
  }
}

async function createOrder(
  tx: Parameters<Parameters<Db['$transaction']>[0]>[0],
  input: IngestOrderInput,
  requestHash: string,
) {
  const config = await getPricingConfig(tx);
  const skus = [...new Set(input.items.map((i) => i.sku))];
  const variations = await tx.variation.findMany({
    where: { sku: { in: skus }, channel: input.channel },
    include: { product: true },
  });
  const bySku = new Map(variations.map((v) => [v.sku, v]));
  const unknown = skus.filter((s) => !bySku.has(s));
  if (unknown.length > 0) {
    throw new ValidationError('Unknown sku', {
      items: unknown.map((s) => `No ${input.channel} variation ${s}`),
    });
  }
  const delisted = variations.filter((v) => v.product.status !== 'ACTIVE');
  if (delisted.length > 0) {
    throw new ValidationError('A product is no longer on sale', {
      items: delisted.map((v) => `${v.sku} is no longer on sale`),
    });
  }
  const prices = await getEffectivePrices(tx, input.channel, config);

  const lines = input.items.map((item) => {
    const variation = bySku.get(item.sku)!;
    const ourPrice = prices.get(variation.id)?.priceSen ?? 0;
    const unitPriceSen = input.channel === 'WEBSITE' ? ourPrice : (item.unitPriceSen ?? ourPrice);
    return { item, variation, unitPriceSen };
  });
  const now = new Date();
  const order = await tx.order.create({
    data: {
      orderNo: newOrderNo(input.channel, now),
      channel: input.channel,
      externalOrderId: input.externalOrderId,
      requestHash,
      buyerEmail: input.buyerEmail ?? null,
      buyerName: input.buyerName ?? null,
      totalSen: lines.reduce((sum, l) => sum + l.unitPriceSen * l.item.quantity, 0),
      fxUsdMyrRate: config.usdMyrRate,
      placedAt: input.placedAt ?? now,
    },
  });

  let unitNo = 0;
  for (const line of lines) {
    const orderItem = await tx.orderItem.create({
      data: {
        orderId: order.id,
        variationId: line.variation.id,
        productId: line.variation.productId,
        quantity: line.item.quantity,
        unitPriceSen: line.unitPriceSen,
        externalItemId: line.item.externalItemId ?? null,
      },
    });
    const units = await tx.orderUnit.createManyAndReturn({
      data: Array.from({ length: line.item.quantity }, () => {
        unitNo += 1;
        return {
          orderId: order.id,
          orderItemId: orderItem.id,
          unitNo,
          channelOrderNo: `${order.orderNo}-${unitNo}`,
          costUsdCents: line.variation.product.costUsdCents,
        };
      }),
    });
    // The idempotency key is stored now, before any provider call, so every retry reuses it.
    await tx.providerPurchase.createMany({
      data: units.map((u) => ({
        unitId: u.id,
        attempt: FIRST_ATTEMPT,
        idempotencyKey: randomUUID(),
      })),
    });
  }
  return tx.order.findUniqueOrThrow({ where: { id: order.id }, include: orderWithUnits });
}

/** Polling fallback for Shopee and Lazada: feeds the same idempotent intake as the webhooks. */
export async function pollMarketplaceOrders(
  db: Db,
  gateway: MarketplaceGateway,
  channel: 'SHOPEE' | 'LAZADA',
  since: Date,
) {
  let created = 0;
  let existing = 0;
  for (const input of await gateway.fetchOrders(channel, since)) {
    const result = await ingestOrder(db, input);
    if (result.created) created += 1;
    else existing += 1;
  }
  return { created, existing };
}
