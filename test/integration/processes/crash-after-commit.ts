import { ReceiveMessageCommand } from "@aws-sdk/client-sqs";
import { wagerQueueMessageSchema } from "../../../src/application/requests";
import { WageringService } from "../../../src/application/wagering.service";
import { DatabaseService } from "../../../src/infrastructure/database/database.service";
import { PostgresUnitOfWork } from "../../../src/infrastructure/database/postgres-unit-of-work";
import { SqsService } from "../../../src/infrastructure/messaging/sqs.service";
import { CONSUMER_NAME } from "../../../src/infrastructure/messaging/wager-consumer.service";
import { MetricsService } from "../../../src/observability/metrics.service";

const database = new DatabaseService();
await database.connect();
const metrics = new MetricsService();
const wagering = new WageringService(new PostgresUnitOfWork(database, metrics), metrics);
const sqs = new SqsService();

const { Messages = [] } = await sqs.client.send(
  new ReceiveMessageCommand({
    QueueUrl: sqs.config.wagerQueueUrl,
    MaxNumberOfMessages: 1,
    WaitTimeSeconds: 5,
    VisibilityTimeout: sqs.config.visibilityTimeoutSeconds,
  }),
);

const queued = wagerQueueMessageSchema.parse(JSON.parse(Messages[0]?.Body ?? ""));
const { idempotencyKey, ...request } = queued.data;
await wagering.submit(request, idempotencyKey, queued.messageId, { messageId: queued.messageId, consumerName: CONSUMER_NAME });

console.log("COMMITTED");
process.kill(process.pid, "SIGKILL");
