import type { Db, DbOrTx } from '../db.js';
import { CHANNEL_LIMITS } from '../domain/channelLimits.js';
import { computeDefaultPriceSen, type PricingConfig } from '../domain/money.js';
import { PriceOverrideError, assertOverrideAllowed } from '../domain/pricing.js';
import type { Channel } from '../domain/types.js';
import type { MarketplaceGateway } from '../marketplace/gateway.js';
import { NotFoundError, ValidationError } from './errors.js';

const SYNC_BATCH_SIZE = 100;

export async function ensurePricingConfig(db: DbOrTx, defaults: PricingConfig): Promise<void> {
  await db.pricingConfig.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1, markup: defaults.markup, usdMyrRate: defaults.usdMyrRate },
  });
}

export async function getPricingConfig(db: DbOrTx): Promise<PricingConfig> {
  const row = await db.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
  return { markup: row.markup.toFixed(), usdMyrRate: row.usdMyrRate.toFixed() };
}

export interface EffectivePrice {
  priceSen: number;
  overridden: boolean;
}

/** Effective price per variation of a channel: the admin override if any, else cost x markup x rate. */
export async function getEffectivePrices(
  db: DbOrTx,
  channel: Channel,
  config: PricingConfig,
  listingId?: number,
): Promise<Map<number, EffectivePrice>> {
  const variations = await db.variation.findMany({
    where: { channel, ...(listingId === undefined ? {} : { listingId }) },
    select: { id: true, productId: true, product: { select: { costUsdCents: true } } },
  });
  const overrides = await db.priceOverride.findMany({
    where: { channel, productId: { in: variations.map((v) => v.productId) } },
  });
  const overrideByProduct = new Map(overrides.map((o) => [o.productId, o.priceSen]));
  return new Map(
    variations.map((v) => {
      const override = overrideByProduct.get(v.productId);
      return [
        v.id,
        {
          priceSen: override ?? computeDefaultPriceSen(v.product.costUsdCents, config),
          overridden: override !== undefined,
        },
      ];
    }),
  );
}

async function listingSiblings(
  db: DbOrTx,
  channel: Channel,
  listingId: number,
  config: PricingConfig,
) {
  const prices = await getEffectivePrices(db, channel, config, listingId);
  const variations = await db.variation.findMany({
    where: { listingId },
    select: { id: true, sku: true, product: { select: { productCode: true } } },
  });
  return variations.map((v) => ({
    variationId: v.id,
    sku: v.sku,
    productCode: v.product.productCode,
    priceSen: prices.get(v.id)?.priceSen ?? 0,
  }));
}

function asValidationError(error: unknown): never {
  if (error instanceof PriceOverrideError) throw new ValidationError(error.message);
  throw error;
}

async function findVariation(db: DbOrTx, channel: Channel, sku: string) {
  const variation = await db.variation.findUnique({
    where: { sku },
    include: { product: { select: { id: true, productCode: true } } },
  });
  if (!variation || variation.channel !== channel) {
    throw new NotFoundError(`No ${channel} variation with sku ${sku}`);
  }
  return variation;
}

/** Locks the listing so two concurrent overrides cannot jointly break its price-ratio limit. */
async function lockListing(db: DbOrTx, listingId: number) {
  await db.$queryRaw`SELECT id FROM "Listing" WHERE id = ${listingId} FOR UPDATE`;
}

export async function setPriceOverride(
  db: Db,
  input: { channel: Channel; sku: string; priceSen: number; actor: string },
) {
  return db.$transaction(async (tx) => {
    const variation = await findVariation(tx, input.channel, input.sku);
    await lockListing(tx, variation.listingId);
    const config = await getPricingConfig(tx);
    const siblings = await listingSiblings(tx, input.channel, variation.listingId, config);
    try {
      assertOverrideAllowed({
        channel: input.channel,
        siblings,
        productCode: variation.product.productCode,
        newPriceSen: input.priceSen,
      });
    } catch (error) {
      asValidationError(error);
    }
    const previousPriceSen = siblings.find((s) => s.variationId === variation.id)?.priceSen ?? 0;
    await tx.priceOverride.upsert({
      where: { channel_productId: { channel: input.channel, productId: variation.productId } },
      update: { priceSen: input.priceSen, setBy: input.actor },
      create: {
        channel: input.channel,
        productId: variation.productId,
        priceSen: input.priceSen,
        setBy: input.actor,
      },
    });
    if (input.channel !== 'WEBSITE' && previousPriceSen !== input.priceSen) {
      await tx.priceSync.create({
        data: {
          variationId: variation.id,
          channel: input.channel,
          priceSen: input.priceSen,
          reason: 'OVERRIDE',
        },
      });
    }
    return { sku: input.sku, previousPriceSen, priceSen: input.priceSen };
  });
}

export async function clearPriceOverride(db: Db, input: { channel: Channel; sku: string }) {
  return db.$transaction(async (tx) => {
    const variation = await findVariation(tx, input.channel, input.sku);
    await lockListing(tx, variation.listingId);
    const config = await getPricingConfig(tx);
    const siblings = await listingSiblings(tx, input.channel, variation.listingId, config);
    const current = siblings.find((s) => s.variationId === variation.id);
    const defaultSen = computeDefaultPriceSen(
      (await tx.providerProduct.findUniqueOrThrow({ where: { id: variation.productId } }))
        .costUsdCents,
      config,
    );
    try {
      assertOverrideAllowed({
        channel: input.channel,
        siblings,
        productCode: variation.product.productCode,
        newPriceSen: defaultSen,
      });
    } catch (error) {
      asValidationError(error);
    }
    await tx.priceOverride.deleteMany({
      where: { channel: input.channel, productId: variation.productId },
    });
    if (input.channel !== 'WEBSITE' && current?.priceSen !== defaultSen) {
      await tx.priceSync.create({
        data: {
          variationId: variation.id,
          channel: input.channel,
          priceSen: defaultSen,
          reason: 'OVERRIDE_CLEARED',
        },
      });
    }
    return { sku: input.sku, priceSen: defaultSen };
  });
}

/**
 * Changes the markup and/or exchange rate. Variations without an override get a new default
 * price, and each marketplace change is queued for a push. Existing orders keep the rate they
 * were placed with. Returns listings whose price range now breaks a limit (a rounding edge case).
 */
export async function updatePricingConfig(
  db: Db,
  change: { markup?: string; usdMyrRate?: string },
) {
  return db.$transaction(async (tx) => {
    const before = await getPricingConfig(tx);
    const after = { ...before, ...change };
    computeDefaultPriceSen(100, after); // validates both values
    const variations = await tx.variation.findMany({
      include: {
        product: { select: { costUsdCents: true } },
        listing: { select: { title: true } },
      },
    });
    const overrides = await tx.priceOverride.findMany();
    const overridden = new Set(overrides.map((o) => `${o.channel}:${o.productId}`));

    let queued = 0;
    const byListing = new Map<number, { title: string; channel: Channel; prices: number[] }>();
    for (const v of variations) {
      const hasOverride = overridden.has(`${v.channel}:${v.productId}`);
      const newDefault = computeDefaultPriceSen(v.product.costUsdCents, after);
      const oldDefault = computeDefaultPriceSen(v.product.costUsdCents, before);
      if (!hasOverride && v.channel !== 'WEBSITE' && newDefault !== oldDefault) {
        await tx.priceSync.create({
          data: {
            variationId: v.id,
            channel: v.channel,
            priceSen: newDefault,
            reason: 'PRICING_CONFIG',
          },
        });
        queued += 1;
      }
      const override = overrides.find(
        (o) => o.channel === v.channel && o.productId === v.productId,
      );
      const entry = byListing.get(v.listingId) ?? {
        title: v.listing.title,
        channel: v.channel,
        prices: [],
      };
      entry.prices.push(override?.priceSen ?? newDefault);
      byListing.set(v.listingId, entry);
    }
    await tx.pricingConfig.update({
      where: { id: 1 },
      data: { markup: after.markup, usdMyrRate: after.usdMyrRate },
    });
    const warnings = [...byListing.values()]
      .filter((l) => {
        const ratio = CHANNEL_LIMITS[l.channel].maxPriceRatio;
        return ratio !== null && Math.max(...l.prices) > ratio * Math.min(...l.prices);
      })
      .map((l) => `${l.channel} listing "${l.title}" now exceeds its price-range limit`);
    return { config: after, queuedPriceSyncs: queued, warnings };
  });
}

/** Pushes pending price changes to Shopee and Lazada. A failed push stays pending for a retry. */
export async function processPriceSyncs(db: Db, gateway: MarketplaceGateway) {
  const pending = await db.priceSync.findMany({
    where: { status: 'PENDING' },
    orderBy: { id: 'asc' },
    take: SYNC_BATCH_SIZE,
    include: { variation: { select: { sku: true, externalId: true } } },
  });
  let sent = 0;
  let failed = 0;
  for (const sync of pending) {
    if (sync.channel === 'WEBSITE') continue;
    try {
      await gateway.pushPrice({
        channel: sync.channel,
        sku: sync.variation.sku,
        externalId: sync.variation.externalId,
        priceSen: sync.priceSen,
      });
      await db.priceSync.update({
        where: { id: sync.id },
        data: { status: 'SENT', sentAt: new Date(), attempts: { increment: 1 }, lastError: null },
      });
      sent += 1;
    } catch (error) {
      await db.priceSync.update({
        where: { id: sync.id },
        data: {
          attempts: { increment: 1 },
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
      failed += 1;
    }
  }
  return { sent, failed };
}
