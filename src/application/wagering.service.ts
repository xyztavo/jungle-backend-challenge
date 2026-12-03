import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { FailureCode } from "../domain/failure-code";
import { InboxMessage } from "../domain/inbox-message";
import { Money, type MoneyProps } from "../domain/money";
import { WagerTransaction, type WagerTransactionStatus } from "../domain/wager-transaction";
import { Wallet } from "../domain/wallet";
import { describeError, logger } from "../observability/logger";
import { Metric, MetricsService } from "../observability/metrics.service";
import { addSpanAttributes, inChildSpan, inSpan } from "../observability/tracing";
import {
  ExternalTransactionIdConflictError,
  IdempotencyKeyRequiredError,
  IdempotencyKeyReusedError,
  InboxMessageIdReusedError,
  WalletAlreadyExistsError,
  WalletNotFoundError,
} from "./application-error";
import { type EventContext, WagerTransactionProcessed, WalletBalanceChanged } from "./integration-events";
import { hashOpeningPayload, hashWagerPayload } from "./payload-hash";
import { type Repositories, UnitOfWork } from "./ports";
import type { CreateWalletRequest, WagerRequest } from "./requests";
import { TransactionSettlement } from "./transaction-settlement";

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export interface WagerResult {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: MoneyProps;
  idempotentReplay: boolean;
  failureCode?: FailureCode;
}

export interface InboxSource {
  messageId: string;
  consumerName: string;
}

interface WagerCommand {
  request: WagerRequest;
  money: Money;
  idempotencyKey: string;
  payloadHash: string;
  correlationId: string;
  inbox?: InboxSource;
}

@Injectable()
export class WageringService {
  constructor(
    private readonly unitOfWork: UnitOfWork,
    private readonly metrics: MetricsService,
  ) {}

  async createWallet(request: CreateWalletRequest, correlationId: string): Promise<WalletView> {
    const initialBalance = Money.from(request.initialBalance);

    const wallet = await this.unitOfWork.run(async ({ wallets, transactions, ledger, outbox }) => {
      const wallet = Wallet.open({ id: randomUUID(), playerId: request.playerId, initialBalance });
      if (!(await wallets.insert(wallet))) throw new WalletAlreadyExistsError();

      const opening = WagerTransaction.opening({ id: randomUUID(), wallet, payloadHash: hashOpeningPayload(wallet) });
      const openingEntry = wallet.openingEntry(opening.id);
      if (openingEntry) {
        const context: EventContext = { correlationId, causationId: opening.id, occurredAt: wallet.createdAt };
        await transactions.insert(opening);
        await ledger.append(openingEntry);
        await outbox.add(WagerTransactionProcessed.from(opening, context));
        await outbox.add(WalletBalanceChanged.from(wallet, openingEntry, context));
      }
      return wallet;
    });

    logger.info("wallet_created", { correlationId, walletId: wallet.id });
    return toWalletView(wallet);
  }

  async submit(
    request: WagerRequest,
    idempotencyKey: string | undefined,
    correlationId: string,
    inbox?: InboxSource,
  ): Promise<WagerResult> {
    if (!idempotencyKey?.trim()) throw new IdempotencyKeyRequiredError();

    const command: WagerCommand = {
      request,
      money: Money.from(request.money),
      idempotencyKey,
      payloadHash: hashWagerPayload(request),
      correlationId,
      inbox,
    };
    return inSpan("wager.submit", spanAttributesOf(command), () => this.execute(command));
  }

  private async execute(command: WagerCommand): Promise<WagerResult> {
    const { inbox } = command;
    const context: EventContext = {
      correlationId: command.correlationId,
      causationId: inbox?.messageId,
      occurredAt: new Date(),
    };
    const startedAt = performance.now();

    const result = await this.unitOfWork.run((repositories) =>
      inbox
        ? this.handleFromInbox(repositories, command, inbox, context)
        : this.handle(repositories, command, context),
    );

    this.recordOutcome(command, result, performance.now() - startedAt);
    return result;
  }

  async retryPendingReferences(limit = 50): Promise<number> {
    const due = await this.unitOfWork.run((repositories) => repositories.transactions.findDueForReferenceRetry(limit));
    let retried = 0;

    for (const { transactionId, walletId } of due) {
      try {
        const transaction = await inSpan("wager.retry_pending_reference", { "wager.transaction_id": transactionId }, () =>
          this.unitOfWork.run((repositories) => this.retryPendingReference(repositories, transactionId, walletId)),
        );
        if (transaction) {
          retried += 1;
          this.recordRetry(transaction);
        }
      } catch (error) {
        logger.error("pending_reference_retry_failed", { transactionId, walletId, ...describeError(error) });
      }
    }
    return retried;
  }

  private async handle(repositories: Repositories, command: WagerCommand, context: EventContext): Promise<WagerResult> {
    const { request, money, idempotencyKey, payloadHash } = command;

    const existing = await repositories.transactions.findByIdempotencyKey(idempotencyKey);
    if (existing) return replayOf(existing, payloadHash);

    const wallet = await this.lockWallet(repositories, request.walletId);

    const transaction = WagerTransaction.create({ ...request, id: randomUUID(), idempotencyKey, payloadHash, money });
    if (!(await repositories.transactions.insert(transaction))) {
      const winner = await repositories.transactions.findByIdempotencyKey(idempotencyKey);
      if (winner) return replayOf(winner, payloadHash);
      throw new ExternalTransactionIdConflictError();
    }

    await new TransactionSettlement(repositories, context).settle(transaction, wallet);
    return toResult(transaction, false);
  }

  private async handleFromInbox(
    repositories: Repositories,
    command: WagerCommand,
    inbox: InboxSource,
    context: EventContext,
  ): Promise<WagerResult> {
    const inboxMessage = await this.receiveInboxMessage(repositories, inbox, command.payloadHash);
    if (inboxMessage.isProcessed()) return this.replayProcessedMessage(repositories, command);

    const result = await this.handle(repositories, command, context);
    inboxMessage.markProcessed(new Date());
    await repositories.inbox.save(inboxMessage);
    return result;
  }

  private async retryPendingReference(
    repositories: Repositories,
    transactionId: string,
    walletId: string,
  ): Promise<WagerTransaction | undefined> {
    const wallet = await this.lockWallet(repositories, walletId);
    const transaction = await repositories.transactions.findById(transactionId);
    const now = new Date();
    if (!transaction?.isWaitingForReference(now)) return undefined;

    const context: EventContext = { correlationId: transaction.id, causationId: transaction.id, occurredAt: now };
    await new TransactionSettlement(repositories, context).settle(transaction, wallet);
    return transaction;
  }

  private async receiveInboxMessage(repositories: Repositories, inbox: InboxSource, payloadHash: string): Promise<InboxMessage> {
    const received = InboxMessage.receive({ ...inbox, payloadHash, receivedAt: new Date() });
    const stored = await repositories.inbox.receive(received);
    if (stored.payloadHash !== payloadHash) throw new InboxMessageIdReusedError();
    return stored;
  }

  private async replayProcessedMessage(repositories: Repositories, command: WagerCommand): Promise<WagerResult> {
    const original = await repositories.transactions.findByIdempotencyKey(command.idempotencyKey);
    if (!original) throw new InboxMessageIdReusedError();
    return replayOf(original, command.payloadHash);
  }

  private async lockWallet(repositories: Repositories, walletId: string): Promise<Wallet> {
    const startedAt = performance.now();
    const wallet = await inChildSpan("wallet.lock", { "wallet.id": walletId }, () => repositories.wallets.lock(walletId));
    this.metrics.observe(Metric.lockWait, (performance.now() - startedAt) / 1000);
    if (!wallet) throw new WalletNotFoundError();
    return wallet;
  }

  private recordOutcome(command: WagerCommand, result: WagerResult, elapsedMs: number): void {
    const source = command.inbox ? "queue" : "http";
    this.metrics.observe(Metric.processingDuration, elapsedMs / 1000, { source });
    if (result.idempotentReplay) this.metrics.increment(Metric.duplicates, { source });
    else this.metrics.increment(Metric.transactions, { status: result.status });

    addSpanAttributes({
      "wager.transaction_id": result.transactionId,
      "wager.status": result.status,
      "wager.failure_code": result.failureCode,
      "wager.idempotent_replay": result.idempotentReplay,
    });

    logger.info("wager_transaction_handled", {
      correlationId: command.correlationId,
      messageId: command.inbox?.messageId,
      transactionId: result.transactionId,
      walletId: command.request.walletId,
      providerId: command.request.providerId,
      status: result.status,
      failureCode: result.failureCode,
      idempotentReplay: result.idempotentReplay,
    });
  }

  private recordRetry(transaction: WagerTransaction): void {
    this.metrics.increment(Metric.retries, { operation: "pending_reference" });
    if (transaction.isTerminal()) this.metrics.increment(Metric.transactions, { status: transaction.status });
    logger.info("pending_reference_retried", {
      transactionId: transaction.id,
      walletId: transaction.walletId,
      providerId: transaction.providerId,
      status: transaction.status,
      failureCode: transaction.failureCode,
      attempts: transaction.referenceAttempts,
    });
  }
}

function spanAttributesOf({ request, correlationId, inbox }: WagerCommand) {
  return {
    "wager.kind": request.kind,
    "wallet.id": request.walletId,
    "provider.id": request.providerId,
    "correlation.id": correlationId,
    "messaging.message.id": inbox?.messageId,
  };
}

function replayOf(original: WagerTransaction, payloadHash: string): WagerResult {
  if (!original.matchesPayload(payloadHash)) throw new IdempotencyKeyReusedError();
  return toResult(original, true);
}

function toResult(transaction: WagerTransaction, idempotentReplay: boolean): WagerResult {
  if (!transaction.observedBalance) throw new Error(`Transaction ${transaction.id} was not decided`);
  return {
    transactionId: transaction.id,
    status: transaction.status,
    balance: transaction.observedBalance.toJSON(),
    idempotentReplay,
    ...(transaction.failureCode && { failureCode: transaction.failureCode }),
  };
}

export function toWalletView(wallet: Wallet): WalletView {
  return { id: wallet.id, playerId: wallet.playerId, balance: wallet.balance.toJSON(), version: wallet.version };
}
