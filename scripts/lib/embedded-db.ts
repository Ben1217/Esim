import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

export interface EmbeddedDbOptions {
  dir: string;
  port: number;
  user: string;
  password: string;
  databases: string[];
}

const PORT_PROBE_TIMEOUT_MS = 1_000;

/** True when something already accepts TCP connections on the local port. */
export function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1', timeout: PORT_PROBE_TIMEOUT_MS });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Starts a real PostgreSQL from npm binaries: the no-Docker route for local work and tests. */
export async function startEmbeddedPostgres(options: EmbeddedDbOptions) {
  // embedded-postgres rejects with a bare `undefined` when the port is taken, which Node reports
  // as an empty crash. Say what is wrong instead.
  if (await isPortOpen(options.port)) {
    throw new Error(
      `Port ${options.port} is already in use. A PostgreSQL (or another "npm run db:up") is probably already running there; use it, or stop it first.`,
    );
  }
  const server = new EmbeddedPostgres({
    databaseDir: options.dir,
    port: options.port,
    user: options.user,
    password: options.password,
    persistent: true,
    onLog: () => undefined,
    onError: (error) => process.stderr.write(`[embedded-postgres] ${String(error)}\n`),
  });
  if (!existsSync(join(options.dir, 'PG_VERSION'))) {
    await server.initialise();
  }
  try {
    await server.start();
  } catch (error) {
    throw new Error(`PostgreSQL did not start in ${options.dir}`, { cause: error });
  }

  const admin = server.getPgClient();
  await admin.connect();
  try {
    for (const name of options.databases) {
      const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      if (found.rowCount === 0) {
        await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
      }
    }
  } finally {
    await admin.end();
  }
  return server;
}

export function parsePostgresUrl(url: string) {
  const parsed = new URL(url);
  return {
    port: Number(parsed.port || 5432),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: parsed.pathname.slice(1),
  };
}
