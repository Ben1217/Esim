import { readFileSync } from 'node:fs';
import { parseCatalogue } from '../src/domain/catalogue.js';
import { formatMinor } from '../src/domain/money.js';

/**
 * Profiles the provider catalogue: counts per destination and type, the allowances and day
 * options offered, the cost spread, and the documented fields the data does not carry.
 * Usage: npm run catalogue:profile
 */
const DOCUMENTED_BUT_ABSENT = [
  'mccList',
  'periodType',
  'limitSpeed',
  'cardType',
  'lastModifiedTime',
];

const raw: unknown = JSON.parse(
  readFileSync(new URL('../data/provider-products.json', import.meta.url), 'utf8'),
);
const products = parseCatalogue(raw);
const rawRows = (raw as { data: { list: object[] } }).data.list;

const groups = new Map<string, typeof products>();
for (const product of products) {
  const key = `${product.destinationKey} ${product.type}`;
  groups.set(key, [...(groups.get(key) ?? []), product]);
}

console.log(`Products: ${products.length}\n`);
console.log('| Destination / type | Products | Allowances | Day options | Cost range (USD) |');
console.log('|---|---|---|---|---|');
for (const [key, rows] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const allowances = [
    ...new Set(rows.map((r) => (r.allowanceGb === null ? 'Unlimited' : `${r.allowanceGb}GB`))),
  ];
  const days = rows.map((r) => r.usagePeriod);
  const costs = rows.map((r) => r.costUsdCents);
  console.log(
    `| ${key} | ${rows.length} | ${allowances.join(', ')} | ${Math.min(...days)}–${Math.max(...days)} | ${formatMinor(Math.min(...costs))} – ${formatMinor(Math.max(...costs))} |`,
  );
}

const present = new Set(rawRows.flatMap((row) => Object.keys(row)));
const absent = DOCUMENTED_BUT_ABSENT.filter((field) => !present.has(field));
console.log(`\nDocumented in the API doc but absent from the data: ${absent.join(', ') || 'none'}`);
