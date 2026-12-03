import { setTimeout as sleep } from "node:timers/promises";
import { Injectable, type OnModuleDestroy, type OnApplicationBootstrap } from "@nestjs/common";
import type { OutboxMessage } from "../../domain/outbox-message";
import { describeError, logger } from "../../observability/logger";
import { Metric, MetricsService } from "../../observability/metrics.service";
import { inSpan } from "../../observability/tracing";
import { DatabaseService } from "../database/database.service";
import { OutboxStore } from "../database/repositories/outbox.repository";
import { type PublishableEvent, SqsService } from "./sqs.service";
import { workersEnabled } from "./workers-enabled";

const BATCH_SIZE = 100;
const LEASE_SECONDS = 60;
const IDLE_DELAY_MS = 500;
const ERROR_DELAY_MS = 1500;

@Injectable()
export class OutboxPublisherService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly outbox: OutboxStore;
  private running = false;
  private loop?: Promise<void>;

  constructor(
    database: DatabaseService,
    private readonly sqs: SqsService,
    private readonly metrics: MetricsService,
  ) {
    this.outbox = new OutboxStore(database);
  }

  onApplicationBootstrap(): void {
    if (workersEnabled()) this.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  start(): void {
    this.running = true;
    this.loop = this.publishContinuously();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  async claim(limit = BATCH_SIZE): Promise<OutboxMessage[]> {
    return this.outbox.claimDue(limit, LEASE_SECONDS);
  }

  async publishBatch(): Promise<number> {
    const messages = await this.claim();
    if (messages.length > 0) {
      await inSpan("outbox.publish", { "messaging.batch.message_count": messages.length }, () => this.publish(messages));
    }
    this.metrics.setGauge(Metric.outboxLag, await this.outbox.lagSeconds());
    return messages.length;
  }

  private async publishContinuously(): Promise<void> {
    while (this.running) {
      try {
        const claimed = await this.publishBatch();
        if (claimed === 0) await sleep(IDLE_DELAY_MS);
      } catch (error) {
        logger.error("outbox_batch_failed", describeError(error));
        await sleep(ERROR_DELAY_MS);
      }
    }
  }

  private async publish(messages: OutboxMessage[]): Promise<void> {
    const now = new Date();
    const failedEventIds = await this.sqs.publishEvents(messages.map(toPublishableEvent));
    const published = messages.filter((message) => !failedEventIds.has(message.id));
    const failed = messages.filter((message) => failedEventIds.has(message.id));

    published.forEach((message) => message.markPublished(now));
    await this.outbox.savePublished(published.map((message) => message.id), now);
    this.metrics.increment(Metric.outboxPublished, {}, published.length);

    for (const message of failed) {
      message.scheduleRetry(now);
      await this.outbox.save(message);
      this.metrics.increment(Metric.retries, { operation: "outbox" });
    }
  }
}

function toPublishableEvent(message: OutboxMessage): PublishableEvent {
  return { eventId: message.id, aggregateId: message.aggregateId, payload: message.payload };
}
