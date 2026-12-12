import type { Db, DbOrTx } from '../db.js';
import {
  CHANNEL_LIMITS,
  findPlanViolations,
  groupCatalogue,
  type CatalogueEntry,
} from '../domain/grouping.js';
import { computeDefaultPriceSen, formatMinor, type PricingConfig } from '../domain/money.js';
import type { Channel } from '../domain/types.js';
import { ConflictError } from './errors.js';
import { getEffectivePrices, getPricingConfig } from './pricingService.js';

const SKU_PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };
const FOREIGN_KEY_VIOLATION = 'P2003';

export function skuFor(channel: Channel, productCode: string): string {
  return `${SKU_PREFIX[channel]}-${productCode}`;
}

/**
 * Groups the active products into this channel's listings and stores them. Refuses when orders
 * already reference the channel's variations: a regroup would orphan them. A diff-based regroup
 * that keeps platform ids is listed under "what I would do next".
 */
export async function rebuildListings(db: Db, channel: Channel, pricing: PricingConfig) {
  const products = await db.providerProduct.findMany({ where: { status: 'ACTIVE' } });
  const entries: CatalogueEntry[] = products.map((p) => ({
    productCode: p.productCode,
    destinationKey: p.destinationKey,
    destinationName: p.destinationName,
    type: p.type,
    allowanceGb: p.allowanceGb,
    usagePeriod: p.usagePeriod,
    priceSen: computeDefaultPriceSen(p.costUsdCents, pricing),
  }));
  const plans = groupCatalogue(entries, channel);
  const violations = findPlanViolations(entries, plans, CHANNEL_LIMITS[channel]);
  if (violations.length > 0) {
    throw new Error(
      `Generated ${channel} listings break the channel limits: ${violations.join('; ')}`,
    );
  }
  const idByCode = new Map(products.map((p) => [p.productCode, p.id]));

  try {
    await db.$transaction(async (tx) => {
      await tx.listing.deleteMany({ where: { channel } });
      for (const plan of plans) {
        await tx.listing.create({
          data: {
            channel,
            destinationKey: plan.destinationKey,
            type: plan.type,
            title: plan.title,
            tier1Name: plan.tiers[0].name,
            tier2Name: plan.tiers[1].name,
            variations: {
              create: plan.variations.map((v) => ({
                channel,
                productId: idByCode.get(v.productCode) as number,
                tier1Value: v.tier1Value,
                tier2Value: v.tier2Value,
                sku: skuFor(channel, v.productCode),
              })),
            },
          },
        });
      }
    });
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === FOREIGN_KEY_VIOLATION
    ) {
      throw new ConflictError(
        `Orders already use ${channel} variations; listings cannot be rebuilt`,
      );
    }
    throw error;
  }
  return { listings: plans.length, variations: plans.reduce((n, p) => n + p.variations.length, 0) };
}

/** Listings of a channel with the price each variation sells for right now. */
export async function listListings(db: DbOrTx, channel: Channel) {
  const config = await getPricingConfig(db);
  const prices = await getEffectivePrices(db, channel, config);
  const listings = await db.listing.findMany({
    where: { channel },
    orderBy: { id: 'asc' },
    include: {
      variations: {
        orderBy: { id: 'asc' },
        include: { product: { select: { productCode: true } } },
      },
    },
  });
  return listings.map((l) => ({
    id: l.id,
    title: l.title,
    tiers: [l.tier1Name, l.tier2Name],
    variations: l.variations.map((v) => {
      const price = prices.get(v.id);
      return {
        sku: v.sku,
        productCode: v.product.productCode,
        tier1Value: v.tier1Value,
        tier2Value: v.tier2Value,
        priceSen: price?.priceSen ?? 0,
        priceMyr: formatMinor(price?.priceSen ?? 0),
        priceSource: price?.overridden ? 'OVERRIDE' : 'DEFAULT',
      };
    }),
  }));
}
