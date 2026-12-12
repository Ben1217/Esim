import { CHANNEL_LIMITS } from './channelLimits.js';
import type { Channel } from './types.js';

export class PriceOverrideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PriceOverrideError';
  }
}

export interface SiblingPrice {
  productCode: string;
  priceSen: number;
}

/** An admin override wins over the computed default price. */
export function effectivePriceSen(defaultPriceSen: number, overrideSen: number | null): number {
  return overrideSen ?? defaultPriceSen;
}

/**
 * Checks a proposed price against the platform limits of the listing it sits in. Shopee rejects
 * a listing whose highest price is more than 7x its lowest, so we refuse the override here
 * instead of letting the platform reject the later price push.
 */
export function assertOverrideAllowed(input: {
  channel: Channel;
  siblings: SiblingPrice[];
  productCode: string;
  newPriceSen: number;
}): void {
  const { channel, siblings, productCode, newPriceSen } = input;
  if (!Number.isInteger(newPriceSen) || newPriceSen <= 0) {
    throw new PriceOverrideError('Price must be a positive whole number of sen');
  }
  if (!siblings.some((s) => s.productCode === productCode)) {
    throw new PriceOverrideError(`${productCode} is not in this listing`);
  }
  const maxRatio = CHANNEL_LIMITS[channel].maxPriceRatio;
  if (maxRatio === null) {
    return;
  }
  const prices = siblings.map((s) => (s.productCode === productCode ? newPriceSen : s.priceSen));
  const lowest = Math.min(...prices);
  const highest = Math.max(...prices);
  if (highest > maxRatio * lowest) {
    throw new PriceOverrideError(
      `This price would make the listing's highest price ${highest} more than ${maxRatio}x its lowest ${lowest} (${channel} limit)`,
    );
  }
}
