import { Entity, PrimaryKey, Property } from "@mikro-orm/core";
import type { LedgerDirection } from "../../../domain/ledger-entry";

@Entity({ tableName: "wallet_ledger_entries" })
export class LedgerEntryRecord {
  @PrimaryKey({ type: "uuid" })
  id!: string;

  @Property({ type: "uuid" })
  walletId!: string;

  @Property({ type: "uuid" })
  transactionId!: string;

  @Property({ type: "text" })
  direction!: LedgerDirection;

  @Property({ type: "decimal", precision: 30, scale: 2 })
  amount!: string;

  @Property({ type: "string", length: 3 })
  currency!: string;

  @Property({ type: "decimal", precision: 30, scale: 2 })
  balanceBefore!: string;

  @Property({ type: "decimal", precision: 30, scale: 2 })
  balanceAfter!: string;

  @Property({ type: Date })
  createdAt!: Date;
}
