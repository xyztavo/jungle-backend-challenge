import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { WagerTransactionKind as Kind } from "../../src/domain/wager-transaction";
import { WagerConsumerService } from "../../src/infrastructure/messaging/wager-consumer.service";
import { MetricsService } from "../../src/observability/metrics.service";
import {
  countRows,
  createTestQueues,
  databaseUrl,
  describeWithDatabaseAndSqs,
  expectConsistent,
  openWallet,
  queueEnvConfig,
  queueSize,
  runProcess,
  sendWagerMessage,
  startApp,
  type TestApp,
  type TestQueues,
  waitUntil,
  wager,
} from "./support";

describeWithDatabaseAndSqs("crash recovery and restarts", () => {
  let app: TestApp;
  let queues: TestQueues;

  beforeAll(async () => {
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    queues = await createTestQueues(2);
  });

  afterEach(async () => {
    await queues?.close();
  });

  test("a worker killed after the commit and before the ack does not apply the message twice", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet);
    await sendWagerMessage(queues, bet);

    const crashed = await runProcess("test/integration/processes/crash-after-commit.ts", [], queueEnvConfig(queues.config));
    expect(crashed.stdout).toContain("COMMITTED");
    expect(crashed.exitCode).not.toBe(0);
    expect(await queueSize(queues, queues.config.wagerQueueUrl)).toBe(1);

    const restarted = await startApp();
    const consumer = new WagerConsumerService(queues.sqs, restarted.wagering, new MetricsService());
    consumer.start();
    await waitUntil(async () => (await queueSize(queues, queues.config.wagerQueueUrl)) === 0);
    await consumer.stop();
    await restarted.close();

    expect(
      await countRows(app, "SELECT COUNT(*) FROM wallet_ledger_entries l JOIN wager_transactions t ON t.id = l.transaction_id WHERE t.external_transaction_id = ?", [
        bet.externalTransactionId,
      ]),
    ).toBe(1);
    await expectConsistent(app, wallet.walletId, "90.00");
  });

  test("killing one of three consumers neither loses nor repeats operations", async () => {
    const wallets = await Promise.all(Array.from({ length: 3 }, () => openWallet(app)));
    const operations = wallets.flatMap((wallet) =>
      Array.from({ length: 20 }, (_, index) =>
        index % 2 === 0
          ? wager(wallet, { money: { amount: "5.00", currency: "BRL" } })
          : wager(wallet, { kind: Kind.Win, money: { amount: "3.00", currency: "BRL" } }),
      ),
    );
    for (const operation of operations) {
      const messageId = crypto.randomUUID();
      await sendWagerMessage(queues, operation, messageId);
      await sendWagerMessage(queues, operation, messageId);
    }

    const env = { ...process.env, DATABASE_URL: databaseUrl, ...queueEnvConfig(queues.config) };
    const instances: Subprocess[] = Array.from({ length: 3 }, () =>
      Bun.spawn(["bun", "test/integration/processes/consumer-instance.ts"], { env, stdout: "ignore", stderr: "inherit" }),
    );

    const externalIds = operations.map((operation) => operation.externalTransactionId);
    const decided = () =>
      countRows(app, `SELECT COUNT(*) FROM wager_transactions WHERE external_transaction_id IN (${externalIds.map(() => "?").join(",")})`, externalIds);

    await waitUntil(async () => (await decided()) >= 10, 30_000, 20);
    instances[0].kill("SIGKILL");

    await waitUntil(async () => (await queueSize(queues, queues.config.wagerQueueUrl)) === 0, 60_000, 200);
    for (const survivor of instances.slice(1)) survivor.kill("SIGTERM");
    const exitCodes = await Promise.all(instances.map((instance) => instance.exited));

    expect(exitCodes.slice(1)).toEqual([0, 0]);
    expect(await decided()).toBe(operations.length);
    expect(
      await countRows(
        app,
        `SELECT COUNT(*) FROM wallet_ledger_entries l JOIN wager_transactions t ON t.id = l.transaction_id
         WHERE t.external_transaction_id IN (${externalIds.map(() => "?").join(",")})`,
        externalIds,
      ),
    ).toBe(operations.length);
    for (const wallet of wallets) await expectConsistent(app, wallet.walletId, "80.00");
  });
});
