import { type Repositories, UnitOfWork } from "../../src/application/ports";
import { InboxMessage } from "../../src/domain/inbox-message";
import type { WalletLedgerEntry } from "../../src/domain/ledger-entry";
import type { OutboxEvent } from "../../src/domain/outbox-message";
import { WagerTransactionStatus, type WagerTransaction } from "../../src/domain/wager-transaction";
import type { Wallet } from "../../src/domain/wallet";

export class InMemoryUnitOfWork extends UnitOfWork {
  readonly wallets = new Map<string, Wallet>();
  readonly transactions = new Map<string, WagerTransaction>();
  readonly ledger: WalletLedgerEntry[] = [];
  readonly inbox = new Map<string, InboxMessage>();
  readonly outbox: OutboxEvent[] = [];

  run<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return work(this.repositories());
  }

  eventTypes(): string[] {
    return this.outbox.map((event) => event.eventType);
  }

  private repositories(): Repositories {
    const all = () => [...this.transactions.values()];
    return {
      wallets: {
        insert: async (wallet) => {
          const duplicate = [...this.wallets.values()].some(
            (existing) => existing.playerId === wallet.playerId && existing.currency === wallet.currency,
          );
          if (!duplicate) this.wallets.set(wallet.id, wallet);
          return !duplicate;
        },
        lock: async (walletId) => this.wallets.get(walletId),
        save: async () => {},
      },
      transactions: {
        insert: async (transaction) => {
          const duplicate = all().some(
            (existing) =>
              existing.idempotencyKey === transaction.idempotencyKey ||
              (existing.providerId === transaction.providerId &&
                existing.externalTransactionId === transaction.externalTransactionId),
          );
          if (!duplicate) this.transactions.set(transaction.id, transaction);
          return !duplicate;
        },
        save: async () => {},
        findById: async (id) => this.transactions.get(id),
        findByIdempotencyKey: async (key) => all().find((tx) => tx.idempotencyKey === key),
        findByExternalId: async (providerId, externalId) =>
          all().find((tx) => tx.providerId === providerId && tx.externalTransactionId === externalId),
        hasProcessedReversal: async (referenceId) =>
          all().some((tx) => tx.isReversal() && tx.referenceTransactionId === referenceId && tx.status === WagerTransactionStatus.Processed),
        findDueForReferenceRetry: async (limit) =>
          all()
            .filter((tx) => tx.isWaitingForReference(new Date()))
            .slice(0, limit)
            .map((tx) => ({ transactionId: tx.id, walletId: tx.walletId })),
        wakeUpTransactionsWaitingFor: async () => {},
      },
      ledger: {
        append: async (entry) => {
          this.ledger.push(entry);
        },
      },
      inbox: {
        receive: async (message) => {
          const key = `${message.consumerName}:${message.messageId}`;
          if (!this.inbox.has(key)) this.inbox.set(key, message);
          return this.inbox.get(key) as InboxMessage;
        },
        save: async () => {},
      },
      outbox: {
        add: async (event) => {
          this.outbox.push(event);
        },
      },
    };
  }
}
