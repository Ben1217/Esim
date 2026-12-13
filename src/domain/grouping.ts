import { CHANNEL_LIMITS, type ChannelLimits } from './channelLimits.js';
import type { Channel, ProductType } from './types.js';

export { CHANNEL_LIMITS, type ChannelLimits };

/**
 * Grouping works per destination and product type. Inside one bucket every listing is a
 * rectangle: a contiguous run of allowances x a contiguous run of day counts. A rectangle is
 * valid when every cell of it has a product (a full grid, even if the catalogue has holes) and
 * its SKU count and (on Shopee) its price ratio are within the channel limits.
 * We pick the split with the fewest listings, then the most even listing sizes, and drop nothing:
 * a single-SKU listing always satisfies every limit, so dropping is never needed.
 */

export interface CatalogueEntry {
  productCode: string;
  destinationKey: string;
  destinationName: string;
  type: ProductType;
  /** null means Unlimited. */
  allowanceGb: number | null;
  usagePeriod: number;
  priceSen: number;
}

export interface Tier {
  name: string;
  values: string[];
}

export interface PlannedVariation {
  productCode: string;
  allowanceLabel: string;
  days: number;
  tier1Value: string;
  tier2Value: string;
  priceSen: number;
}

export interface ListingPlan {
  channel: Channel;
  destinationKey: string;
  type: ProductType;
  title: string;
  tiers: [Tier, Tier];
  variations: PlannedVariation[];
}

type Allowance = number | null;

interface Score {
  count: number;
  sumSquares: number;
}

interface GroupPlan {
  score: Score;
  bands: CatalogueEntry[][];
}

const MAX_SPLITTABLE_ALLOWANCES = 16;
const TYPE_ORDER: Record<ProductType, number> = { DAILY_PACK: 0, DATA_PACK: 1 };

export function allowanceLabel(allowanceGb: Allowance): string {
  return allowanceGb === null ? 'Unlimited' : `${allowanceGb}GB`;
}

function compareAllowance(a: Allowance, b: Allowance): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function isBetter(candidate: Score, current: Score): boolean {
  return (
    candidate.count < current.count ||
    (candidate.count === current.count && candidate.sumSquares < current.sumSquares)
  );
}

function withinRatio(prices: number[], maxRatio: number | null): boolean {
  if (maxRatio === null) return true;
  // Integer comparison, so 7.000x passes and 7.001x fails with no rounding.
  return Math.max(...prices) <= maxRatio * Math.min(...prices);
}

/**
 * Every allowance x day combination in the band has a product, so the two-tier selector never
 * offers a choice that does not exist. Cells are unique per (allowance, days), checked on input.
 */
function isFullGrid(cells: CatalogueEntry[]): boolean {
  const allowances = new Set(cells.map((c) => c.allowanceGb)).size;
  const days = new Set(cells.map((c) => c.usagePeriod)).size;
  return cells.length === allowances * days;
}

function bandFits(cells: CatalogueEntry[], limits: ChannelLimits): boolean {
  if (cells.length === 0) return false;
  if (limits.maxSkus !== null && cells.length > limits.maxSkus) return false;
  if (!isFullGrid(cells)) return false;
  return withinRatio(
    cells.map((c) => c.priceSen),
    limits.maxPriceRatio,
  );
}

/** Cuts the day counts of one allowance group into the fewest valid contiguous bands. */
function planAllowanceGroup(cells: CatalogueEntry[], limits: ChannelLimits): GroupPlan | null {
  const byDay = new Map<number, CatalogueEntry[]>();
  for (const cell of cells) {
    byDay.set(cell.usagePeriod, [...(byDay.get(cell.usagePeriod) ?? []), cell]);
  }
  const days = [...byDay.keys()].sort((a, b) => a - b);
  const best: ({ score: Score; from: number } | null)[] = Array.from(
    { length: days.length + 1 },
    () => null,
  );
  best[0] = { score: { count: 0, sumSquares: 0 }, from: 0 };

  for (let end = 1; end <= days.length; end++) {
    for (let start = 0; start < end; start++) {
      const previous = best[start];
      if (!previous) continue;
      const bandCells = days.slice(start, end).flatMap((d) => byDay.get(d) ?? []);
      if (!bandFits(bandCells, limits)) continue;
      const score = {
        count: previous.score.count + 1,
        sumSquares: previous.score.sumSquares + bandCells.length ** 2,
      };
      const current = best[end];
      if (!current || isBetter(score, current.score)) {
        best[end] = { score, from: start };
      }
    }
  }

  const last = best[days.length];
  if (!last) return null;
  const bands: CatalogueEntry[][] = [];
  for (let end = days.length; end > 0;) {
    const step = best[end];
    if (!step) return null;
    bands.unshift(days.slice(step.from, end).flatMap((d) => byDay.get(d) ?? []));
    end = step.from;
  }
  return { score: last.score, bands };
}

function contiguousSplits(values: Allowance[]): Allowance[][][] {
  if (values.length === 0) return [[]];
  if (values.length > MAX_SPLITTABLE_ALLOWANCES) {
    throw new Error(`Too many distinct allowances to group: ${values.length}`);
  }
  const splits: Allowance[][][] = [];
  for (let mask = 0; mask < 1 << (values.length - 1); mask++) {
    const groups: Allowance[][] = [[values[0] as Allowance]];
    for (let i = 1; i < values.length; i++) {
      const value = values[i] as Allowance;
      if ((mask >> (i - 1)) & 1) groups.push([value]);
      else groups[groups.length - 1]?.push(value);
    }
    splits.push(groups);
  }
  return splits;
}

function planBucket(cells: CatalogueEntry[], limits: ChannelLimits): CatalogueEntry[][] {
  const allowances = [...new Set(cells.map((c) => c.allowanceGb))].sort(compareAllowance);
  const isolateUnlimited = limits.isolateUnlimited && allowances.includes(null);
  const splittable = isolateUnlimited ? allowances.filter((a) => a !== null) : allowances;

  const planFor = (group: Allowance[]) =>
    planAllowanceGroup(
      cells.filter((c) => group.includes(c.allowanceGb)),
      limits,
    );

  const isolatedPlan = isolateUnlimited ? planFor([null]) : null;
  if (isolateUnlimited && !isolatedPlan) {
    throw new Error('Cannot place the Unlimited products within the channel limits');
  }

  let bestBands: CatalogueEntry[][] | null = null;
  let bestScore: Score | null = null;
  for (const split of contiguousSplits(splittable)) {
    const plans = split.map(planFor);
    if (plans.some((p) => p === null)) continue;
    const valid = plans as GroupPlan[];
    const all = isolatedPlan ? [...valid, isolatedPlan] : valid;
    const score = all.reduce<Score>(
      (sum, p) => ({
        count: sum.count + p.score.count,
        sumSquares: sum.sumSquares + p.score.sumSquares,
      }),
      { count: 0, sumSquares: 0 },
    );
    if (!bestScore || isBetter(score, bestScore)) {
      bestScore = score;
      bestBands = all.flatMap((p) => p.bands);
    }
  }
  if (!bestBands) {
    throw new Error('No valid grouping exists within the channel limits');
  }
  return bestBands;
}

function daysLabel(minDays: number, maxDays: number): string {
  if (minDays === maxDays) return `${minDays} ${minDays === 1 ? 'Day' : 'Days'}`;
  return `${minDays}–${maxDays} Days`;
}

function buildTitle(destinationName: string, type: ProductType, cells: CatalogueEntry[]): string {
  const days = cells.map((c) => c.usagePeriod);
  const range = daysLabel(Math.min(...days), Math.max(...days));
  const allowances = [...new Set(cells.map((c) => c.allowanceGb))].sort(compareAllowance);
  const labels = allowances.map(allowanceLabel);

  if (type === 'DATA_PACK') {
    const gbs = allowances.filter((a): a is number => a !== null);
    const size = gbs.length > 1 ? `${gbs[0]}–${gbs[gbs.length - 1]}GB` : `${gbs[0]}GB`;
    return `${destinationName} Data Plan ${size}, ${range}`;
  }
  if (labels.length === 1 && labels[0] === 'Unlimited') {
    return `${destinationName} Unlimited Data, ${range}`;
  }
  return `${destinationName} Daily ${labels.join('/')}, ${range}`;
}

function buildListing(
  channel: Channel,
  type: ProductType,
  destinationKey: string,
  destinationName: string,
  cells: CatalogueEntry[],
): ListingPlan {
  const sorted = [...cells].sort(
    (a, b) => compareAllowance(a.allowanceGb, b.allowanceGb) || a.usagePeriod - b.usagePeriod,
  );
  const allowanceValues = [...new Set(sorted.map((c) => allowanceLabel(c.allowanceGb)))];
  const dayValues = [...new Set(sorted.map((c) => c.usagePeriod).sort((a, b) => a - b))].map(
    String,
  );
  const dailyFirst = type === 'DAILY_PACK';
  const tiers: [Tier, Tier] = dailyFirst
    ? [
        { name: 'Data', values: allowanceValues },
        { name: 'Days', values: dayValues },
      ]
    : [
        { name: 'Days', values: dayValues },
        { name: 'Data', values: allowanceValues },
      ];
  const variations = sorted.map((c): PlannedVariation => {
    const allowance = allowanceLabel(c.allowanceGb);
    const days = String(c.usagePeriod);
    return {
      productCode: c.productCode,
      allowanceLabel: allowance,
      days: c.usagePeriod,
      tier1Value: dailyFirst ? allowance : days,
      tier2Value: dailyFirst ? days : allowance,
      priceSen: c.priceSen,
    };
  });
  return {
    channel,
    destinationKey,
    type,
    title: buildTitle(destinationName, type, cells),
    tiers,
    variations,
  };
}

export function groupCatalogue(entries: CatalogueEntry[], channel: Channel): ListingPlan[] {
  const limits = CHANNEL_LIMITS[channel];
  const buckets = new Map<string, CatalogueEntry[]>();
  const seenCells = new Set<string>();
  for (const entry of entries) {
    const cellKey = `${entry.destinationKey}|${entry.type}|${entry.allowanceGb}|${entry.usagePeriod}`;
    if (seenCells.has(cellKey)) {
      throw new Error(`Two products share the same allowance and days: ${cellKey}`);
    }
    seenCells.add(cellKey);
    const key = `${entry.destinationKey}|${entry.type}`;
    buckets.set(key, [...(buckets.get(key) ?? []), entry]);
  }

  const orderedBuckets = [...buckets.values()].sort((a, b) => {
    const first = a[0] as CatalogueEntry;
    const second = b[0] as CatalogueEntry;
    return (
      first.destinationKey.localeCompare(second.destinationKey) ||
      TYPE_ORDER[first.type] - TYPE_ORDER[second.type]
    );
  });

  return orderedBuckets.flatMap((bucket) => {
    const first = bucket[0] as CatalogueEntry;
    return planBucket(bucket, limits).map((cells) =>
      buildListing(channel, first.type, first.destinationKey, first.destinationName, cells),
    );
  });
}

/** Returns every way a single listing breaks its channel's limits (empty when valid). */
export function findListingViolations(listing: ListingPlan, limits: ChannelLimits): string[] {
  const violations: string[] = [];
  const count = listing.variations.length;
  if (count === 0) violations.push('listing has no variations');
  if (listing.tiers.length > limits.maxTiers) {
    violations.push(`${listing.tiers.length} tiers exceeds the limit of ${limits.maxTiers}`);
  }
  if (limits.maxSkus !== null && count > limits.maxSkus) {
    violations.push(`${count} variations exceeds the limit of ${limits.maxSkus}`);
  }
  if (
    count > 0 &&
    !withinRatio(
      listing.variations.map((v) => v.priceSen),
      limits.maxPriceRatio,
    )
  ) {
    violations.push(`price range exceeds ${limits.maxPriceRatio}x`);
  }
  const pairs = listing.variations.map((v) => `${v.tier1Value}|${v.tier2Value}`);
  if (new Set(pairs).size !== pairs.length) {
    violations.push('two variations share the same tier values');
  }
  const [tier1, tier2] = listing.tiers;
  if (count > 0 && count !== tier1.values.length * tier2.values.length) {
    violations.push(
      `${count} variations do not fill the ${tier1.values.length}×${tier2.values.length} tier grid`,
    );
  }
  return violations;
}

/** Checks that every product is placed exactly once and every listing is valid. */
export function findPlanViolations(
  entries: CatalogueEntry[],
  plans: ListingPlan[],
  limits: ChannelLimits,
): string[] {
  const violations: string[] = [];
  const placed = new Map<string, number>();
  for (const listing of plans) {
    for (const issue of findListingViolations(listing, limits)) {
      violations.push(`${listing.title}: ${issue}`);
    }
    for (const variation of listing.variations) {
      placed.set(variation.productCode, (placed.get(variation.productCode) ?? 0) + 1);
    }
  }
  const known = new Set(entries.map((e) => e.productCode));
  for (const entry of entries) {
    const times = placed.get(entry.productCode) ?? 0;
    if (times === 0) violations.push(`missing product ${entry.productCode}`);
    if (times > 1) violations.push(`product ${entry.productCode} placed ${times} times`);
  }
  for (const code of placed.keys()) {
    if (!known.has(code)) violations.push(`unknown product ${code}`);
  }
  return violations;
}
