import { loadConfig } from './config.js';
import { createPrisma } from './db.js';
import { buildApp } from './http/app.js';
import { InMemoryMarketplaceGateway } from './marketplace/gateway.js';
import { HttpProviderClient } from './provider/client.js';
import { StubProviderClient } from './provider/stub.js';
import { processDeliveries, type Notifier } from './services/delivery.js';
import { processPendingPurchases } from './services/fulfilment.js';
import { ensurePricingConfig, processPriceSyncs } from './services/pricingService.js';

const WORKER_INTERVAL_MS = 5_000;

const config = loadConfig();
const db = createPrisma(config.DATABASE_URL);
await ensurePricingConfig(db, {
  markup: config.PRICING_MARKUP,
  usdMyrRate: config.PRICING_USD_MYR_RATE,
});

const app = buildApp(db, config);

// Without provider credentials the server runs against the in-memory stub, so nothing is really bought.
const provider = config.PROVIDER_SECRET
  ? new HttpProviderClient({
      baseUrl: config.PROVIDER_BASE_URL,
      accountId: config.PROVIDER_ACCOUNT_ID,
      secret: config.PROVIDER_SECRET,
    })
  : new StubProviderClient();
if (!config.PROVIDER_SECRET)
  app.log.warn('PROVIDER_SECRET is empty: using the in-memory provider stub');

// Delivery stub: records that an eSIM would be sent, never logs the QR code or the buyer's address.
const notifier: Notifier = {
  async sendEsim(message) {
    app.log.info(
      { orderNo: message.orderNo, unitNo: message.unitNo, method: message.method },
      'eSIM delivery (stub)',
    );
  },
};
const gateway = new InMemoryMarketplaceGateway();

let running = false;
const timer = setInterval(async () => {
  if (running) return;
  running = true;
  try {
    await processPendingPurchases(db, provider);
    const deliveries = await processDeliveries(db, notifier);
    for (const failure of deliveries.failures) {
      app.log.warn(failure, 'eSIM delivery failed; it stays pending for the next run');
    }
    await processPriceSyncs(db, gateway);
  } catch (error) {
    app.log.error({ err: error }, 'worker run failed');
  } finally {
    running = false;
  }
}, WORKER_INTERVAL_MS);

const shutdown = async () => {
  clearInterval(timer);
  await app.close();
  await db.$disconnect();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: config.PORT, host: '0.0.0.0' });
