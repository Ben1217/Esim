import { existsSync } from 'node:fs';
import { z } from 'zod';

const DEFAULT_PORT = 3000;
const DEFAULT_MARKUP = '1.5';
const DEFAULT_USD_MYR_RATE = '4.00';
/** Share of the paid price refunded to the buyer on our website once an eSIM is activated. */
const DEFAULT_USED_REFUND_PERCENT = 50;
const MIN_ADMIN_KEY_LENGTH = 8;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().positive().default(DEFAULT_PORT),
  PRICING_MARKUP: z.string().default(DEFAULT_MARKUP),
  PRICING_USD_MYR_RATE: z.string().default(DEFAULT_USD_MYR_RATE),
  PROVIDER_WEBHOOK_SECRET: z.string().min(1),
  PROVIDER_BASE_URL: z.string().default('https://provider.example.com/openapi'),
  PROVIDER_ACCOUNT_ID: z.string().default('CHANNEL_001'),
  PROVIDER_SECRET: z.string().default(''),
  MARKETPLACE_WEBHOOK_SECRET: z.string().min(1),
  ADMIN_API_KEY: z.string().min(MIN_ADMIN_KEY_LENGTH),
  REFUND_USED_PERCENT: z.coerce.number().int().min(0).max(100).default(DEFAULT_USED_REFUND_PERCENT),
});

export type AppConfig = z.infer<typeof envSchema>;

/** Loads .env when present, then validates the environment (fails fast on missing values). */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  if (source === process.env && existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  return envSchema.parse(source);
}
