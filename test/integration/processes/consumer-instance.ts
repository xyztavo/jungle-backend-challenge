import { WageringService } from "../../../src/application/wagering.service";
import { DatabaseService } from "../../../src/infrastructure/database/database.service";
import { PostgresUnitOfWork } from "../../../src/infrastructure/database/postgres-unit-of-work";
import { SqsService } from "../../../src/infrastructure/messaging/sqs.service";
import { WagerConsumerService } from "../../../src/infrastructure/messaging/wager-consumer.service";
import { MetricsService } from "../../../src/observability/metrics.service";

const database = new DatabaseService();
await database.connect();
const metrics = new MetricsService();
const sqs = new SqsService();
const consumer = new WagerConsumerService(sqs, new WageringService(new PostgresUnitOfWork(database, metrics), metrics), metrics);

process.on("SIGTERM", async () => {
  await consumer.stop();
  await database.close();
  sqs.onApplicationShutdown();
  process.exit(0);
});

consumer.start();
console.log("READY");
