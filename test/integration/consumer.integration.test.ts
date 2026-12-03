import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import type { WageringService } from "../../src/application/wagering.service";
import { CONSUMER_NAME, WagerConsumerService } from "../../src/infrastructure/messaging/wager-consumer.service";
import { MetricsService } from "../../src/observability/metrics.service";
import {
  countRows,
  createTestQueues,
  describeWithDatabaseAndSqs,
  expectConsistent,
  keyOf,
  openWallet,
  queueSize,
  receive,
  sendWagerMessage,
  startApp,
  type TestApp,
  type TestQueues,
  waitUntil,
  wager,
} from "./support";

describeWithDatabaseAndSqs("SQS consumer", () => {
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

  const consumerWith = (wagering: WageringService = app.wagering) =>
    new WagerConsumerService(queues.sqs, wagering, new MetricsService());

  const processedCount = (externalTransactionId: string) =>
    countRows(app, "SELECT COUNT(*) FROM wager_transactions WHERE external_transaction_id = ? AND status = 'PROCESSED'", [
      externalTransactionId,
    ]);

  test("processes a message through the same use case as the API and acks after commit", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet);
    const messageId = await sendWagerMessage(queues, bet);

    const consumer = consumerWith();
    consumer.start();
    await waitUntil(async () => (await queueSize(queues, queues.config.wagerQueueUrl)) === 0);
    await consumer.stop();

    expect(await processedCount(bet.externalTransactionId)).toBe(1);
    expect(
      await countRows(app, "SELECT COUNT(*) FROM inbox_messages WHERE consumer_name = ? AND message_id = ? AND processed_at IS NOT NULL", [
        CONSUMER_NAME,
        messageId,
      ]),
    ).toBe(1);
    await expectConsistent(app, wallet.walletId, "90.00");
  });

  test("a redelivered message does not debit twice", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet);
    const messageId = randomUUID();
    await sendWagerMessage(queues, bet, messageId);
    await sendWagerMessage(queues, bet, messageId);

    const consumer = consumerWith();
    consumer.start();
    await waitUntil(async () => (await queueSize(queues, queues.config.wagerQueueUrl)) === 0);
    await consumer.stop();

    expect(await processedCount(bet.externalTransactionId)).toBe(1);
    await expectConsistent(app, wallet.walletId, "90.00");
  });

  test("business rejections are acked, not retried", async () => {
    const wallet = await openWallet(app, "5.00");
    const bet = wager(wallet);
    await sendWagerMessage(queues, bet);

    const consumer = consumerWith();
    for (const message of await receive(queues, queues.config.wagerQueueUrl)) await consumer.handle(message);

    expect(await queueSize(queues, queues.config.wagerQueueUrl)).toBe(0);
    expect(await queueSize(queues, queues.config.deadLetterQueueUrl)).toBe(0);
    expect(await app.queries.getProviderTransaction(bet.providerId, bet.externalTransactionId)).toMatchObject({
      status: "REJECTED",
      failureCode: "INSUFFICIENT_FUNDS",
    });
  });

  test.each([
    ["broken JSON", "{not json", "INVALID_JSON"],
    ["an unknown message type", JSON.stringify({ messageId: "m", type: "Other", occurredAt: new Date().toISOString(), data: {} }), "INVALID_MESSAGE_SCHEMA"],
  ])("%s goes straight to the DLQ with the reason", async (_case, body, reason) => {
    await queues.sqs.client.send(
      new SendMessageCommand({
        QueueUrl: queues.config.wagerQueueUrl,
        MessageBody: body,
        MessageGroupId: "group",
        MessageDeduplicationId: randomUUID(),
      }),
    );

    const consumer = consumerWith();
    for (const message of await receive(queues, queues.config.wagerQueueUrl)) await consumer.handle(message);

    const deadLetters = await receive(queues, queues.config.deadLetterQueueUrl);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].Body).toBe(body);
    expect(deadLetters[0].MessageAttributes?.failureReason?.StringValue).toBe(reason);
    expect(await queueSize(queues, queues.config.wagerQueueUrl)).toBe(0);
  });

  test("an OPENING sent by a provider is refused and dead-lettered", async () => {
    const wallet = await openWallet(app);
    await sendWagerMessage(queues, { ...wager(wallet), kind: "OPENING" as never });

    const consumer = consumerWith();
    for (const message of await receive(queues, queues.config.wagerQueueUrl)) await consumer.handle(message);

    expect(await queueSize(queues, queues.config.deadLetterQueueUrl)).toBe(1);
    await expectConsistent(app, wallet.walletId, "100.00");
  });

  test("transient failures are retried with backoff and succeed later", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet);
    await sendWagerMessage(queues, bet);

    let calls = 0;
    const flaky = {
      submit: (...args: Parameters<WageringService["submit"]>) => {
        calls += 1;
        if (calls === 1) return Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));
        return app.wagering.submit(...args);
      },
    } as WageringService;

    const consumer = consumerWith(flaky);
    consumer.start();
    await waitUntil(async () => (await queueSize(queues, queues.config.wagerQueueUrl)) === 0);
    await consumer.stop();

    expect(calls).toBe(2);
    expect(await queueSize(queues, queues.config.deadLetterQueueUrl)).toBe(0);
    expect(await processedCount(bet.externalTransactionId)).toBe(1);
    await expectConsistent(app, wallet.walletId, "90.00");
  });

  test("a message that keeps failing goes to the DLQ after the receive limit", async () => {
    const wallet = await openWallet(app);
    await sendWagerMessage(queues, wager(wallet));
    const alwaysDown = { submit: () => Promise.reject(Object.assign(new Error("down"), { code: "ECONNREFUSED" })) } as unknown as WageringService;

    const consumer = consumerWith(alwaysDown);
    const [message] = await receive(queues, queues.config.wagerQueueUrl);
    await consumer.handle({ ...message, Attributes: { ...message.Attributes, ApproximateReceiveCount: "5" } });

    const deadLetters = await receive(queues, queues.config.deadLetterQueueUrl);
    expect(deadLetters[0].MessageAttributes?.failureReason?.StringValue).toBe("MAX_RECEIVES_EXCEEDED");
    expect(await queueSize(queues, queues.config.wagerQueueUrl)).toBe(0);
  });

  test("shutdown finishes the current message and stops polling", async () => {
    const wallet = await openWallet(app);
    const bet = wager(wallet);
    await sendWagerMessage(queues, bet);

    let started = false;
    const slow = {
      submit: async (...args: Parameters<WageringService["submit"]>) => {
        started = true;
        await Bun.sleep(700);
        return app.wagering.submit(...args);
      },
    } as WageringService;

    const consumer = consumerWith(slow);
    consumer.start();
    await waitUntil(async () => started);

    const stoppingAt = performance.now();
    await consumer.stop();
    const stopTook = performance.now() - stoppingAt;

    expect(stopTook).toBeGreaterThan(300);
    expect(stopTook).toBeLessThan(5000);
    expect(await processedCount(bet.externalTransactionId)).toBe(1);
    expect(await queueSize(queues, queues.config.wagerQueueUrl)).toBe(0);
  });

  test("stopping an idle consumer interrupts the long poll right away", async () => {
    const consumer = consumerWith();
    consumer.start();
    await Bun.sleep(500);

    const stoppingAt = performance.now();
    await consumer.stop();
    expect(performance.now() - stoppingAt).toBeLessThan(2000);
  });
});
