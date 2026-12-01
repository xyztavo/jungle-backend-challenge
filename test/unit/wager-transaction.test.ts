import { describe, expect, test } from "bun:test";
import { InvalidTransactionStateError } from "../../src/domain/domain-error";
import { FailureCode } from "../../src/domain/failure-code";
import { LedgerDirection } from "../../src/domain/ledger-entry";
import { Money } from "../../src/domain/money";
import { ReferenceRetryPolicy } from "../../src/domain/reference-retry-policy";
import {
  type CreateWagerTransactionProps,
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from "../../src/domain/wager-transaction";
import { Wallet } from "../../src/domain/wallet";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

function transaction(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  return WagerTransaction.create({
    id: overrides.externalTransactionId ?? "tx",
    providerId: "provider",
    externalTransactionId: "tx",
    idempotencyKey: overrides.externalTransactionId ?? "tx",
    payloadHash: "a".repeat(64),
    walletId: "wallet",
    playerId: "player",
    roundId: "round",
    gameId: "game",
    kind: Kind.Bet,
    money: brl("10.00"),
    ...overrides,
  });
}

function processed(overrides: Partial<CreateWagerTransactionProps>): WagerTransaction {
  const result = transaction(overrides);
  result.markProcessed(undefined, brl("100.00"), new Date());
  return result;
}

describe("WagerTransaction creation", () => {
  test("starts as PENDING", () => {
    expect(transaction().status).toBe(Status.Pending);
  });

  test("OPENING cannot be submitted", () => {
    expect(() => transaction({ kind: Kind.Opening })).toThrow(expect.objectContaining({ code: "OPENING_IS_INTERNAL" }));
  });

  test("amount must be positive", () => {
    expect(() => transaction({ money: brl("0.00") })).toThrow(expect.objectContaining({ code: "INVALID_AMOUNT" }));
  });

  test.each([Kind.Refund, Kind.Rollback])("%s requires a reference", (kind) => {
    expect(() => transaction({ kind })).toThrow(expect.objectContaining({ code: "REFERENCE_REQUIRED" }));
  });

  test("BET cannot reference another transaction", () => {
    expect(() => transaction({ referenceExternalTransactionId: "other" })).toThrow(
      expect.objectContaining({ code: "REFERENCE_NOT_ALLOWED" }),
    );
  });

  test.each([Kind.Win, Kind.Loss])("%s may reference a BET", (kind) => {
    expect(transaction({ kind, referenceExternalTransactionId: "bet" }).referenceExternalTransactionId).toBe("bet");
    expect(transaction({ kind }).referenceExternalTransactionId).toBeUndefined();
  });
});

describe("WagerTransaction rules per kind", () => {
  const bet = processed({ externalTransactionId: "bet", kind: Kind.Bet });
  const win = processed({ externalTransactionId: "win", kind: Kind.Win, money: brl("30.00") });
  const refund = processed({ externalTransactionId: "refund", kind: Kind.Refund, referenceExternalTransactionId: "bet" });

  test("BET debits, WIN and REFUND credit, LOSS does not move money", () => {
    expect(transaction({ kind: Kind.Bet }).ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(transaction({ kind: Kind.Win }).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(transaction({ kind: Kind.Refund, referenceExternalTransactionId: "bet" }).ledgerDirectionFor(bet)).toBe(
      LedgerDirection.Credit,
    );
    expect(transaction({ kind: Kind.Loss }).ledgerDirectionFor()).toBeUndefined();
    expect(transaction({ kind: Kind.Loss }).affectsBalance()).toBe(false);
  });

  test("ROLLBACK does the opposite of its reference", () => {
    const rollback = (reference: WagerTransaction) =>
      transaction({ kind: Kind.Rollback, referenceExternalTransactionId: reference.externalTransactionId, money: reference.money });
    expect(rollback(bet).ledgerDirectionFor(bet)).toBe(LedgerDirection.Credit);
    expect(rollback(win).ledgerDirectionFor(win)).toBe(LedgerDirection.Debit);
    expect(rollback(refund).ledgerDirectionFor(refund)).toBe(LedgerDirection.Debit);
  });

  test("REFUND only references a BET", () => {
    const refundOfWin = transaction({ kind: Kind.Refund, referenceExternalTransactionId: "win", money: brl("30.00") });
    expect(refundOfWin.checkReference(win)).toEqual({ outcome: "reject", failureCode: FailureCode.InvalidReferenceKind });
    expect(transaction({ kind: Kind.Refund, referenceExternalTransactionId: "bet" }).checkReference(bet)).toEqual({ outcome: "ok" });
  });

  test("ROLLBACK references BET, WIN or REFUND but not another ROLLBACK", () => {
    const rollbackOfRollback = processed({ externalTransactionId: "rb", kind: Kind.Rollback, referenceExternalTransactionId: "bet" });
    const rollback = transaction({ kind: Kind.Rollback, referenceExternalTransactionId: "rb" });
    expect(rollback.checkReference(rollbackOfRollback)).toEqual({ outcome: "reject", failureCode: FailureCode.InvalidReferenceKind });
    expect(transaction({ kind: Kind.Rollback, referenceExternalTransactionId: "bet" }).checkReference(bet).outcome).toBe("ok");
  });

  test("reversals must have the same amount as the reference", () => {
    const partial = transaction({ kind: Kind.Refund, referenceExternalTransactionId: "bet", money: brl("5.00") });
    expect(partial.checkReference(bet)).toEqual({ outcome: "reject", failureCode: FailureCode.ReferenceAmountMismatch });
  });

  test("a WIN can pay a different amount than its BET", () => {
    expect(transaction({ kind: Kind.Win, referenceExternalTransactionId: "bet", money: brl("50.00") }).checkReference(bet)).toEqual({
      outcome: "ok",
    });
  });

  test.each([
    ["player", { playerId: "other" }],
    ["wallet", { walletId: "other" }],
    ["round", { roundId: "other" }],
  ] as const)("reference must share the %s", (_field, override) => {
    const reference = processed({ externalTransactionId: "bet", ...override });
    expect(transaction({ kind: Kind.Refund, referenceExternalTransactionId: "bet" }).checkReference(reference)).toEqual({
      outcome: "reject",
      failureCode: FailureCode.ReferenceContextMismatch,
    });
  });

  test("waits while the reference is missing or still pending", () => {
    const refundOf = transaction({ kind: Kind.Refund, referenceExternalTransactionId: "bet" });
    expect(refundOf.checkReference(undefined)).toEqual({ outcome: "wait" });
    expect(refundOf.checkReference(transaction({ externalTransactionId: "bet" }))).toEqual({ outcome: "wait" });
  });

  test("rejects right away when the reference was rejected", () => {
    const rejectedBet = transaction({ externalTransactionId: "bet" });
    rejectedBet.reject(FailureCode.InsufficientFunds, brl("0.00"), new Date());
    const refundOf = transaction({ kind: Kind.Refund, referenceExternalTransactionId: "bet" });
    expect(refundOf.checkReference(rejectedBet)).toEqual({ outcome: "reject", failureCode: FailureCode.ReferenceNotProcessed });
  });

  test("checks that the wallet matches", () => {
    const wallet = Wallet.open({ id: "wallet", playerId: "player", initialBalance: brl("10.00") });
    expect(transaction().checkWallet(wallet)).toBeUndefined();
    expect(transaction({ playerId: "other" }).checkWallet(wallet)).toBe(FailureCode.WalletPlayerMismatch);
    expect(transaction({ money: Money.from({ amount: "10.00", currency: "USD" }) }).checkWallet(wallet)).toBe(
      FailureCode.CurrencyMismatch,
    );
  });
});

describe("WagerTransaction state machine", () => {
  test.each([
    ["PROCESSED", (tx: WagerTransaction) => tx.markProcessed(undefined, brl("1.00"), new Date())],
    ["REJECTED", (tx: WagerTransaction) => tx.reject(FailureCode.InsufficientFunds, brl("1.00"), new Date())],
    ["FAILED", (tx: WagerTransaction) => tx.fail(FailureCode.ReferenceNotFound, new Date())],
  ])("%s is terminal", (_status, finish) => {
    const tx = transaction();
    finish(tx);
    expect(tx.isTerminal()).toBe(true);
    expect(() => tx.markProcessed(undefined, brl("1.00"), new Date())).toThrow(InvalidTransactionStateError);
    expect(() => tx.markPendingReference(brl("1.00"), new Date())).toThrow(InvalidTransactionStateError);
    expect(() => tx.reject(FailureCode.InsufficientFunds, brl("1.00"), new Date())).toThrow(InvalidTransactionStateError);
    expect(() => tx.fail(FailureCode.ReferenceNotFound, new Date())).toThrow(InvalidTransactionStateError);
  });

  test("PENDING_REFERENCE schedules retries with exponential backoff until the limit", () => {
    const tx = transaction({ kind: Kind.Refund, referenceExternalTransactionId: "bet" });
    const start = new Date("2026-01-01T00:00:00.000Z");

    tx.markPendingReference(brl("1.00"), start);
    expect(tx.status).toBe(Status.PendingReference);
    expect(tx.referenceAttempts).toBe(1);
    expect(tx.nextReferenceAttemptAt).toEqual(new Date("2026-01-01T00:00:05.000Z"));
    expect(tx.isWaitingForReference(start)).toBe(false);
    expect(tx.isWaitingForReference(new Date("2026-01-01T00:00:05.000Z"))).toBe(true);

    tx.markPendingReference(brl("1.00"), start);
    expect(tx.nextReferenceAttemptAt).toEqual(new Date("2026-01-01T00:00:10.000Z"));

    while (!tx.hasExhaustedReferenceRetries()) tx.markPendingReference(brl("1.00"), start);
    expect(tx.referenceAttempts).toBe(ReferenceRetryPolicy.maxAttempts);
  });

  test("retry delays are capped at 15 minutes and add up to about an hour", () => {
    const delays = Array.from({ length: ReferenceRetryPolicy.maxAttempts - 1 }, (_, index) =>
      ReferenceRetryPolicy.delaySecondsAfter(index + 1),
    );
    expect(delays.slice(0, 4)).toEqual([5, 10, 20, 40]);
    expect(Math.max(...delays)).toBe(900);
    const totalMinutes = delays.reduce((sum, delay) => sum + delay, 0) / 60;
    expect(totalMinutes).toBeGreaterThan(55);
    expect(totalMinutes).toBeLessThan(70);
  });

  test("matchesPayload compares the payload hash", () => {
    expect(transaction().matchesPayload("a".repeat(64))).toBe(true);
    expect(transaction().matchesPayload("b".repeat(64))).toBe(false);
  });
});
