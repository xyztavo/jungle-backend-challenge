import { beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { WagerRequest } from "../../src/application/requests";
import { WageringService } from "../../src/application/wagering.service";
import { FailureCode } from "../../src/domain/failure-code";
import { LedgerDirection } from "../../src/domain/ledger-entry";
import { WagerTransactionKind as Kind, WagerTransactionStatus as Status } from "../../src/domain/wager-transaction";
import { MetricsService } from "../../src/observability/metrics.service";
import { InMemoryUnitOfWork } from "./in-memory-unit-of-work";

let store: InMemoryUnitOfWork;
let service: WageringService;
let playerId: string;
let walletId: string;

beforeEach(async () => {
  store = new InMemoryUnitOfWork();
  service = new WageringService(store, new MetricsService());
  playerId = randomUUID();
  const wallet = await service.createWallet({ playerId, initialBalance: { amount: "100.00", currency: "BRL" } }, "test");
  walletId = wallet.id;
});

function request(externalTransactionId: string, kind: WagerRequest["kind"], amount: string, reference?: string): WagerRequest {
  return {
    providerId: "provider-a",
    externalTransactionId,
    playerId,
    walletId,
    roundId: "round-1",
    gameId: "game",
    kind,
    money: { amount, currency: "BRL" },
    ...(reference ? { referenceExternalTransactionId: reference } : {}),
  };
}

function submit(externalTransactionId: string, kind: WagerRequest["kind"], amount: string, reference?: string) {
  return service.submit(request(externalTransactionId, kind, amount, reference), `key-${externalTransactionId}`, "test");
}

function balance(): string {
  return store.wallets.get(walletId)?.balance.toJSON().amount ?? "";
}

describe("creating a wallet", () => {
  test("records the opening credit in the ledger with version 1", () => {
    expect(store.wallets.get(walletId)?.version).toBe(1);
    expect(store.ledger).toHaveLength(1);
    expect(store.ledger[0].direction).toBe(LedgerDirection.Credit);
    expect(store.eventTypes()).toEqual(["WagerTransactionProcessed", "WalletBalanceChanged"]);
  });

  test("refuses a second wallet for the same player and currency", async () => {
    await expect(
      service.createWallet({ playerId, initialBalance: { amount: "1.00", currency: "BRL" } }, "test"),
    ).rejects.toMatchObject({ kind: "conflict", code: "WALLET_ALREADY_EXISTS" });
  });

  test("a zero balance wallet has no opening entry", async () => {
    const wallet = await service.createWallet({ playerId: randomUUID(), initialBalance: { amount: "0.00", currency: "BRL" } }, "t");
    expect(store.ledger.filter((entry) => entry.walletId === wallet.id)).toHaveLength(0);
  });
});

describe("BET", () => {
  test("debits the wallet", async () => {
    const result = await submit("bet-1", Kind.Bet, "25.00");
    expect(result).toMatchObject({ status: Status.Processed, balance: { amount: "75.00" }, idempotentReplay: false });
    expect(store.ledger.at(-1)?.direction).toBe(LedgerDirection.Debit);
    expect(store.eventTypes().slice(-2)).toEqual(["WagerTransactionProcessed", "WalletBalanceChanged"]);
  });

  test("is rejected without enough balance and leaves no ledger entry", async () => {
    const result = await submit("bet-1", Kind.Bet, "100.01");
    expect(result).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.InsufficientFunds });
    expect(balance()).toBe("100.00");
    expect(store.ledger).toHaveLength(1);
    expect(store.eventTypes().at(-1)).toBe("WagerTransactionRejected");
  });
});

describe("WIN and LOSS", () => {
  test("WIN credits, with or without a reference", async () => {
    await submit("bet-1", Kind.Bet, "10.00");
    await submit("win-1", Kind.Win, "35.00", "bet-1");
    await submit("win-2", Kind.Win, "5.00");
    expect(balance()).toBe("130.00");
  });

  test("LOSS records the result without touching balance or ledger", async () => {
    await submit("bet-1", Kind.Bet, "10.00");
    const ledgerSize = store.ledger.length;
    const result = await submit("loss-1", Kind.Loss, "10.00", "bet-1");
    expect(result).toMatchObject({ status: Status.Processed, balance: { amount: "90.00" } });
    expect(store.ledger).toHaveLength(ledgerSize);
    expect(store.eventTypes().at(-1)).toBe("WagerTransactionProcessed");
  });
});

describe("REFUND and ROLLBACK", () => {
  test("REFUND gives the bet back once", async () => {
    await submit("bet-1", Kind.Bet, "25.00");
    expect(await submit("refund-1", Kind.Refund, "25.00", "bet-1")).toMatchObject({ status: Status.Processed });
    expect(await submit("refund-2", Kind.Refund, "25.00", "bet-1")).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceAlreadyReversed,
    });
    expect(balance()).toBe("100.00");
  });

  test("a refunded BET cannot also be rolled back", async () => {
    await submit("bet-1", Kind.Bet, "25.00");
    await submit("refund-1", Kind.Refund, "25.00", "bet-1");
    expect(await submit("rollback-1", Kind.Rollback, "25.00", "bet-1")).toMatchObject({
      failureCode: FailureCode.ReferenceAlreadyReversed,
    });
    expect(balance()).toBe("100.00");
  });

  test("ROLLBACK of a WIN takes the prize back", async () => {
    await submit("bet-1", Kind.Bet, "10.00");
    await submit("win-1", Kind.Win, "50.00", "bet-1");
    expect(await submit("rollback-1", Kind.Rollback, "50.00", "win-1")).toMatchObject({
      status: Status.Processed,
      balance: { amount: "90.00" },
    });
  });

  test("ROLLBACK that would make the balance negative is rejected with its own code", async () => {
    await submit("win-1", Kind.Win, "50.00");
    await submit("bet-1", Kind.Bet, "140.00");
    expect(await submit("rollback-1", Kind.Rollback, "50.00", "win-1")).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReversalWouldOverdraw,
    });
    expect(balance()).toBe("10.00");
  });

  test("reversal with another amount is rejected", async () => {
    await submit("bet-1", Kind.Bet, "25.00");
    expect(await submit("refund-1", Kind.Refund, "10.00", "bet-1")).toMatchObject({
      failureCode: FailureCode.ReferenceAmountMismatch,
    });
  });

  test("reference to a rejected BET is rejected right away", async () => {
    await submit("bet-1", Kind.Bet, "500.00");
    expect(await submit("refund-1", Kind.Refund, "500.00", "bet-1")).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceNotProcessed,
    });
  });

  test("a missing reference waits and gets applied when it arrives", async () => {
    const pending = await submit("refund-1", Kind.Refund, "25.00", "bet-1");
    expect(pending.status).toBe(Status.PendingReference);
    expect(store.eventTypes().at(-1)).toBe("WagerTransactionPendingReference");

    await submit("bet-1", Kind.Bet, "25.00");
    store.transactions.get(pending.transactionId)?.markPendingReference(store.wallets.get(walletId)!.balance, new Date(0));
    await service.retryPendingReferences();

    expect(store.transactions.get(pending.transactionId)?.status).toBe(Status.Processed);
    expect(balance()).toBe("100.00");
  });

  test("gives up after the retry limit with REFERENCE_NOT_FOUND", async () => {
    const pending = await submit("refund-1", Kind.Refund, "25.00", "missing-bet");
    const transaction = store.transactions.get(pending.transactionId)!;
    while (!transaction.hasExhaustedReferenceRetries()) {
      transaction.markPendingReference(store.wallets.get(walletId)!.balance, new Date(0));
    }

    await service.retryPendingReferences();

    expect(transaction.status).toBe(Status.Rejected);
    expect(transaction.failureCode).toBe(FailureCode.ReferenceNotFound);
    expect(store.eventTypes().at(-1)).toBe("WagerTransactionRejected");
  });
});

describe("wallet checks", () => {
  test("currency mismatch is a recorded rejection", async () => {
    const result = await service.submit(
      { ...request("bet-usd", Kind.Bet, "1.00"), money: { amount: "1.00", currency: "USD" } },
      "key-usd",
      "test",
    );
    expect(result).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.CurrencyMismatch, balance: { currency: "BRL" } });
  });

  test("another player's wallet is a recorded rejection", async () => {
    const result = await service.submit({ ...request("bet-x", Kind.Bet, "1.00"), playerId: randomUUID() }, "key-x", "test");
    expect(result.failureCode).toBe(FailureCode.WalletPlayerMismatch);
  });

  test("unknown wallet is not found", async () => {
    await expect(
      service.submit({ ...request("bet-x", Kind.Bet, "1.00"), walletId: randomUUID() }, "key-x", "test"),
    ).rejects.toMatchObject({ kind: "not_found", code: "WALLET_NOT_FOUND" });
  });
});

describe("idempotency", () => {
  test("the same request returns the original result, including the balance at that moment", async () => {
    const first = await submit("bet-1", Kind.Bet, "10.00");
    await submit("bet-2", Kind.Bet, "10.00");
    const replay = await submit("bet-1", Kind.Bet, "10.00");
    expect(replay).toEqual({ ...first, idempotentReplay: true });
    expect(replay.balance.amount).toBe("90.00");
    expect(balance()).toBe("80.00");
  });

  test("the same key with a different payload is a conflict, not a replay", async () => {
    await submit("bet-1", Kind.Bet, "10.00");
    await expect(service.submit(request("bet-1", Kind.Bet, "11.00"), "key-bet-1", "test")).rejects.toMatchObject({
      kind: "conflict",
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(balance()).toBe("90.00");
  });

  test("the same external id with another key is a conflict", async () => {
    await submit("bet-1", Kind.Bet, "10.00");
    await expect(service.submit(request("bet-1", Kind.Bet, "10.00"), "another-key", "test")).rejects.toMatchObject({
      code: "EXTERNAL_TRANSACTION_ID_CONFLICT",
    });
  });

  test("the key is required", async () => {
    await expect(service.submit(request("bet-1", Kind.Bet, "10.00"), " ", "test")).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
  });

  test("a redelivered queue message returns the original result", async () => {
    const inbox = { messageId: "msg-1", consumerName: "consumer" };
    const first = await service.submit(request("bet-1", Kind.Bet, "10.00"), "key-bet-1", "msg-1", inbox);
    const again = await service.submit(request("bet-1", Kind.Bet, "10.00"), "key-bet-1", "msg-1", inbox);
    expect(again).toEqual({ ...first, idempotentReplay: true });
    await expect(service.submit(request("bet-1", Kind.Bet, "12.00"), "key-bet-1", "msg-1", inbox)).rejects.toMatchObject({
      code: "INBOX_MESSAGE_ID_REUSED",
    });
    expect(balance()).toBe("90.00");
  });
});
