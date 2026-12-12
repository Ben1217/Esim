import type { Db } from '../db.js';
import type { EventSource, Prisma } from '../generated/prisma/client.js';

export interface InboundEventInput {
  source: EventSource;
  /** Identifies the event so a redelivery maps to the same key. */
  eventKey: string;
  type: string;
  payload: Prisma.InputJsonValue;
  signatureValid: boolean;
  outcome: string;
}

/** Stores the event once. Returns false when the same event was already recorded. */
export async function recordInboundEvent(db: Db, event: InboundEventInput): Promise<boolean> {
  const result = await db.inboundEvent.createMany({ data: [event], skipDuplicates: true });
  return result.count === 1;
}

export async function markInboundEventProcessed(
  db: Db,
  source: EventSource,
  eventKey: string,
  outcome: string,
): Promise<void> {
  await db.inboundEvent.update({
    where: { source_eventKey: { source, eventKey } },
    data: { outcome, processedAt: new Date() },
  });
}
