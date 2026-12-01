import { Entity, PrimaryKey, Property } from "@mikro-orm/core";

@Entity({ tableName: "inbox_messages" })
export class InboxMessageRecord {
  @PrimaryKey({ type: "text" })
  consumerName!: string;

  @PrimaryKey({ type: "text" })
  messageId!: string;

  @Property({ type: "string", length: 64 })
  payloadHash!: string;

  @Property({ type: Date })
  receivedAt!: Date;

  @Property({ type: Date, nullable: true })
  processedAt?: Date | null;
}
