import { Injectable, type OnApplicationShutdown, type OnModuleInit } from "@nestjs/common";
import { MikroORM } from "@mikro-orm/core";
import { type EntityManager, PostgreSqlDriver } from "@mikro-orm/postgresql";
import { InboxMessageRecord } from "./records/inbox-message.record";
import { LedgerEntryRecord } from "./records/ledger-entry.record";
import { OutboxMessageRecord } from "./records/outbox-message.record";
import { WagerTransactionRecord } from "./records/wager-transaction.record";
import { WalletRecord } from "./records/wallet.record";

export const DEFAULT_DATABASE_URL = "postgresql://jungle:jungle@localhost:5432/jungle";

@Injectable()
export class DatabaseService implements OnModuleInit, OnApplicationShutdown {
  private orm?: MikroORM<PostgreSqlDriver>;

  async connect(url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL): Promise<void> {
    this.orm = await MikroORM.init<PostgreSqlDriver>({
      driver: PostgreSqlDriver,
      clientUrl: url,
      entities: [WalletRecord, WagerTransactionRecord, LedgerEntryRecord, InboxMessageRecord, OutboxMessageRecord],
      pool: { min: 0, max: Number(process.env.DATABASE_POOL_SIZE ?? 10) },
    });
  }

  async close(): Promise<void> {
    await this.orm?.close(true);
    this.orm = undefined;
  }

  onModuleInit(): Promise<void> {
    return this.connect();
  }

  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  entityManager(): EntityManager {
    return this.connectedOrm().em.fork();
  }

  transactional<T>(work: (em: EntityManager) => Promise<T>): Promise<T> {
    return this.entityManager().transactional(work);
  }

  async ready(): Promise<void> {
    const connection = await this.connectedOrm().checkConnection();
    if (!connection.ok) throw connection.error ?? new Error(connection.reason);
  }

  private connectedOrm(): MikroORM<PostgreSqlDriver> {
    if (!this.orm) throw new Error("DatabaseService is not connected");
    return this.orm;
  }
}
