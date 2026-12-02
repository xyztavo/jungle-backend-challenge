import { Inject, Injectable, type OnApplicationShutdown, Optional } from "@nestjs/common";
import { GetQueueAttributesCommand, SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import { describeError, logger } from "../../observability/logger";

export interface SqsConfig {
  endpoint?: string;
  region: string;
  wagerQueueUrl: string;
  deadLetterQueueUrl: string;
  eventsQueueUrl: string;
  visibilityTimeoutSeconds: number;
}

export interface PublishableEvent {
  eventId: string;
  aggregateId: string;
  payload: Readonly<Record<string, unknown>>;
}

export const SQS_CONFIG = Symbol("SQS_CONFIG");

const LOCAL_QUEUES = "http://localhost:4566/000000000000";
const MAX_MESSAGES_PER_BATCH = 10;

export function sqsConfigFromEnv(): SqsConfig {
  return {
    endpoint: process.env.SQS_ENDPOINT,
    region: process.env.AWS_REGION ?? "us-east-1",
    wagerQueueUrl: process.env.WAGER_QUEUE_URL ?? `${LOCAL_QUEUES}/wager-transactions.fifo`,
    deadLetterQueueUrl: process.env.WAGER_DLQ_URL ?? `${LOCAL_QUEUES}/wager-transactions-dlq.fifo`,
    eventsQueueUrl: process.env.WAGER_EVENTS_QUEUE_URL ?? `${LOCAL_QUEUES}/wager-events.fifo`,
    visibilityTimeoutSeconds: Number(process.env.SQS_VISIBILITY_TIMEOUT_SECONDS ?? 60),
  };
}

@Injectable()
export class SqsService implements OnApplicationShutdown {
  readonly client: SQSClient;
  readonly config: SqsConfig;

  constructor(@Optional() @Inject(SQS_CONFIG) config?: SqsConfig) {
    this.config = config ?? sqsConfigFromEnv();
    this.client = new SQSClient({
      region: this.config.region,
      endpoint: this.config.endpoint,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "test",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "test",
      },
    });
  }

  async ready(): Promise<void> {
    await this.client.send(new GetQueueAttributesCommand({ QueueUrl: this.config.wagerQueueUrl, AttributeNames: ["QueueArn"] }));
  }

  async publishEvents(events: PublishableEvent[]): Promise<Set<string>> {
    const failedEventIds = new Set<string>();
    for (const batch of chunk(events, MAX_MESSAGES_PER_BATCH)) {
      for (const eventId of await this.publishBatch(batch)) failedEventIds.add(eventId);
    }
    return failedEventIds;
  }

  onApplicationShutdown(): void {
    this.client.destroy();
  }

  private async publishBatch(batch: PublishableEvent[]): Promise<string[]> {
    try {
      const response = await this.client.send(
        new SendMessageBatchCommand({
          QueueUrl: this.config.eventsQueueUrl,
          Entries: batch.map((event, index) => ({
            Id: String(index),
            MessageBody: JSON.stringify(event.payload),
            MessageGroupId: event.aggregateId,
            MessageDeduplicationId: event.eventId,
          })),
        }),
      );
      return (response.Failed ?? []).map((failure) => batch[Number(failure.Id)].eventId);
    } catch (error) {
      logger.warn("sqs_batch_publish_failed", { events: batch.length, ...describeError(error) });
      return batch.map((event) => event.eventId);
    }
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}
