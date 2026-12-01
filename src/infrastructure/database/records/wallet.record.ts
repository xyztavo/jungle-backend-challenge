import { Entity, PrimaryKey, Property } from "@mikro-orm/core";

@Entity({ tableName: "wallets" })
export class WalletRecord {
  @PrimaryKey({ type: "uuid" })
  id!: string;

  @Property({ type: "uuid" })
  playerId!: string;

  @Property({ type: "string", length: 3 })
  currency!: string;

  @Property({ type: "decimal", precision: 30, scale: 2 })
  balance!: string;

  @Property({ type: "integer" })
  version!: number;

  @Property({ type: Date })
  createdAt!: Date;

  @Property({ type: Date })
  updatedAt!: Date;
}
