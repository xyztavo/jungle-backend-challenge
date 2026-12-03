import { afterAll, beforeAll, expect, test } from "bun:test";
import type { WagerResult } from "../../src/application/wagering.service";
import { FailureCode } from "../../src/domain/failure-code";
import { WagerTransactionKind as Kind, WagerTransactionStatus as Status } from "../../src/domain/wager-transaction";
import {
  countRows,
  describeWithDatabase,
  expectConsistent,
  keyOf,
  openWallet,
  runProcess,
  runSql,
  startApp,
  type TestApp,
  wager,
} from "./support";

describeWithDatabase("concurrency with real parallelism", () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  const debits = (walletId: string) =>
    countRows(app, "SELECT COUNT(*) FROM wallet_ledger_entries WHERE wallet_id = ? AND direction = 'DEBIT'", [walletId]);

  test("the same BET sent 50 times in parallel debits once", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet);

    const results = await Promise.all(Array.from({ length: 50 }, () => app.wagering.submit(bet, keyOf(bet), "same-bet")));

    expect(new Set(results.map((result) => result.transactionId)).size).toBe(1);
    expect(results.filter((result) => !result.idempotentReplay)).toHaveLength(1);
    expect(results.every((result) => result.balance.amount === "90.00")).toBe(true);
    expect(await debits(wallet.walletId)).toBe(1);
    await expectConsistent(app, wallet.walletId, "90.00");
  });

  test("two 80.00 bets on a 100.00 wallet: exactly one wins", async () => {
    const wallet = await openWallet(app, "100.00");
    const bets = [wager(wallet, { money: { amount: "80.00", currency: "BRL" } }), wager(wallet, { money: { amount: "80.00", currency: "BRL" } })];

    const results = await Promise.all(bets.map((bet) => app.wagering.submit(bet, keyOf(bet), "race")));
    const retries = await Promise.all(bets.map((bet) => app.wagering.submit(bet, keyOf(bet), "race-retry")));

    expect(results.filter((result) => result.status === Status.Processed)).toHaveLength(1);
    expect(results.filter((result) => result.failureCode === FailureCode.InsufficientFunds)).toHaveLength(1);
    expect(retries.map((result) => result.status).sort()).toEqual(results.map((result) => result.status).sort());
    expect(await debits(wallet.walletId)).toBe(1);
    await expectConsistent(app, wallet.walletId, "20.00");
  });

  test("a hot wallet with 40 competing bets never goes negative", async () => {
    const wallet = await openWallet(app, "100.00");
    const results = await Promise.all(
      Array.from({ length: 40 }, () => {
        const bet = wager(wallet, { money: { amount: "7.00", currency: "BRL" } });
        return app.wagering.submit(bet, keyOf(bet), "hot-wallet");
      }),
    );

    expect(results.filter((result) => result.status === Status.Processed)).toHaveLength(14);
    expect(await debits(wallet.walletId)).toBe(14);
    expect(await app.queries.getWallet(wallet.walletId)).toMatchObject({ version: 15 });
    await expectConsistent(app, wallet.walletId, "2.00");
  });

  test("different wallets are processed in parallel without blocking each other", async () => {
    const wallets = await Promise.all(Array.from({ length: 10 }, () => openWallet(app)));
    const slowWallet = wallets[0];

    const holdLock = app.database.transactional(async (em) => {
      await em.execute("SELECT id FROM wallets WHERE id = ? FOR UPDATE", [slowWallet.walletId]);
      await Bun.sleep(1500);
    });
    await Bun.sleep(100);

    const startedAt = performance.now();
    const results = await Promise.all(
      wallets.slice(1).map((wallet) => {
        const bet = wager(wallet);
        return app.wagering.submit(bet, keyOf(bet), "parallel");
      }),
    );
    const elapsed = performance.now() - startedAt;
    await holdLock;

    expect(results.every((result) => result.status === Status.Processed)).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    for (const wallet of wallets.slice(1)) await expectConsistent(app, wallet.walletId, "90.00");
  });

  test("three separate processes competing for one wallet", async () => {
    const wallet = await openWallet(app, "100.00");
    const perProcess = Array.from({ length: 3 }, () =>
      Array.from({ length: 5 }, () => wager(wallet, { money: { amount: "15.00", currency: "BRL" } })),
    );

    const outputs = await Promise.all(
      perProcess.map((requests) => runProcess("test/integration/processes/submit-wager.ts", [JSON.stringify(requests)])),
    );

    const results = outputs.flatMap(({ exitCode, stdout, stderr }) => {
      expect(exitCode, stderr).toBe(0);
      const line = stdout.split("\n").find((output) => output.startsWith("RESULT:")) ?? "RESULT:[]";
      return JSON.parse(line.slice("RESULT:".length)) as WagerResult[];
    });

    expect(results).toHaveLength(15);
    expect(results.filter((result) => result.status === Status.Processed)).toHaveLength(6);
    expect(results.filter((result) => result.failureCode === FailureCode.InsufficientFunds)).toHaveLength(9);
    expect(await debits(wallet.walletId)).toBe(6);
    await expectConsistent(app, wallet.walletId, "10.00");
  });

  test("two instances retrying the same pending reference apply it once", async () => {
    const other = await startApp();
    try {
      const wallet = await openWallet(app);
      const bet = wager(wallet);
      const refund = wager(wallet, { kind: Kind.Refund, money: bet.money, referenceExternalTransactionId: bet.externalTransactionId });

      const pending = await app.wagering.submit(refund, keyOf(refund), "pending");
      await app.wagering.submit(bet, keyOf(bet), "bet");
      await runSql(app.database, "UPDATE wager_transactions SET next_attempt_at = now() WHERE id = ?", [pending.transactionId]);

      await Promise.all([app.wagering.retryPendingReferences(), other.wagering.retryPendingReferences()]);

      expect(await app.queries.getTransaction(pending.transactionId)).toMatchObject({ status: "PROCESSED" });
      expect(await countRows(app, "SELECT COUNT(*) FROM wallet_ledger_entries WHERE transaction_id = ?", [pending.transactionId])).toBe(1);
      await expectConsistent(app, wallet.walletId, "100.00");
    } finally {
      await other.close();
    }
  });
});
