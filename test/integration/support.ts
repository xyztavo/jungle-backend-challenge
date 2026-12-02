import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect } from "bun:test";
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
} from "@aws-sdk/client-sqs";
import type { WagerRequest } from "../../src/application/requests";
import { WageringService } from "../../src/application/wagering.service";
import { WagerTransactionKind } from "../../src/domain/wager-transaction";
import { DatabaseService } from "../../src/infrastructure/database/database.service";
import { runMigrations } from "../../src/infrastructure/database/migrate";
import { PostgresUnitOfWork } from "../../src/infrastructure/database/postgres-unit-of-work";
import { WalletQueryService } from "../../src/infrastructure/database/wallet-query.service";
import { type SqsConfig, SqsService } from "../../src/infrastructure/messaging/sqs.service";
import { MetricsService } from "../../src/observability/metrics.service";

export const databaseUrl = process.env.TEST_DATABASE_URL ?? "";
export const sqsEndpoint = process.env.TEST_SQS_ENDPOINT ?? "";

export const describeWithDatabase = databaseUrl ? describe : describe.skip;
export const describeWithDatabaseAndSqs = databaseUrl && sqsEndpoint ? describe : describe.skip;

let migrations: Promise<unknown> | undefined;

export async function runSql<T = Record<string, unknown>>(
  database: DatabaseService,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const rows = await database.entityManager().execute(sql, params);
  return rows as T[];
}

export interface TestApp {
  database: DatabaseService;
  metrics: MetricsService;
  wagering: WageringService;
  queries: WalletQueryService;
  close(): Promise<void>;
}

export async function startApp(url = databaseUrl): Promise<TestApp> {
  if (url === databaseUrl) {
    migrations ??= runMigrations("up", databaseUrl);
    await migrations;
  }
  const database = new DatabaseService();
  await database.connect(url);
  const metrics = new MetricsService();
  return {
    database,
    metrics,
    wagering: new WageringService(new PostgresUnitOfWork(database, metrics), metrics),
    queries: new WalletQueryService(database, metrics),
    close: () => database.close(),
  };
}

export async function createIsolatedDatabase(): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  const admin = new DatabaseService();
  await admin.connect(databaseUrl);
  await runSql(admin, `CREATE DATABASE ${name}`);
  await admin.close();

  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async drop() {
      const cleanup = new DatabaseService();
      await cleanup.connect(databaseUrl);
      await runSql(cleanup, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await cleanup.close();
    },
  };
}

export interface TestWallet {
  walletId: string;
  playerId: string;
}

export async function openWallet(app: TestApp, amount = "100.00"): Promise<TestWallet> {
  const playerId = randomUUID();
  const wallet = await app.wagering.createWallet({ playerId, initialBalance: { amount, currency: "BRL" } }, "test");
  return { walletId: wallet.id, playerId };
}

export function wager(wallet: TestWallet, overrides: Partial<WagerRequest> = {}): WagerRequest {
  return {
    providerId: "provider-a",
    externalTransactionId: `tx-${randomUUID()}`,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: "round-1",
    gameId: "fortune-chimp",
    kind: WagerTransactionKind.Bet,
    money: { amount: "10.00", currency: "BRL" },
    ...overrides,
  };
}

export function keyOf(request: WagerRequest): string {
  return `${request.providerId}:${request.externalTransactionId}`;
}

export async function expectConsistent(app: TestApp, walletId: string, expectedBalance?: string): Promise<void> {
  const report = await app.queries.reconcile(walletId);
  expect(report.consistent).toBe(true);
  expect(report.difference.amount).toBe("0.00");
  if (expectedBalance) expect(report.storedBalance.amount).toBe(expectedBalance);
}

export async function countRows(app: TestApp, sql: string, params: unknown[]): Promise<number> {
  const [row] = await runSql<{ count: string }>(app.database, sql, params);
  return Number(row.count);
}

export async function waitUntil(condition: () => Promise<boolean>, timeoutMs = 20_000, intervalMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(intervalMs);
  }
  throw new Error(`condition not met after ${timeoutMs}ms`);
}

export interface TestQueues {
  sqs: SqsService;
  config: SqsConfig;
  close(): Promise<void>;
}

export async function createTestQueues(visibilityTimeoutSeconds = 30): Promise<TestQueues> {
  const prefix = `test-${randomUUID().slice(0, 8)}`;
  const base = `${sqsEndpoint}/000000000000`;
  const config: SqsConfig = {
    endpoint: sqsEndpoint,
    region: "us-east-1",
    wagerQueueUrl: `${base}/${prefix}-wagers.fifo`,
    deadLetterQueueUrl: `${base}/${prefix}-dlq.fifo`,
    eventsQueueUrl: `${base}/${prefix}-events.fifo`,
    visibilityTimeoutSeconds,
  };
  const sqs = new SqsService(config);
  const fifo = { FifoQueue: "true", ContentBasedDeduplication: "false" };
  for (const url of [config.wagerQueueUrl, config.deadLetterQueueUrl, config.eventsQueueUrl]) {
    await sqs.client.send(new CreateQueueCommand({ QueueName: url.split("/").at(-1), Attributes: fifo }));
  }
  return {
    sqs,
    config,
    async close() {
      for (const url of [config.wagerQueueUrl, config.deadLetterQueueUrl, config.eventsQueueUrl]) {
        await sqs.client.send(new DeleteQueueCommand({ QueueUrl: url })).catch(() => undefined);
      }
      sqs.onApplicationShutdown();
    },
  };
}

export function queueEnvConfig(config: SqsConfig): Record<string, string> {
  return {
    SQS_ENDPOINT: sqsEndpoint,
    WAGER_QUEUE_URL: config.wagerQueueUrl,
    WAGER_DLQ_URL: config.deadLetterQueueUrl,
    WAGER_EVENTS_QUEUE_URL: config.eventsQueueUrl,
    SQS_VISIBILITY_TIMEOUT_SECONDS: String(config.visibilityTimeoutSeconds),
  };
}

export async function sendWagerMessage(
  queues: TestQueues,
  request: WagerRequest,
  messageId: string = randomUUID(),
): Promise<string> {
  await queues.sqs.client.send(
    new SendMessageCommand({
      QueueUrl: queues.config.wagerQueueUrl,
      MessageBody: JSON.stringify({
        messageId,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: { ...request, idempotencyKey: keyOf(request) },
      }),
      MessageGroupId: request.walletId,
      MessageDeduplicationId: randomUUID(),
    }),
  );
  return messageId;
}

export async function receive(queues: TestQueues, queueUrl: string, waitSeconds = 2): Promise<Message[]> {
  const response = await queues.sqs.client.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: waitSeconds,
      MessageSystemAttributeNames: ["ApproximateReceiveCount", "MessageGroupId"],
      MessageAttributeNames: ["All"],
    }),
  );
  return response.Messages ?? [];
}

export async function queueSize(queues: TestQueues, queueUrl: string): Promise<number> {
  const response = await queues.sqs.client.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"],
    }),
  );
  return (
    Number(response.Attributes?.ApproximateNumberOfMessages ?? 0) +
    Number(response.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0)
  );
}

export async function runProcess(
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["bun", script, ...args], {
    env: { ...process.env, DATABASE_URL: databaseUrl, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}
