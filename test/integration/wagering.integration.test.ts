import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Repositories } from "../../src/application/ports";
import { UnitOfWork } from "../../src/application/ports";
import { WageringService } from "../../src/application/wagering.service";
import { FailureCode } from "../../src/domain/failure-code";
import { WagerTransactionKind as Kind, WagerTransactionStatus as Status } from "../../src/domain/wager-transaction";
import { PostgresUnitOfWork } from "../../src/infrastructure/database/postgres-unit-of-work";
import {
  countRows,
  describeWithDatabase,
  expectConsistent,
  keyOf,
  openWallet,
  runSql,
  startApp,
  type TestApp,
  wager,
} from "./support";

describeWithDatabase("wagering rules on PostgreSQL", () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  const submit = (request: ReturnType<typeof wager>) => app.wagering.submit(request, keyOf(request), "test");

  test("creating a wallet writes the OPENING transaction, its ledger entry and two events", async () => {
    const wallet = await openWallet(app, "1000.00");

    expect(await app.queries.getWallet(wallet.walletId)).toMatchObject({ balance: { amount: "1000.00" }, version: 1 });
    expect(
      await countRows(app, "SELECT COUNT(*) FROM wager_transactions WHERE wallet_id = ? AND kind = 'OPENING'", [wallet.walletId]),
    ).toBe(1);
    expect(await countRows(app, "SELECT COUNT(*) FROM outbox_messages WHERE payload->'data'->>'walletId' = ?", [wallet.walletId])).toBe(2);
    await expectConsistent(app, wallet.walletId, "1000.00");

    await expect(
      app.wagering.createWallet({ playerId: wallet.playerId, initialBalance: { amount: "1.00", currency: "BRL" } }, "test"),
    ).rejects.toMatchObject({ code: "WALLET_ALREADY_EXISTS" });
  });

  test("BET, WIN and LOSS move the balance as expected", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet, { money: { amount: "25.00", currency: "BRL" } });

    expect(await submit(bet)).toMatchObject({ status: Status.Processed, balance: { amount: "75.00" } });
    expect(
      await submit(wager(wallet, { kind: Kind.Win, money: { amount: "60.00", currency: "BRL" }, referenceExternalTransactionId: bet.externalTransactionId })),
    ).toMatchObject({ balance: { amount: "135.00" } });
    expect(await submit(wager(wallet, { kind: Kind.Loss, referenceExternalTransactionId: bet.externalTransactionId }))).toMatchObject({
      status: Status.Processed,
      balance: { amount: "135.00" },
    });

    expect(await app.queries.getWallet(wallet.walletId)).toMatchObject({ version: 3 });
    expect(await countRows(app, "SELECT COUNT(*) FROM wallet_ledger_entries WHERE wallet_id = ?", [wallet.walletId])).toBe(3);
    await expectConsistent(app, wallet.walletId, "135.00");
  });

  test("a BET is reversed once, by REFUND or ROLLBACK, never both", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet, { money: { amount: "25.00", currency: "BRL" } });
    await submit(bet);
    const reversal = (kind: Kind.Refund | Kind.Rollback) =>
      wager(wallet, { kind, money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });

    expect(await submit(reversal(Kind.Refund))).toMatchObject({ status: Status.Processed, balance: { amount: "100.00" } });
    expect(await submit(reversal(Kind.Refund))).toMatchObject({ failureCode: FailureCode.ReferenceAlreadyReversed });
    expect(await submit(reversal(Kind.Rollback))).toMatchObject({ failureCode: FailureCode.ReferenceAlreadyReversed });
    await expectConsistent(app, wallet.walletId, "100.00");
  });

  test("concurrent reversals of the same BET credit only once", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet, { money: { amount: "25.00", currency: "BRL" } });
    await submit(bet);

    const results = await Promise.all(
      ([Kind.Refund, Kind.Rollback, Kind.Refund, Kind.Rollback] as const).map((kind) =>
        submit(wager(wallet, { kind, money: bet.money, referenceExternalTransactionId: bet.externalTransactionId })),
      ),
    );
    expect(results.filter((result) => result.status === Status.Processed)).toHaveLength(1);
    await expectConsistent(app, wallet.walletId, "100.00");
  });

  test("ROLLBACK of a WIN that would overdraw is rejected with REVERSAL_WOULD_OVERDRAW", async () => {
    const wallet = await openWallet(app);
    const win = wager(wallet, { kind: Kind.Win, money: { amount: "50.00", currency: "BRL" } });
    await submit(win);
    await submit(wager(wallet, { money: { amount: "140.00", currency: "BRL" } }));

    const rollback = await submit(
      wager(wallet, { kind: Kind.Rollback, money: win.money, referenceExternalTransactionId: win.externalTransactionId }),
    );
    expect(rollback).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.ReversalWouldOverdraw });
    expect(await app.queries.getTransaction(rollback.transactionId)).toMatchObject({ status: "REJECTED", failureCode: "REVERSAL_WOULD_OVERDRAW" });
    await expectConsistent(app, wallet.walletId, "10.00");
  });

  test("currency mismatch is recorded as a rejection", async () => {
    const wallet = await openWallet(app);
    const result = await submit(wager(wallet, { money: { amount: "1.00", currency: "USD" } }));
    expect(result).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.CurrencyMismatch, balance: { currency: "BRL" } });
    await expectConsistent(app, wallet.walletId, "100.00");
  });

  test("ROLLBACK delivered before its BET waits and is applied once the BET arrives", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet);
    const rollback = wager(wallet, { kind: Kind.Rollback, money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });

    const pending = await submit(rollback);
    expect(pending.status).toBe(Status.PendingReference);
    expect(await submit(rollback)).toMatchObject({ status: Status.PendingReference, idempotentReplay: true });

    await submit(bet);
    await app.wagering.retryPendingReferences();

    expect(await app.queries.getTransaction(pending.transactionId)).toMatchObject({ status: "PROCESSED" });
    expect(await submit(rollback)).toMatchObject({ status: Status.Processed, idempotentReplay: true });
    await expectConsistent(app, wallet.walletId, "100.00");
  });

  test("a reference that never arrives is rejected after the retry limit and an event is published", async () => {
    const wallet = await openWallet(app);
    const refund = wager(wallet, { kind: Kind.Refund, referenceExternalTransactionId: "never-arrives" });
    const pending = await submit(refund);

    await runSql(app.database, "UPDATE wager_transactions SET attempts = 12, next_attempt_at = now() WHERE id = ?", [pending.transactionId]);
    await app.wagering.retryPendingReferences();

    expect(await app.queries.getTransaction(pending.transactionId)).toMatchObject({
      status: "REJECTED",
      failureCode: FailureCode.ReferenceNotFound,
    });
    const events = await runSql<{ event_type: string }>(
      app.database,
      "SELECT event_type FROM outbox_messages WHERE aggregate_id = ? ORDER BY occurred_at",
      [pending.transactionId],
    );
    expect(events.map((event) => event.event_type)).toEqual(["WagerTransactionPendingReference", "WagerTransactionRejected"]);
  });

  test("replays return the balance seen at the time, not the current one", async () => {
    const wallet = await openWallet(app);
    const first = wager(wallet);
    await submit(first);
    await submit(wager(wallet));

    expect(await submit(first)).toMatchObject({ idempotentReplay: true, balance: { amount: "90.00" } });
    await expect(app.wagering.submit({ ...first, money: { amount: "11.00", currency: "BRL" } }, keyOf(first), "test")).rejects.toMatchObject(
      { code: "IDEMPOTENCY_KEY_REUSED" },
    );
    expect(await app.queries.getProviderTransaction(first.providerId, first.externalTransactionId)).toMatchObject({
      status: "PROCESSED",
      balance: { amount: "90.00" },
    });
  });

  test("a failure halfway through writes nothing", async () => {
    const wallet = await openWallet(app);
    const brokenOutbox = new (class extends UnitOfWork {
      private readonly real = new PostgresUnitOfWork(app.database, app.metrics);
      run<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
        return this.real.run((repositories) =>
          work({ ...repositories, outbox: { add: async () => Promise.reject(new Error("outbox is down")) } }),
        );
      }
    })();
    const service = new WageringService(brokenOutbox, app.metrics);
    const request = wager(wallet);

    await expect(
      service.submit(request, keyOf(request), "test", { messageId: "atomicity-message", consumerName: "atomicity" }),
    ).rejects.toThrow("outbox is down");

    expect(await app.queries.getWallet(wallet.walletId)).toMatchObject({ balance: { amount: "100.00" }, version: 1 });
    expect(await countRows(app, "SELECT COUNT(*) FROM wager_transactions WHERE idempotency_key = ?", [keyOf(request)])).toBe(0);
    expect(await countRows(app, "SELECT COUNT(*) FROM wallet_ledger_entries WHERE wallet_id = ?", [wallet.walletId])).toBe(1);
    expect(await countRows(app, "SELECT COUNT(*) FROM inbox_messages WHERE consumer_name = 'atomicity'", [])).toBe(0);
    await expectConsistent(app, wallet.walletId, "100.00");
  });

  test("reconciliation flags a divergence instead of fixing it", async () => {
    const wallet = await openWallet(app);
    await app.database.transactional(async (em) => {
      await em.execute("SET LOCAL session_replication_role = replica");
      await em.execute("UPDATE wallets SET balance = balance + 5 WHERE id = ?", [wallet.walletId]);
    });

    const report = await app.queries.reconcile(wallet.walletId);
    expect(report).toMatchObject({
      consistent: false,
      storedBalance: { amount: "105.00" },
      calculatedBalance: { amount: "100.00" },
      difference: { amount: "5.00" },
      checkedEntries: 1,
    });
    expect(app.metrics.counterValue("wallet_reconciliation_mismatches_total")).toBeGreaterThan(0);
    expect((await app.queries.getWallet(wallet.walletId)).balance.amount).toBe("105.00");
  });

  test("ledger pages with a stable opaque cursor", async () => {
    const wallet = await openWallet(app);
    for (let i = 0; i < 5; i++) await submit(wager(wallet, { money: { amount: "1.00", currency: "BRL" } }));

    const first = await app.queries.getLedger(wallet.walletId, undefined, 4);
    const second = await app.queries.getLedger(wallet.walletId, first.nextCursor, 4);
    expect(first.entries).toHaveLength(4);
    expect(second.entries).toHaveLength(2);
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...first.entries, ...second.entries].map((entry) => entry.id)).size).toBe(6);
    expect(first.entries[0].balanceAfter.amount).toBe("95.00");
    await expect(app.queries.getLedger(wallet.walletId, "garbage", 4)).rejects.toMatchObject({ code: "INVALID_CURSOR" });
  });
});
