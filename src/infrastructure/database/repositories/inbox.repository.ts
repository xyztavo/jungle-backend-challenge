import { LockMode } from "@mikro-orm/core";
import type { EntityManager } from "@mikro-orm/postgresql";
import type { InboxRepository } from "../../../application/ports";
import { InboxMessage } from "../../../domain/inbox-message";
import { InboxMessageRecord } from "../records/inbox-message.record";

export class PostgresInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async receive(message: InboxMessage): Promise<InboxMessage> {
    await this.em
      .createQueryBuilder(InboxMessageRecord)
      .insert({
        consumerName: message.consumerName,
        messageId: message.messageId,
        payloadHash: message.payloadHash,
        receivedAt: message.receivedAt,
      })
      .onConflict(["consumerName", "messageId"])
      .ignore()
      .execute();

    const record = await this.em.findOneOrFail(
      InboxMessageRecord,
      { consumerName: message.consumerName, messageId: message.messageId },
      { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
    );
    return toDomain(record);
  }

  async save(message: InboxMessage): Promise<void> {
    await this.em.nativeUpdate(
      InboxMessageRecord,
      { consumerName: message.consumerName, messageId: message.messageId },
      { processedAt: message.processedAt ?? null },
    );
  }
}

function toDomain(record: InboxMessageRecord): InboxMessage {
  return InboxMessage.rehydrate({
    messageId: record.messageId,
    consumerName: record.consumerName,
    payloadHash: record.payloadHash,
    receivedAt: record.receivedAt,
    processedAt: record.processedAt ?? undefined,
  });
}
