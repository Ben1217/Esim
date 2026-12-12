import { existsSync } from 'node:fs';
import { parsePostgresUrl, startEmbeddedPostgres } from './lib/embedded-db.js';

/**
 * Starts a local PostgreSQL without Docker (an alternative to `docker compose up`).
 * Creates the development and test databases named in .env, then keeps running until Ctrl+C.
 */
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}
const databaseUrl = process.env.DATABASE_URL;
const testUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || !testUrl) {
  throw new Error('Set DATABASE_URL and TEST_DATABASE_URL (copy .env.example to .env)');
}

const dev = parsePostgresUrl(databaseUrl);
const test = parsePostgresUrl(testUrl);
const server = await startEmbeddedPostgres({
  dir: '.pgdata',
  port: dev.port,
  user: dev.user,
  password: dev.password,
  databases: [dev.database, test.database],
});
console.log(
  `PostgreSQL ready on port ${dev.port} (databases: ${dev.database}, ${test.database}). Ctrl+C to stop.`,
);

const shutdown = async () => {
  await server.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
