import { setTimeout as sleep } from "node:timers/promises";
import { Injectable, type OnModuleDestroy, type OnApplicationBootstrap } from "@nestjs/common";
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
} from "@aws-sdk/client-sqs";
import { wagerQueueMessageSchema } from "../../application/requests";
import { WageringService } from "../../application/wagering.service";
import { describeError, logger } from "../../observability/logger";
import { Metric, MetricsService } from "../../observability/metrics.service";
import { inConsumerSpan } from "../../observability/tracing";
import { decideFailureHandling } from "./failure-handling";
import { SqsService } from "./sqs.service";
import { workersEnabled } from "./workers-enabled";

export const CONSUMER_NAME = "wager-transaction-consumer";
const LONG_POLL_SECONDS = 10;

@Injectable()
export class WagerConsumerService implements OnApplicationBootstrap, OnModuleDestroy {
  private running = false;
  private loop?: Promise<void>;
  private readonly stopPolling = new AbortController();

  constructor(
    private readonly sqs: SqsService,
    private readonly wagering: WageringService,
    private readonly metrics: MetricsService,
  ) {}

  onApplicationBootstrap(): void {
    if (workersEnabled()) this.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  start(): void {
    this.running = true;
    this.loop = this.poll();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopPolling.abort();
    await this.loop;
  }

  handle(message: Message): Promise<void> {
    const attributes = {
      "messaging.system": "aws_sqs",
      "messaging.destination.name": this.sqs.config.wagerQueueUrl,
      "messaging.message.id": message.MessageId,
    };
    return inConsumerSpan("wager.consume", traceCarrierOf(message), attributes, () => this.submitAndAcknowledge(message));
  }

  private async submitAndAcknowledge(message: Message): Promise<void> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? 1);
    let messageId = message.MessageId;

    try {
      const queued = wagerQueueMessageSchema.parse(JSON.parse(message.Body ?? ""));
      messageId = queued.messageId;
      const { idempotencyKey, ...request } = queued.data;

      await this.wagering.submit(request, idempotencyKey, queued.messageId, {
        messageId: queued.messageId,
        consumerName: CONSUMER_NAME,
      });
      await this.sqs.client.send(
        new DeleteMessageCommand({ QueueUrl: this.sqs.config.wagerQueueUrl, ReceiptHandle: message.ReceiptHandle }),
      );
    } catch (error) {
      await this.handleFailure(message, error, receiveCount, messageId);
    }
  }

  private async poll(): Promise<void> {
    while (this.running) {
      let messages: Message[];
      try {
        const response = await this.sqs.client.send(
          new ReceiveMessageCommand({
            QueueUrl: this.sqs.config.wagerQueueUrl,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: LONG_POLL_SECONDS,
            VisibilityTimeout: this.sqs.config.visibilityTimeoutSeconds,
            MessageSystemAttributeNames: ["ApproximateReceiveCount", "MessageGroupId"],
            MessageAttributeNames: ["traceparent", "tracestate"],
          }),
          { abortSignal: this.stopPolling.signal },
        );
        messages = response.Messages ?? [];
      } catch (error) {
        if (!this.running) break;
        logger.error("sqs_receive_failed", describeError(error));
        await sleep(3000);
        continue;
      }

      await Promise.all(messages.map((message) => this.handle(message)));
    }
  }

  private async handleFailure(message: Message, error: unknown, receiveCount: number, messageId?: string): Promise<void> {
    const decision = decideFailureHandling(error, receiveCount);
    try {
      if (decision.action === "retry") {
        await this.sqs.client.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: this.sqs.config.wagerQueueUrl,
            ReceiptHandle: message.ReceiptHandle,
            VisibilityTimeout: decision.visibilityTimeoutSeconds,
          }),
        );
        this.metrics.increment(Metric.retries, { operation: "queue" });
        logger.warn("wager_message_retry", { messageId, receiveCount, ...describeError(error) });
        return;
      }

      await this.sendToDeadLetterQueue(message, decision.reason);
      this.metrics.increment(Metric.deadLetters, { reason: decision.reason });
      logger.error("wager_message_dead_lettered", { messageId, receiveCount, reason: decision.reason });
    } catch (handlingError) {
      logger.error("wager_message_failure_handling_failed", { messageId, ...describeError(handlingError) });
    }
  }

  private async sendToDeadLetterQueue(message: Message, reason: string): Promise<void> {
    await this.sqs.client.send(
      new SendMessageCommand({
        QueueUrl: this.sqs.config.deadLetterQueueUrl,
        MessageBody: message.Body ?? "",
        MessageGroupId: message.Attributes?.MessageGroupId ?? "dead-letter",
        MessageDeduplicationId: message.MessageId,
        MessageAttributes: { failureReason: { DataType: "String", StringValue: reason } },
      }),
    );
    await this.sqs.client.send(
      new DeleteMessageCommand({ QueueUrl: this.sqs.config.wagerQueueUrl, ReceiptHandle: message.ReceiptHandle }),
    );
  }
}

function traceCarrierOf(message: Message): Record<string, string> {
  const carrier: Record<string, string> = {};
  for (const [name, attribute] of Object.entries(message.MessageAttributes ?? {})) {
    if (attribute.StringValue) carrier[name] = attribute.StringValue;
  }
  return carrier;
}
