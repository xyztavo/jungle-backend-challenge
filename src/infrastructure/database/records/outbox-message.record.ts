import { Entity, PrimaryKey, Property } from "@mikro-orm/core";

@Entity({ tableName: "outbox_messages" })
export class OutboxMessageRecord {
  @PrimaryKey({ type: "uuid" })
  id!: string;

  @Property({ type: "uuid" })
  aggregateId!: string;

  @Property({ type: "text" })
  eventType!: string;

  @Property({ type: "json" })
  payload!: Record<string, unknown>;

  @Property({ type: Date })
  occurredAt!: Date;

  @Property({ type: "integer" })
  attempts!: number;

  @Property({ type: Date, nullable: true })
  nextAttemptAt?: Date | null;

  @Property({ type: Date, nullable: true })
  lockedUntil?: Date | null;

  @Property({ type: Date, nullable: true })
  publishedAt?: Date | null;
}
