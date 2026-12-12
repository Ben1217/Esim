import { createPrisma, type Db } from '../../src/db.js';

let client: Db | undefined;

export function testDb(): Db {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error('TEST_DATABASE_URL is not set (the global setup should have set it)');
  }
  client ??= createPrisma(url);
  return client;
}

/** Empties every table (except Prisma's own bookkeeping) so each test starts clean. */
export async function resetDatabase(db: Db = testDb()): Promise<void> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

export async function closeTestDb(): Promise<void> {
  await client?.$disconnect();
  client = undefined;
}
