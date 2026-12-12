import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { createPrisma } from '../src/db.js';
import { parseCatalogue } from '../src/domain/catalogue.js';
import { CHANNELS } from '../src/domain/types.js';
import { syncCatalogue } from '../src/services/catalogueService.js';
import { rebuildListings } from '../src/services/listingService.js';
import { ensurePricingConfig, getPricingConfig } from '../src/services/pricingService.js';

/**
 * Loads the provider catalogue and builds the listings of every channel. Safe to run twice:
 * the catalogue is upserted by product code, and listings are rebuilt only while no order
 * uses them. Usage: npm run db:seed
 */
const config = loadConfig();
const db = createPrisma(config.DATABASE_URL);

try {
  const products = parseCatalogue(
    JSON.parse(readFileSync(new URL('../data/provider-products.json', import.meta.url), 'utf8')),
  );
  const sync = await syncCatalogue(db, products);
  console.log('Catalogue synced:', sync);

  await ensurePricingConfig(db, {
    markup: config.PRICING_MARKUP,
    usdMyrRate: config.PRICING_USD_MYR_RATE,
  });
  const pricing = await getPricingConfig(db);
  for (const channel of CHANNELS) {
    console.log(channel, await rebuildListings(db, channel, pricing));
  }
} finally {
  await db.$disconnect();
}
