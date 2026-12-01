import { randomUUID } from "node:crypto";
import type { FailureCode } from "../domain/failure-code";
import type { LedgerDirection, WalletLedgerEntry } from "../domain/ledger-entry";
import type { MoneyProps } from "../domain/money";
import type { OutboxEvent } from "../domain/outbox-message";
import type { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from "../domain/wager-transaction";
import type { Wallet } from "../domain/wallet";

export interface EventContext {
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
}

export interface IntegrationEventProps<T> extends EventContext {
  eventId: string;
  aggregateId: string;
  data: T;
}

export interface IntegrationEventEnvelope<T> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  version: number;
  data: T;
}

export abstract class IntegrationEvent<T> implements OutboxEvent {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(props: IntegrationEventProps<T>) {
    this.eventId = props.eventId;
    this.aggregateId = props.aggregateId;
    this.correlationId = props.correlationId;
    this.causationId = props.causationId;
    this.occurredAt = props.occurredAt;
    this.data = Object.freeze({ ...props.data });
  }

  toJSON(): IntegrationEventEnvelope<T> & Record<string, unknown> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId ? { causationId: this.causationId } : {}),
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data,
    };
  }
}

interface TransactionData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
}

export interface WagerTransactionProcessedData extends TransactionData {
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  balance: MoneyProps;
}

export interface WagerTransactionRejectedData extends TransactionData {
  failureCode: FailureCode;
  balance: MoneyProps;
}

export interface WagerTransactionPendingReferenceData extends TransactionData {
  referenceExternalTransactionId: string;
  nextAttemptAt: string;
}

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

function transactionData(transaction: WagerTransaction): TransactionData {
  return {
    transactionId: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    walletId: transaction.walletId,
    playerId: transaction.playerId,
    roundId: transaction.roundId,
    kind: transaction.kind,
    money: transaction.money.toJSON(),
  };
}

function observedBalanceOf(transaction: WagerTransaction): MoneyProps {
  if (!transaction.observedBalance) throw new Error(`Transaction ${transaction.id} has no observed balance`);
  return transaction.observedBalance.toJSON();
}

export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = "WagerTransactionProcessed";
  readonly version = 1;

  static from(transaction: WagerTransaction, context: EventContext): WagerTransactionProcessed {
    return new WagerTransactionProcessed({
      ...context,
      eventId: randomUUID(),
      aggregateId: transaction.id,
      data: {
        ...transactionData(transaction),
        status: transaction.status,
        ...(transaction.referenceTransactionId ? { referenceTransactionId: transaction.referenceTransactionId } : {}),
        balance: observedBalanceOf(transaction),
      },
    });
  }
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = "WagerTransactionRejected";
  readonly version = 1;

  static from(transaction: WagerTransaction, context: EventContext): WagerTransactionRejected {
    if (!transaction.failureCode) throw new Error(`Transaction ${transaction.id} has no failure code`);
    return new WagerTransactionRejected({
      ...context,
      eventId: randomUUID(),
      aggregateId: transaction.id,
      data: {
        ...transactionData(transaction),
        failureCode: transaction.failureCode,
        balance: observedBalanceOf(transaction),
      },
    });
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = "WagerTransactionPendingReference";
  readonly version = 1;

  static from(transaction: WagerTransaction, context: EventContext): WagerTransactionPendingReference {
    if (!transaction.referenceExternalTransactionId || !transaction.nextReferenceAttemptAt) {
      throw new Error(`Transaction ${transaction.id} is not waiting for a reference`);
    }
    return new WagerTransactionPendingReference({
      ...context,
      eventId: randomUUID(),
      aggregateId: transaction.id,
      data: {
        ...transactionData(transaction),
        referenceExternalTransactionId: transaction.referenceExternalTransactionId,
        nextAttemptAt: transaction.nextReferenceAttemptAt.toISOString(),
      },
    });
  }
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;

  static from(wallet: Wallet, entry: WalletLedgerEntry, context: EventContext): WalletBalanceChanged {
    return new WalletBalanceChanged({
      ...context,
      eventId: randomUUID(),
      aggregateId: wallet.id,
      data: {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: wallet.version,
      },
    });
  }
}
