export const CHANNELS = ['WEBSITE', 'SHOPEE', 'LAZADA'] as const;
export type Channel = (typeof CHANNELS)[number];

export const PRODUCT_TYPES = ['DAILY_PACK', 'DATA_PACK'] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];
