import type { Channel } from './types.js';

export interface ChannelLimits {
  /** Variation types (tiers) per listing, e.g. Tier 1 Data and Tier 2 Days. */
  maxTiers: number;
  /** Variations (SKUs) per listing; null means no limit. */
  maxSkus: number | null;
  /** Highest price divided by lowest price inside one listing; null means no limit. */
  maxPriceRatio: number | null;
  /**
   * Keep Unlimited in its own listing. Unlimited is a different proposition from a GB
   * allowance, so on marketplaces it never shares a listing with GB tiers. Our website
   * has no such constraint and shows it as one more value of the data tier.
   */
  isolateUnlimited: boolean;
}

export const CHANNEL_LIMITS: Record<Channel, ChannelLimits> = {
  WEBSITE: { maxTiers: 2, maxSkus: null, maxPriceRatio: null, isolateUnlimited: false },
  SHOPEE: { maxTiers: 2, maxSkus: 50, maxPriceRatio: 7, isolateUnlimited: true },
  LAZADA: { maxTiers: 2, maxSkus: 60, maxPriceRatio: null, isolateUnlimited: true },
};
