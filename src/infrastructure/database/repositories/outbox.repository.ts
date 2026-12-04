import { LockMode } from "@mikro-orm/core";
import type { EntityManager } from "@mikro-orm/postgresql";
import type { OutboxRepository } from "../../../application/ports";
import { type OutboxEvent, OutboxMessage } from "../../../domain/outbox-message";
import type { DatabaseService } from "../database.service";
import { OutboxMessageRecord } from "../records/outbox-message.record";

export class PostgresOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  async add(event: OutboxEvent): Promise<void> {
    const message = OutboxMessage.enqueue(event);
    await this.em.insert(OutboxMessageRecord, {
      id: message.id,
      aggregateId: message.aggregateId,
      eventType: message.eventType,
      payload: structuredClone(message.payload),
      occurredAt: message.occurredAt,
      attempts: message.attempts,
    });
  }
}

export class OutboxStore {
  constructor(private readonly database: DatabaseService) {}

  claimDue(limit: number, leaseSeconds: number): Promise<OutboxMessage[]> {
    return this.database.transactional(async (em) => {
      const now = new Date();
      const due = await em.find(
        OutboxMessageRecord,
        {
          publishedAt: null,
          $and: [
            { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
            { $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
          ],
        },
        {
          orderBy: { occurredAt: "asc" },
          limit,
          lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE,
          disableIdentityMap: true,
        },
      );
      if (due.length === 0) return [];

      const lockedUntil = new Date(now.getTime() + leaseSeconds * 1000);
      await em.nativeUpdate(OutboxMessageRecord, { id: { $in: due.map((record) => record.id) } }, { lockedUntil });
      return due.map(toDomain);
    });
  }

  async savePublished(ids: string[], publishedAt: Date): Promise<void> {
    if (ids.length === 0) return;
    await this.database
      .entityManager()
      .nativeUpdate(OutboxMessageRecord, { id: { $in: ids } }, { publishedAt, lockedUntil: null });
  }

  async save(message: OutboxMessage): Promise<void> {
    await this.database.entityManager().nativeUpdate(
      OutboxMessageRecord,
      { id: message.id },
      {
        publishedAt: message.publishedAt ?? null,
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt ?? null,
        lockedUntil: null,
      },
    );
  }

  async lagSeconds(): Promise<number> {
    const oldest = await this.database
      .entityManager()
      .findOne(OutboxMessageRecord, { publishedAt: null }, { orderBy: { occurredAt: "asc" }, fields: ["occurredAt"] });
    return oldest ? Math.max(0, (Date.now() - oldest.occurredAt.getTime()) / 1000) : 0;
  }
}

function toDomain(record: OutboxMessageRecord): OutboxMessage {
  return OutboxMessage.rehydrate({
    id: record.id,
    aggregateId: record.aggregateId,
    eventType: record.eventType,
    payload: record.payload,
    occurredAt: record.occurredAt,
    attempts: record.attempts,
    nextAttemptAt: record.nextAttemptAt ?? undefined,
    publishedAt: record.publishedAt ?? undefined,
  });
}
