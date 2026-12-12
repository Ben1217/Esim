import { readFileSync } from 'node:fs';
import { parseCatalogue } from '../src/domain/catalogue.js';
import { toCatalogueEntries } from '../src/domain/entries.js';
import { CHANNEL_LIMITS, findPlanViolations, groupCatalogue } from '../src/domain/grouping.js';
import { formatMinor } from '../src/domain/money.js';
import { CHANNELS, type Channel } from '../src/domain/types.js';

/**
 * Prints the generated listings for each channel as Markdown tables (used for the README).
 * Usage: npm run listings:print [-- --channel=SHOPEE] [-- --summary]
 */
const args = process.argv.slice(2);
const channelArg = args.find((a) => a.startsWith('--channel='))?.split('=')[1];
const summaryOnly = args.includes('--summary');
const channels: readonly Channel[] = channelArg ? [channelArg as Channel] : CHANNELS;

const catalogue = parseCatalogue(
  JSON.parse(readFileSync(new URL('../data/provider-products.json', import.meta.url), 'utf8')),
);
const entries = toCatalogueEntries(catalogue);

for (const channel of channels) {
  if (!CHANNELS.includes(channel)) {
    throw new Error(`Unknown channel ${channel}`);
  }
  const limits = CHANNEL_LIMITS[channel];
  const plans = groupCatalogue(entries, channel);
  const violations = findPlanViolations(entries, plans, limits);
  const placed = plans.reduce((sum, p) => sum + p.variations.length, 0);

  console.log(`\n## ${channel}: ${plans.length} listings, ${placed}/${entries.length} products`);
  console.log(`Violations: ${violations.length === 0 ? 'none' : violations.join('; ')}`);
  if (summaryOnly) continue;

  console.log('\n| Listing | Tier 1 | Tier 2 | Variations | Price range (MYR) |');
  console.log('|---|---|---|---|---|');
  for (const listing of plans) {
    const prices = listing.variations.map((v) => v.priceSen);
    const low = Math.min(...prices);
    const high = Math.max(...prices);
    const [tier1, tier2] = listing.tiers;
    console.log(
      `| ${listing.title} | ${tier1.name}: ${tier1.values.join(', ')} | ${tier2.name}: ${tier2.values.join(', ')} | ${listing.variations.length} | ${formatMinor(low)} – ${formatMinor(high)} (${(high / low).toFixed(1)}×) |`,
    );
  }
}
