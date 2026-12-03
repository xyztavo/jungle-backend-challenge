import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { DeleteMessageCommand } from "@aws-sdk/client-sqs";
import { runMigrations } from "../../src/infrastructure/database/migrate";
import { OutboxPublisherService } from "../../src/infrastructure/messaging/outbox-publisher.service";
import { SqsService } from "../../src/infrastructure/messaging/sqs.service";
import { MetricsService } from "../../src/observability/metrics.service";
import {
  countRows,
  createIsolatedDatabase,
  createTestQueues,
  describeWithDatabaseAndSqs,
  keyOf,
  openWallet,
  receive,
  runSql,
  startApp,
  type TestApp,
  type TestQueues,
  wager,
} from "./support";

describeWithDatabaseAndSqs("transactional outbox", () => {
  let isolated: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  let app: TestApp;
  let queues: TestQueues;

  beforeAll(async () => {
    isolated = await createIsolatedDatabase();
    await runMigrations("up", isolated.url);
    app = await startApp(isolated.url);
  });

  afterAll(async () => {
    await app?.close();
    await isolated?.drop();
  });

  beforeEach(async () => {
    queues = await createTestQueues();
    await runSql(app.database, "UPDATE outbox_messages SET published_at = now() WHERE published_at IS NULL");
  });

  afterEach(async () => {
    await queues?.close();
  });

  const publisher = (sqs: SqsService = queues.sqs) => new OutboxPublisherService(app.database, sqs, new MetricsService());

  async function writeSomeEvents(bets = 3): Promise<number> {
    const wallet = await openWallet(app);
    for (let i = 0; i < bets; i++) {
      const bet = wager(wallet);
      await app.wagering.submit(bet, keyOf(bet), "outbox-test");
    }
    return countRows(app, "SELECT COUNT(*) FROM outbox_messages WHERE published_at IS NULL", []);
  }

  async function drainEvents(): Promise<string[]> {
    const eventIds: string[] = [];
    for (let attempt = 0; attempt < 10; attempt++) {
      const messages = await receive(queues, queues.config.eventsQueueUrl, 1);
      if (messages.length === 0 && attempt > 1) break;
      for (const message of messages) {
        eventIds.push(JSON.parse(message.Body ?? "{}").eventId);
        await queues.sqs.client.send(
          new DeleteMessageCommand({ QueueUrl: queues.config.eventsQueueUrl, ReceiptHandle: message.ReceiptHandle }),
        );
      }
    }
    return eventIds;
  }

  test("two publishers on the same outbox publish every event exactly once", async () => {
    const pending = await writeSomeEvents(10);
    expect(pending).toBe(22);

    const [a, b] = [publisher(), publisher()];
    let published = 0;
    while (true) {
      const counts = await Promise.all([a.publishBatch(), b.publishBatch()]);
      if (counts[0] + counts[1] === 0) break;
      published += counts[0] + counts[1];
    }

    expect(published).toBe(pending);
    const delivered = await drainEvents();
    expect(delivered).toHaveLength(pending);
    expect(new Set(delivered).size).toBe(pending);
    expect(await countRows(app, "SELECT COUNT(*) FROM outbox_messages WHERE published_at IS NULL", [])).toBe(0);
  });

  test("another instance publishes the events once the dead one's lease expires", async () => {
    const pending = await writeSomeEvents(1);
    const dead = publisher();
    const claimed = await dead.claim();
    expect(claimed).toHaveLength(pending);

    const survivor = publisher();
    expect(await survivor.publishBatch()).toBe(0);

    await runSql(app.database, "UPDATE outbox_messages SET locked_until = now() - interval '1 second' WHERE published_at IS NULL");
    expect(await survivor.publishBatch()).toBe(pending);
    expect(await drainEvents()).toHaveLength(pending);
  });

  test("the queue drops an event published twice", async () => {
    await writeSomeEvents(1);
    const crashed = publisher();
    const [first] = await crashed.claim(1);
    await queues.sqs.publishEvents([{ eventId: first.id, aggregateId: first.aggregateId, payload: first.payload }]);

    await runSql(app.database, "UPDATE outbox_messages SET locked_until = NULL WHERE id = ?", [first.id]);
    while ((await publisher().publishBatch()) > 0);

    const delivered = await drainEvents();
    expect(delivered.filter((eventId) => eventId === first.id)).toHaveLength(1);
  });

  test("a failed publication is retried later with backoff", async () => {
    await writeSomeEvents(1);
    const broken = new SqsService({ ...queues.config, eventsQueueUrl: `${queues.config.eventsQueueUrl}-missing` });
    try {
      await publisher(broken).publishBatch();
    } finally {
      broken.onApplicationShutdown();
    }

    const rows = await runSql<{ attempts: number; due_in_seconds: string }>(
      app.database,
      `SELECT attempts, EXTRACT(EPOCH FROM next_attempt_at - now()) AS due_in_seconds
       FROM outbox_messages WHERE published_at IS NULL`,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => Number(row.attempts) === 1 && Number(row.due_in_seconds) > 0)).toBe(true);
    expect(await publisher().publishBatch()).toBe(0);
  });

  test("a rolled back transaction leaves no event", async () => {
    const wallet = await openWallet(app, "5.00");
    const before = await countRows(app, "SELECT COUNT(*) FROM outbox_messages", []);
    const bet = wager(wallet, { walletId: crypto.randomUUID() });
    await expect(app.wagering.submit(bet, keyOf(bet), "rollback")).rejects.toMatchObject({ code: "WALLET_NOT_FOUND" });
    expect(await countRows(app, "SELECT COUNT(*) FROM outbox_messages", [])).toBe(before);
  });
});
