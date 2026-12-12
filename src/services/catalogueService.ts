import type { NormalizedProduct } from '../domain/catalogue.js';
import type { Db } from '../db.js';

export interface SyncResult {
  created: number;
  updated: number;
  unchanged: number;
  delisted: number;
}

function toRow(product: NormalizedProduct, now: Date) {
  return {
    name: product.name,
    type: product.type,
    destinationKey: product.destinationKey,
    destinationName: product.destinationName,
    countryCodes: product.countryCodes,
    costUsdCents: product.costUsdCents,
    usagePeriod: product.usagePeriod,
    validityPeriod: product.validityPeriod,
    allowanceGb: product.allowanceGb,
    activeType: product.activeType,
    ruleDesc: product.ruleDesc,
    mccList: product.mccList ?? [],
    periodType: product.periodType,
    limitSpeed: product.limitSpeed,
    cardType: product.cardType,
    lastModifiedTime: product.lastModifiedTime,
    contentHash: product.contentHash,
    status: 'ACTIVE' as const,
    lastSyncedAt: now,
  };
}

/**
 * Upserts the provider catalogue. The provider has no change feed, so each run compares a
 * content hash per product; products that disappear are delisted (never deleted, because past
 * orders reference them).
 */
export async function syncCatalogue(
  db: Db,
  products: NormalizedProduct[],
  now = new Date(),
): Promise<SyncResult> {
  const existing = await db.providerProduct.findMany({
    select: { productCode: true, contentHash: true, status: true },
  });
  const known = new Map(existing.map((p) => [p.productCode, p]));
  const incoming = new Set(products.map((p) => p.productCode));

  const toCreate = products.filter((p) => !known.has(p.productCode));
  const toUpdate = products.filter((p) => {
    const row = known.get(p.productCode);
    return row !== undefined && (row.contentHash !== p.contentHash || row.status !== 'ACTIVE');
  });
  const toDelist = existing.filter((p) => !incoming.has(p.productCode) && p.status === 'ACTIVE');

  await db.$transaction(async (tx) => {
    await tx.providerProduct.createMany({
      data: toCreate.map((p) => ({ productCode: p.productCode, ...toRow(p, now) })),
    });
    for (const product of toUpdate) {
      await tx.providerProduct.update({
        where: { productCode: product.productCode },
        data: toRow(product, now),
      });
    }
    await tx.providerProduct.updateMany({
      where: { productCode: { in: toDelist.map((p) => p.productCode) } },
      data: { status: 'DELISTED', lastSyncedAt: now },
    });
  });

  return {
    created: toCreate.length,
    updated: toUpdate.length,
    unchanged: products.length - toCreate.length - toUpdate.length,
    delisted: toDelist.length,
  };
}
