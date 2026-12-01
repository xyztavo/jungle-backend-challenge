import { DomainError, DomainErrorCode, InvalidTransactionStateError } from "./domain-error";
import { FailureCode } from "./failure-code";
import { LedgerDirection } from "./ledger-entry";
import { Money } from "./money";
import { ReferenceRetryPolicy } from "./reference-retry-policy";
import type { Wallet } from "./wallet";

export enum WagerTransactionKind {
  Opening = "OPENING",
  Bet = "BET",
  Win = "WIN",
  Loss = "LOSS",
  Refund = "REFUND",
  Rollback = "ROLLBACK",
}

export enum WagerTransactionStatus {
  Pending = "PENDING",
  PendingReference = "PENDING_REFERENCE",
  Processed = "PROCESSED",
  Rejected = "REJECTED",
  Failed = "FAILED",
}

const ALLOWED_REFERENCE_KINDS: Partial<Record<WagerTransactionKind, WagerTransactionKind[]>> = {
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund],
};

const TERMINAL_STATUSES = [
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
];

export type ReferenceCheck =
  | { outcome: "ok" }
  | { outcome: "wait" }
  | { outcome: "reject"; failureCode: FailureCode };

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt?: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
  observedBalance?: Money;
  referenceAttempts: number;
  nextReferenceAttemptAt?: Date;
}

export class WagerTransaction {
  private constructor(
    readonly id: string,
    readonly providerId: string,
    readonly externalTransactionId: string,
    readonly idempotencyKey: string,
    readonly payloadHash: string,
    readonly walletId: string,
    readonly playerId: string,
    readonly roundId: string,
    readonly gameId: string,
    readonly kind: WagerTransactionKind,
    readonly money: Money,
    readonly referenceExternalTransactionId: string | undefined,
    readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
    private _observedBalance?: Money,
    private _referenceAttempts = 0,
    private _nextReferenceAttemptAt?: Date,
  ) {}

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionKind.Opening) {
      throw new DomainError("OPENING transactions are internal", DomainErrorCode.OpeningIsInternal);
    }
    if (!props.money.isPositive()) {
      throw new DomainError("Transaction amount must be positive", DomainErrorCode.InvalidAmount);
    }
    const acceptsReference = ALLOWED_REFERENCE_KINDS[props.kind] !== undefined;
    const requiresReference = props.kind === WagerTransactionKind.Refund || props.kind === WagerTransactionKind.Rollback;
    if (requiresReference && !props.referenceExternalTransactionId) {
      throw new DomainError(`${props.kind} requires referenceExternalTransactionId`, DomainErrorCode.ReferenceRequired);
    }
    if (!acceptsReference && props.referenceExternalTransactionId) {
      throw new DomainError(`${props.kind} cannot reference another transaction`, DomainErrorCode.ReferenceNotAllowed);
    }
    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt ?? new Date(),
      WagerTransactionStatus.Pending,
    );
  }

  static opening(props: { id: string; wallet: Wallet; payloadHash: string }): WagerTransaction {
    const { wallet } = props;
    const key = `internal:opening:${wallet.id}`;
    return new WagerTransaction(
      props.id,
      "internal",
      key,
      key,
      props.payloadHash,
      wallet.id,
      wallet.playerId,
      "opening",
      "internal",
      WagerTransactionKind.Opening,
      wallet.balance,
      undefined,
      wallet.createdAt,
      WagerTransactionStatus.Processed,
      undefined,
      undefined,
      wallet.createdAt,
      wallet.balance,
    );
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
      state.observedBalance,
      state.referenceAttempts,
      state.nextReferenceAttemptAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  get observedBalance(): Money | undefined {
    return this._observedBalance;
  }

  get referenceAttempts(): number {
    return this._referenceAttempts;
  }

  get nextReferenceAttemptAt(): Date | undefined {
    return this._nextReferenceAttemptAt;
  }

  markProcessed(referenceTransactionId: string | undefined, balance: Money, at: Date): void {
    this.assertNotTerminal();
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._observedBalance = balance;
    this._processedAt = at;
    this._nextReferenceAttemptAt = undefined;
  }

  markPendingReference(balance: Money, at: Date): void {
    this.assertNotTerminal();
    this._status = WagerTransactionStatus.PendingReference;
    this._observedBalance = balance;
    this._referenceAttempts += 1;
    const delayMs = ReferenceRetryPolicy.delaySecondsAfter(this._referenceAttempts) * 1000;
    this._nextReferenceAttemptAt = new Date(at.getTime() + delayMs);
  }

  reject(code: FailureCode, balance: Money, at: Date): void {
    this.assertNotTerminal();
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._observedBalance = balance;
    this._processedAt = at;
    this._nextReferenceAttemptAt = undefined;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertNotTerminal();
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._processedAt = at;
    this._nextReferenceAttemptAt = undefined;
  }

  isTerminal(): boolean {
    return TERMINAL_STATUSES.includes(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return this.isReversal();
  }

  isReversal(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  hasExhaustedReferenceRetries(): boolean {
    return this._referenceAttempts >= ReferenceRetryPolicy.maxAttempts;
  }

  isWaitingForReference(now: Date): boolean {
    return (
      this._status === WagerTransactionStatus.PendingReference &&
      this._nextReferenceAttemptAt !== undefined &&
      this._nextReferenceAttemptAt <= now
    );
  }

  checkWallet(wallet: Wallet): FailureCode | undefined {
    if (wallet.playerId !== this.playerId) return FailureCode.WalletPlayerMismatch;
    if (wallet.currency !== this.money.currency) return FailureCode.CurrencyMismatch;
    return undefined;
  }

  checkReference(reference: WagerTransaction | undefined): ReferenceCheck {
    if (!this.referenceExternalTransactionId) return { outcome: "ok" };
    if (!reference) return { outcome: "wait" };

    const reject = (failureCode: FailureCode): ReferenceCheck => ({ outcome: "reject", failureCode });
    const sameContext =
      reference.providerId === this.providerId &&
      reference.playerId === this.playerId &&
      reference.walletId === this.walletId &&
      reference.roundId === this.roundId &&
      reference.money.currency === this.money.currency;
    if (!sameContext) return reject(FailureCode.ReferenceContextMismatch);

    const allowedKinds = ALLOWED_REFERENCE_KINDS[this.kind] ?? [];
    if (!allowedKinds.includes(reference.kind)) return reject(FailureCode.InvalidReferenceKind);

    if (this.isReversal() && !reference.money.equals(this.money)) {
      return reject(FailureCode.ReferenceAmountMismatch);
    }

    if (reference.status === WagerTransactionStatus.Processed) return { outcome: "ok" };
    if (reference.isTerminal()) return reject(FailureCode.ReferenceNotProcessed);
    return { outcome: "wait" };
  }

  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection | undefined {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Loss:
        return undefined;
      case WagerTransactionKind.Rollback: {
        const original = reference?.ledgerDirectionFor();
        if (!original) throw new DomainError("ROLLBACK needs a reference that moved money", DomainErrorCode.InvalidReferenceKind);
        return original === LedgerDirection.Debit ? LedgerDirection.Credit : LedgerDirection.Debit;
      }
    }
  }

  private assertNotTerminal(): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(`Transaction ${this.id} is already ${this._status}`);
    }
  }
}
