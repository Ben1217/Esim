import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from './generated/prisma/client.js';

export type Db = PrismaClient;
/** Services accept either the client or the transaction handle they were given. */
export type DbOrTx = PrismaClient | Prisma.TransactionClient;

export function createPrisma(connectionString: string): Db {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}
