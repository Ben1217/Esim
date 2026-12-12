import { readFileSync } from 'node:fs';
import type { Db } from '../../src/db.js';
import { parseCatalogue } from '../../src/domain/catalogue.js';
import { DEFAULT_PRICING } from '../../src/domain/entries.js';
import type { Channel } from '../../src/domain/types.js';
import { buildIssuedEvent } from '../../src/provider/events.js';
import { StubProviderClient } from '../../src/provider/stub.js';
import { syncCatalogue } from '../../src/services/catalogueService.js';
import { InMemoryNotifier, processDeliveries } from '../../src/services/delivery.js';
import { processPendingPurchases } from '../../src/services/fulfilment.js';
import { rebuildListings } from '../../src/services/listingService.js';
import { ensurePricingConfig } from '../../src/services/pricingService.js';
import { handleProviderWebhook } from '../../src/services/providerWebhook.js';

export const PROVIDER_SECRET = 'test-provider-secret';
export const USED_REFUND_PERCENT = 50;
const ONE_HOUR_MS = 60 * 60 * 1000;
const FAR_FUTURE_MS = 24 * ONE_HOUR_MS;

/** Loads the real 570-product catalogue and builds the listings of all three channels. */
export async function seedCatalogue(db: Db): Promise<void> {
  const products = parseCatalogue(JSON.parse(readFileSync('data/provider-products.json', 'utf8')));
  await syncCatalogue(db, products);
  await ensurePricingConfig(db, DEFAULT_PRICING);
  for (const channel of ['WEBSITE', 'SHOPEE', 'LAZADA'] as const) {
    await rebuildListings(db, channel, DEFAULT_PRICING);
  }
}

/** Clears everything an order can create, and puts the pricing rule back to its defaults. */
export async function resetTransactionalData(db: Db): Promise<void> {
  await db.$executeRawUnsafe(
    `TRUNCATE TABLE "RefundLine","Refund","OrderSettlement","Delivery","ProviderPurchase","OrderUnit",
     "OrderItem","Order","InboundEvent","PriceSync","PriceOverride" RESTART IDENTITY CASCADE`,
  );
  await db.pricingConfig.update({
    where: { id: 1 },
    data: { markup: DEFAULT_PRICING.markup, usdMyrRate: DEFAULT_PRICING.usdMyrRate },
  });
}

export interface TestContext {
  db: Db;
  provider: StubProviderClient;
  notifier: InMemoryNotifier;
  /** Fake clock for the purchase worker: each run happens one hour after the previous one. */
  clock: Date;
}

export function newContext(db: Db): TestContext {
  return {
    db,
    provider: new StubProviderClient(),
    notifier: new InMemoryNotifier(),
    clock: new Date(Date.now() + FAR_FUTURE_MS),
  };
}

/** A variation of the channel, e.g. a Thailand data plan. */
export async function pickVariation(
  db: Db,
  channel: Channel,
  destinationKey = 'TH',
  type: 'DAILY_PACK' | 'DATA_PACK' = 'DATA_PACK',
) {
  return db.variation.findFirstOrThrow({
    where: { channel, product: { destinationKey, type } },
    orderBy: { id: 'asc' },
    include: { product: true },
  });
}

/** Runs the purchase worker once; every run is an hour later, so earlier backoffs have passed. */
export function runPurchases(ctx: TestContext) {
  ctx.clock = new Date(ctx.clock.getTime() + ONE_HOUR_MS);
  return processPendingPurchases(ctx.db, ctx.provider, { now: ctx.clock });
}

/** Sends the provider's "eSIM issued" webhook for every unit of the order that has a live purchase. */
export async function issueEsims(ctx: TestContext, orderNo: string): Promise<void> {
  const purchases = await ctx.db.providerPurchase.findMany({
    where: { unit: { order: { orderNo } }, status: { in: ['PENDING', 'SENT'] } },
    include: { unit: true },
    orderBy: { id: 'asc' },
  });
  for (const p of purchases) {
    const event = buildIssuedEvent(
      {
        idempotencyKey: p.idempotencyKey,
        orderNo: p.providerOrderNo ?? `PVX${p.id}`,
        channelOrderNo: p.unit.channelOrderNo,
        iccid: `8997250230000${String(p.id).padStart(6, '0')}`,
        qrCode: `LPA:1$rsp.provider.example$CODE${p.id}`,
      },
      PROVIDER_SECRET,
    );
    await handleProviderWebhook(ctx.db, event, PROVIDER_SECRET);
  }
}

/** Order placed -> purchases sent -> provider webhooks -> deliveries sent. */
export async function fulfil(ctx: TestContext, orderNo: string): Promise<void> {
  await runPurchases(ctx);
  await issueEsims(ctx, orderNo);
  await processDeliveries(ctx.db, ctx.notifier);
}
