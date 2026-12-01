import { Entity, ManyToOne, PrimaryKey, Property } from "@mikro-orm/core";
import type { FailureCode } from "../../../domain/failure-code";
import type { WagerTransactionKind, WagerTransactionStatus } from "../../../domain/wager-transaction";
import { WalletRecord } from "./wallet.record";

@Entity({ tableName: "wager_transactions" })
export class WagerTransactionRecord {
  @PrimaryKey({ type: "uuid" })
  id!: string;

  @Property({ type: "text" })
  providerId!: string;

  @Property({ type: "text" })
  externalTransactionId!: string;

  @Property({ type: "text" })
  idempotencyKey!: string;

  @Property({ type: "string", length: 64 })
  payloadHash!: string;

  @ManyToOne(() => WalletRecord)
  wallet!: WalletRecord;

  @Property({ type: "uuid" })
  playerId!: string;

  @Property({ type: "text" })
  roundId!: string;

  @Property({ type: "text" })
  gameId!: string;

  @Property({ type: "text" })
  kind!: WagerTransactionKind;

  @Property({ type: "decimal", precision: 30, scale: 2 })
  amount!: string;

  @Property({ type: "string", length: 3 })
  currency!: string;

  @Property({ type: "text", nullable: true })
  referenceExternalTransactionId?: string | null;

  @Property({ type: "uuid", nullable: true })
  referenceTransactionId?: string | null;

  @Property({ type: "text" })
  status!: WagerTransactionStatus;

  @Property({ type: "text", nullable: true })
  failureCode?: FailureCode | null;

  @Property({ type: "decimal", precision: 30, scale: 2, nullable: true })
  resultBalance?: string | null;

  @Property({ type: "integer" })
  attempts!: number;

  @Property({ type: Date, nullable: true })
  nextAttemptAt?: Date | null;

  @Property({ type: Date })
  createdAt!: Date;

  @Property({ type: Date, nullable: true })
  processedAt?: Date | null;
}
