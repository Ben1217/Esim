import { createHash } from 'node:crypto';
import { z } from 'zod';
import { usdToCents } from './money.js';
import { PRODUCT_TYPES, type ProductType } from './types.js';

const PROVIDER_SUCCESS_CODE = '0000';
const GB_UNIT = 'GB';

/** A destination is the sorted set of country codes a product covers, e.g. HK + MO. */
const DESTINATION_NAMES: Record<string, string> = {
  CN: 'China',
  TH: 'Thailand',
  SG: 'Singapore',
  VN: 'Vietnam',
  'HK-MO': 'Hong Kong & Macau',
};

/**
 * Fields the API doc lists but the supplied catalogue lacks (mccList, periodType, limitSpeed,
 * cardType, lastModifiedTime) are optional here and stored as null.
 */
const rawProductSchema = z.object({
  productCode: z.string().min(1),
  productName: z.string().min(1),
  productType: z.enum(PRODUCT_TYPES),
  countryCodeList: z.array(z.string().min(1)).min(1),
  netPrice: z.union([z.number(), z.string()]),
  usagePeriod: z.number().int().positive(),
  validityPeriod: z.number().int().positive(),
  dataLimited: z.enum(['Y', 'N']),
  dataTotal: z.number().optional(),
  dataUnit: z.string().optional(),
  highSpeed: z.string().optional(),
  ruleDesc: z.string(),
  activeType: z.string().min(1),
  mccList: z.array(z.string()).optional(),
  periodType: z.number().int().optional(),
  limitSpeed: z.string().optional(),
  cardType: z.string().optional(),
  lastModifiedTime: z.string().optional(),
});

export type RawProduct = z.infer<typeof rawProductSchema>;

const envelopeSchema = z.object({
  code: z.literal(PROVIDER_SUCCESS_CODE),
  data: z.object({ total: z.number().int(), list: z.array(z.unknown()) }),
});

export interface NormalizedProduct {
  productCode: string;
  name: string;
  type: ProductType;
  countryCodes: string[];
  destinationKey: string;
  destinationName: string;
  costUsdCents: number;
  usagePeriod: number;
  validityPeriod: number;
  /** GB per day (day pass) or in total (data plan); null means Unlimited. */
  allowanceGb: number | null;
  activeType: string;
  ruleDesc: string;
  mccList: string[] | null;
  periodType: number | null;
  limitSpeed: string | null;
  cardType: string | null;
  lastModifiedTime: string | null;
  /** Detects catalogue changes: the provider supplies no usable lastModifiedTime. */
  contentHash: string;
}

function deriveAllowanceGb(raw: RawProduct): number | null {
  if (raw.productType === 'DATA_PACK') {
    if (raw.dataLimited === 'Y' && raw.dataTotal !== undefined && raw.dataUnit === GB_UNIT) {
      return raw.dataTotal;
    }
    throw new Error(`Cannot determine data allowance for ${raw.productCode}`);
  }
  const match = raw.highSpeed ? /^(\d+)\s*GB$/i.exec(raw.highSpeed.trim()) : null;
  if (match?.[1]) {
    return Number(match[1]);
  }
  if (/unlimited/i.test(raw.ruleDesc)) {
    return null;
  }
  throw new Error(`Cannot determine daily allowance for ${raw.productCode}`);
}

function contentHashOf(raw: RawProduct): string {
  const canonical = JSON.stringify(raw, Object.keys(raw).sort());
  return createHash('sha256').update(canonical).digest('hex');
}

export function normalizeProduct(raw: RawProduct): NormalizedProduct {
  const destinationKey = [...raw.countryCodeList].sort().join('-');
  const destinationName = DESTINATION_NAMES[destinationKey];
  if (!destinationName) {
    throw new Error(`Unknown destination ${destinationKey} for ${raw.productCode}`);
  }
  return {
    productCode: raw.productCode,
    name: raw.productName,
    type: raw.productType,
    countryCodes: raw.countryCodeList,
    destinationKey,
    destinationName,
    costUsdCents: usdToCents(raw.netPrice),
    usagePeriod: raw.usagePeriod,
    validityPeriod: raw.validityPeriod,
    allowanceGb: deriveAllowanceGb(raw),
    activeType: raw.activeType,
    ruleDesc: raw.ruleDesc,
    mccList: raw.mccList ?? null,
    periodType: raw.periodType ?? null,
    limitSpeed: raw.limitSpeed ?? null,
    cardType: raw.cardType ?? null,
    lastModifiedTime: raw.lastModifiedTime ?? null,
    contentHash: contentHashOf(raw),
  };
}

/** Parses a provider `products/list` response (or the pack's saved copy of it). */
export function parseCatalogue(response: unknown): NormalizedProduct[] {
  const envelope = envelopeSchema.parse(response);
  if (envelope.data.total !== envelope.data.list.length) {
    throw new Error(
      `Catalogue declares ${envelope.data.total} products but contains ${envelope.data.list.length}`,
    );
  }
  const products = envelope.data.list.map((item) => normalizeProduct(rawProductSchema.parse(item)));
  const codes = new Set(products.map((p) => p.productCode));
  if (codes.size !== products.length) {
    throw new Error('Catalogue contains duplicate productCode values');
  }
  return products;
}
