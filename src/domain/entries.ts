import type { NormalizedProduct } from './catalogue.js';
import type { CatalogueEntry } from './grouping.js';
import { computeDefaultPriceSen, type PricingConfig } from './money.js';

/** Default pricing from the brief: cost x 1.5 at 1 USD = 4.00 MYR. */
export const DEFAULT_PRICING: PricingConfig = { markup: '1.5', usdMyrRate: '4.00' };

/** Maps catalogue products to the grouping input, priced with the default rule. */
export function toCatalogueEntries(
  products: NormalizedProduct[],
  pricing: PricingConfig = DEFAULT_PRICING,
): CatalogueEntry[] {
  return products.map((p) => ({
    productCode: p.productCode,
    destinationKey: p.destinationKey,
    destinationName: p.destinationName,
    type: p.type,
    allowanceGb: p.allowanceGb,
    usagePeriod: p.usagePeriod,
    priceSen: computeDefaultPriceSen(p.costUsdCents, pricing),
  }));
}
