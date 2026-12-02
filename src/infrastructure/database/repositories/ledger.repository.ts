import type { EntityManager } from "@mikro-orm/postgresql";
import type { LedgerRepository } from "../../../application/ports";
import type { WalletLedgerEntry } from "../../../domain/ledger-entry";
import { LedgerEntryRecord } from "../records/ledger-entry.record";

export class PostgresLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  async append(entry: WalletLedgerEntry): Promise<void> {
    await this.em.insert(LedgerEntryRecord, {
      id: entry.id,
      walletId: entry.walletId,
      transactionId: entry.transactionId,
      direction: entry.direction,
      amount: entry.money.toJSON().amount,
      currency: entry.money.currency,
      balanceBefore: entry.balanceBefore.toJSON().amount,
      balanceAfter: entry.balanceAfter.toJSON().amount,
      createdAt: entry.createdAt,
    });
  }
}
