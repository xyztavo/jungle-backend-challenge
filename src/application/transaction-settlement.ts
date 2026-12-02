import { FailureCode } from "../domain/failure-code";
import { LedgerDirection } from "../domain/ledger-entry";
import { type WagerTransaction, WagerTransactionStatus } from "../domain/wager-transaction";
import type { Wallet } from "../domain/wallet";
import {
  type EventContext,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from "./integration-events";
import type { Repositories } from "./ports";

export class TransactionSettlement {
  constructor(
    private readonly repositories: Repositories,
    private readonly context: EventContext,
  ) {}

  async settle(transaction: WagerTransaction, lockedWallet: Wallet): Promise<void> {
    const walletProblem = transaction.checkWallet(lockedWallet);
    if (walletProblem) return this.reject(transaction, lockedWallet, walletProblem);

    const reference = await this.findReference(transaction);
    const referenceCheck = transaction.checkReference(reference);
    if (referenceCheck.outcome === "wait") return this.waitForReference(transaction, lockedWallet, reference);
    if (referenceCheck.outcome === "reject") return this.reject(transaction, lockedWallet, referenceCheck.failureCode);

    if (reference && (await this.wasAlreadyReversed(transaction, reference))) {
      return this.reject(transaction, lockedWallet, FailureCode.ReferenceAlreadyReversed);
    }

    return this.apply(transaction, lockedWallet, reference);
  }

  private findReference(transaction: WagerTransaction): Promise<WagerTransaction | undefined> {
    if (!transaction.referenceExternalTransactionId) return Promise.resolve(undefined);
    return this.repositories.transactions.findByExternalId(transaction.providerId, transaction.referenceExternalTransactionId);
  }

  private async wasAlreadyReversed(transaction: WagerTransaction, reference: WagerTransaction): Promise<boolean> {
    return transaction.isReversal() && this.repositories.transactions.hasProcessedReversal(reference.id);
  }

  private async apply(transaction: WagerTransaction, wallet: Wallet, reference?: WagerTransaction): Promise<void> {
    const direction = transaction.ledgerDirectionFor(reference);

    if (direction === LedgerDirection.Debit && !wallet.canDebit(transaction.money)) {
      const code = transaction.isReversal() ? FailureCode.ReversalWouldOverdraw : FailureCode.InsufficientFunds;
      return this.reject(transaction, wallet, code);
    }

    const entry = direction
      ? wallet.apply(direction, transaction.id, transaction.money, this.context.occurredAt)
      : undefined;
    if (entry) {
      await this.repositories.wallets.save(wallet);
      await this.repositories.ledger.append(entry);
    }

    transaction.markProcessed(reference?.id, wallet.balance, this.context.occurredAt);
    await this.repositories.transactions.save(transaction);
    await this.repositories.transactions.wakeUpTransactionsWaitingFor(transaction);

    await this.repositories.outbox.add(WagerTransactionProcessed.from(transaction, this.context));
    if (entry) await this.repositories.outbox.add(WalletBalanceChanged.from(wallet, entry, this.context));
  }

  private async waitForReference(transaction: WagerTransaction, wallet: Wallet, reference?: WagerTransaction): Promise<void> {
    if (transaction.hasExhaustedReferenceRetries()) {
      const code = reference ? FailureCode.ReferenceNotProcessed : FailureCode.ReferenceNotFound;
      return this.reject(transaction, wallet, code);
    }

    const isFirstWait = transaction.status === WagerTransactionStatus.Pending;
    transaction.markPendingReference(wallet.balance, this.context.occurredAt);
    await this.repositories.transactions.save(transaction);

    if (isFirstWait) {
      await this.repositories.outbox.add(WagerTransactionPendingReference.from(transaction, this.context));
    }
  }

  private async reject(transaction: WagerTransaction, wallet: Wallet, code: FailureCode): Promise<void> {
    transaction.reject(code, wallet.balance, this.context.occurredAt);
    await this.repositories.transactions.save(transaction);
    await this.repositories.outbox.add(WagerTransactionRejected.from(transaction, this.context));
  }
}
