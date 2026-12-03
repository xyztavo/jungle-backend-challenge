import type { WagerRequest } from "../../../src/application/requests";
import { WageringService } from "../../../src/application/wagering.service";
import { DatabaseService } from "../../../src/infrastructure/database/database.service";
import { PostgresUnitOfWork } from "../../../src/infrastructure/database/postgres-unit-of-work";
import { MetricsService } from "../../../src/observability/metrics.service";

const requests = JSON.parse(Bun.argv[2] ?? "[]") as WagerRequest[];

const database = new DatabaseService();
await database.connect();
const metrics = new MetricsService();
const wagering = new WageringService(new PostgresUnitOfWork(database, metrics), metrics);

try {
  const results = await Promise.all(
    requests.map((request) => wagering.submit(request, `${request.providerId}:${request.externalTransactionId}`, `pid-${process.pid}`)),
  );
  console.log(`RESULT:${JSON.stringify(results)}`);
} finally {
  await database.close();
}
