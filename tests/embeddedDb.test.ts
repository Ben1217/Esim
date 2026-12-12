import { createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isPortOpen, startEmbeddedPostgres } from '../scripts/lib/embedded-db.js';

let blocker: Server | undefined;
let scratchDir: string | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (blocker ? blocker.close(() => resolve()) : resolve()));
  blocker = undefined;
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  scratchDir = undefined;
});

/** Occupies a free local port, standing in for a PostgreSQL that is already running. */
async function occupyPort(): Promise<number> {
  blocker = createServer();
  await new Promise<void>((resolve) => blocker?.listen(0, '127.0.0.1', resolve));
  const address = blocker.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

describe('embedded PostgreSQL helper', () => {
  it('sees whether a local port is taken', async () => {
    const port = await occupyPort();
    expect(await isPortOpen(port)).toBe(true);
    await new Promise<void>((resolve) => blocker?.close(() => resolve()));
    blocker = undefined;
    expect(await isPortOpen(port)).toBe(false);
  });

  it('refuses to start on a taken port with a message that names the port', async () => {
    const port = await occupyPort();
    scratchDir = mkdtempSync(join(tmpdir(), 'esim-embedded-'));
    await expect(
      startEmbeddedPostgres({
        dir: join(scratchDir, 'data'),
        port,
        user: 'esim',
        password: 'esim',
        databases: ['esim'],
      }),
    ).rejects.toThrow(`Port ${port} is already in use`);
  });
});
