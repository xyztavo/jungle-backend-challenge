import type { InboxMessage } from "../domain/inbox-message";
import type { WalletLedgerEntry } from "../domain/ledger-entry";
import type { OutboxEvent } from "../domain/outbox-message";
import type { WagerTransaction } from "../domain/wager-transaction";
import type { Wallet } from "../domain/wallet";

export interface WalletRepository {
  insert(wallet: Wallet): Promise<boolean>;
  lock(walletId: string): Promise<Wallet | undefined>;
  save(wallet: Wallet): Promise<void>;
}

export interface WagerTransactionRepository {
  insert(transaction: WagerTransaction): Promise<boolean>;
  save(transaction: WagerTransaction): Promise<void>;
  findById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  hasProcessedReversal(referenceTransactionId: string): Promise<boolean>;
  findDueForReferenceRetry(limit: number): Promise<{ transactionId: string; walletId: string }[]>;
  wakeUpTransactionsWaitingFor(reference: WagerTransaction): Promise<void>;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry): Promise<void>;
}

export interface InboxRepository {
  receive(message: InboxMessage): Promise<InboxMessage>;
  save(message: InboxMessage): Promise<void>;
}

export interface OutboxRepository {
  add(event: OutboxEvent): Promise<void>;
}

export interface Repositories {
  wallets: WalletRepository;
  transactions: WagerTransactionRepository;
  ledger: LedgerRepository;
  inbox: InboxRepository;
  outbox: OutboxRepository;
}

export abstract class UnitOfWork {
  abstract run<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
}
