import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { parsePostgresUrl, startEmbeddedPostgres } from '../scripts/lib/embedded-db.js';

const CONNECT_TIMEOUT_MS = 2000;
const TEST_DB_DIR = '.pgdata-test';

async function isReachable(url: string): Promise<boolean> {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

function applyMigrations(url: string): void {
  const prismaCli = join('node_modules', 'prisma', 'build', 'index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
}

/**
 * Tests run against TEST_DATABASE_URL (docker compose, `npm run db:up`, or any Postgres).
 * If nothing is listening there, a throwaway embedded PostgreSQL is started for the run.
 */
export default async function setup() {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const url = process.env.TEST_DATABASE_URL ?? 'postgresql://esim:esim@localhost:5433/esim_test';
  process.env.TEST_DATABASE_URL = url;

  let stop: (() => Promise<void>) | undefined;
  if (!(await isReachable(url))) {
    const target = parsePostgresUrl(url);
    const server = await startEmbeddedPostgres({
      dir: TEST_DB_DIR,
      port: target.port,
      user: target.user,
      password: target.password,
      databases: [target.database],
    });
    stop = () => server.stop();
  }
  applyMigrations(url);
  return async () => {
    await stop?.();
  };
}
