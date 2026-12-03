import { randomUUID } from "node:crypto";
import os from "node:os";
import type { WagerRequest } from "../../src/application/requests";
import { WagerTransactionKind } from "../../src/domain/wager-transaction";
import { runMigrations } from "../../src/infrastructure/database/migrate";
import { OutboxPublisherService } from "../../src/infrastructure/messaging/outbox-publisher.service";
import { Metric } from "../../src/observability/metrics.service";
import { createIsolatedDatabase, createTestQueues, keyOf, runSql, startApp, type TestWallet } from "../integration/support";

const TOTAL_REQUESTS = Number(process.env.LOAD_REQUESTS ?? 5000);
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 64);
const WALLETS = Number(process.env.LOAD_WALLETS ?? 200);
const HOT_WALLET_SHARE = 0.15;
const REPLAY_SHARE = 0.05;

if (!process.env.TEST_DATABASE_URL || !process.env.TEST_SQS_ENDPOINT) {
  console.error("Set TEST_DATABASE_URL and TEST_SQS_ENDPOINT (see README)");
  process.exit(1);
}

const isolated = await createIsolatedDatabase();
await runMigrations("up", isolated.url);
process.env.DATABASE_POOL_SIZE ??= "20";
const app = await startApp(isolated.url);
const queues = await createTestQueues();
const publishers = [1, 2].map(() => new OutboxPublisherService(app.database, queues.sqs, app.metrics));

const wallets: TestWallet[] = [];
for (let i = 0; i < WALLETS; i++) {
  const playerId = randomUUID();
  const wallet = await app.wagering.createWallet({ playerId, initialBalance: { amount: "1000.00", currency: "BRL" } }, "load");
  wallets.push({ walletId: wallet.id, playerId });
}
const hotPlayerId = randomUUID();
const hot = await app.wagering.createWallet({ playerId: hotPlayerId, initialBalance: { amount: "100000.00", currency: "BRL" } }, "load");
const hotWallet: TestWallet = { walletId: hot.id, playerId: hotPlayerId };

const sent: WagerRequest[] = [];
function nextRequest(): WagerRequest {
  if (sent.length > 10 && Math.random() < REPLAY_SHARE) return sent[Math.floor(Math.random() * sent.length)];

  const wallet = Math.random() < HOT_WALLET_SHARE ? hotWallet : wallets[Math.floor(Math.random() * wallets.length)];
  const kind = Math.random() < 0.8 ? WagerTransactionKind.Bet : WagerTransactionKind.Win;
  const request: WagerRequest = {
    providerId: "load-provider",
    externalTransactionId: randomUUID(),
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: randomUUID(),
    gameId: "load-game",
    kind,
    money: { amount: `${1 + Math.floor(Math.random() * 9)}.${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`, currency: "BRL" },
  };
  sent.push(request);
  return request;
}

const latencies: number[] = [];
const hotLatencies: number[] = [];
const normalLatencies: number[] = [];
const statuses = new Map<string, number>();
let errors = 0;
let replays = 0;
let maxOutboxLag = 0;
let issued = 0;

publishers.forEach((publisher) => publisher.start());
const lagSampler = setInterval(async () => {
  const [row] = await runSql<{ lag: string | null }>(
    app.database,
    "SELECT EXTRACT(EPOCH FROM (now() - MIN(occurred_at))) AS lag FROM outbox_messages WHERE published_at IS NULL",
  );
  maxOutboxLag = Math.max(maxOutboxLag, Number(row?.lag ?? 0));
}, 200);

async function worker(): Promise<void> {
  while (issued < TOTAL_REQUESTS) {
    issued += 1;
    const request = nextRequest();
    const startedAt = performance.now();
    try {
      const result = await app.wagering.submit(request, keyOf(request), "load");
      if (result.idempotentReplay) replays += 1;
      const label = result.failureCode ?? result.status;
      statuses.set(label, (statuses.get(label) ?? 0) + 1);
    } catch {
      errors += 1;
    }
    const latency = performance.now() - startedAt;
    latencies.push(latency);
    (request.walletId === hotWallet.walletId ? hotLatencies : normalLatencies).push(latency);
  }
}

const startedAt = performance.now();
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
const elapsedSeconds = (performance.now() - startedAt) / 1000;

const drainStartedAt = performance.now();
while (true) {
  const [row] = await runSql<{ count: string }>(app.database, "SELECT COUNT(*) FROM outbox_messages WHERE published_at IS NULL");
  if (Number(row.count) === 0) break;
  await Bun.sleep(100);
}
const drainSeconds = (performance.now() - drainStartedAt) / 1000;
clearInterval(lagSampler);
await Promise.all(publishers.map((publisher) => publisher.stop()));

let inconsistent = 0;
for (const wallet of [...wallets, hotWallet]) {
  if (!(await app.queries.reconcile(wallet.walletId)).consistent) inconsistent += 1;
}
const [hotBalance] = await runSql<{ version: number }>(app.database, "SELECT version FROM wallets WHERE id = ?", [hotWallet.walletId]);

function percentiles(values: number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(1);
  return `${at(50)} / ${at(95)} / ${at(99)} ms`;
}

const report = `
## Resultado (${new Date().toISOString()})

| Item | Valor |
|---|---|
| Ambiente | ${os.cpus().length} CPUs (${os.cpus()[0]?.model.trim()}), ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB, Bun ${Bun.version}, PostgreSQL e LocalStack em Docker na mesma máquina |
| Requisições | ${TOTAL_REQUESTS} (concorrência ${CONCURRENCY}, pool de ${process.env.DATABASE_POOL_SIZE} conexões) |
| Carteiras | ${WALLETS} normais + 1 carteira quente com ${(HOT_WALLET_SHARE * 100).toFixed(0)}% do tráfego |
| Replays (mesma chave) | ${replays} |
| Duração | ${elapsedSeconds.toFixed(2)} s |
| Throughput | ${(TOTAL_REQUESTS / elapsedSeconds).toFixed(0)} req/s |
| Latência p50 / p95 / p99 (todas) | ${percentiles(latencies)} |
| Latência p50 / p95 / p99 (carteiras normais) | ${percentiles(normalLatencies)} |
| Latência p50 / p95 / p99 (carteira quente) | ${percentiles(hotLatencies)} |
| Latência máxima | ${Math.max(...latencies).toFixed(1)} ms |
| Taxa de erro | ${((errors / TOTAL_REQUESTS) * 100).toFixed(2)}% (${errors}) |
| Resultados | ${[...statuses].map(([status, count]) => `${status}: ${count}`).join(", ")} |
| Conflitos de lock (deadlock/timeout) | ${app.metrics.counterValue(Metric.lockConflicts)} |
| Outbox lag máximo durante a carga | ${maxOutboxLag.toFixed(2)} s |
| Tempo para esvaziar a outbox depois da carga | ${drainSeconds.toFixed(2)} s |
| Carteira quente: versão final | ${hotBalance.version} |
| Carteiras inconsistentes (saldo ≠ ledger) | ${inconsistent} de ${WALLETS + 1} |
`;
console.log(report);

await app.close();
await queues.close();
await isolated.drop();
process.exit(inconsistent === 0 && errors === 0 ? 0 : 1);
