import { describe, expect, test } from "bun:test";
import { InboxMessage } from "../../src/domain/inbox-message";
import { OutboxMessage } from "../../src/domain/outbox-message";

describe("InboxMessage", () => {
  test("is processed exactly once", () => {
    const message = InboxMessage.receive({
      messageId: "message",
      consumerName: "consumer",
      payloadHash: "b".repeat(64),
      receivedAt: new Date(),
    });
    expect(message.isProcessed()).toBe(false);
    message.markProcessed(new Date());
    expect(message.isProcessed()).toBe(true);
    expect(() => message.markProcessed(new Date())).toThrow(expect.objectContaining({ code: "INBOX_ALREADY_PROCESSED" }));
  });

  test("requires an id and a sha-256 hash", () => {
    const receive = (messageId: string, payloadHash: string) =>
      InboxMessage.receive({ messageId, consumerName: "consumer", payloadHash, receivedAt: new Date() });
    expect(() => receive("", "b".repeat(64))).toThrow();
    expect(() => receive("message", "not-a-hash")).toThrow();
  });
});

describe("OutboxMessage", () => {
  const event = {
    eventId: "event",
    aggregateId: "wallet",
    eventType: "WalletBalanceChanged",
    occurredAt: new Date(),
    toJSON: () => ({ eventId: "event" }),
  };

  test("uses the event id as its own id", () => {
    const message = OutboxMessage.enqueue(event);
    expect(message.id).toBe("event");
    expect(message.payload).toEqual({ eventId: "event" });
    expect(Object.isFrozen(message.payload)).toBe(true);
  });

  test("backs off exponentially and never publishes twice", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const message = OutboxMessage.enqueue(event);
    expect(message.isDue(now)).toBe(true);

    message.scheduleRetry(now);
    expect(message.attempts).toBe(1);
    expect(message.nextAttemptAt).toEqual(new Date("2026-01-01T00:00:02.000Z"));
    expect(message.isDue(now)).toBe(false);

    message.scheduleRetry(now);
    expect(message.nextAttemptAt).toEqual(new Date("2026-01-01T00:00:04.000Z"));

    message.markPublished(now);
    expect(message.isPending()).toBe(false);
    expect(message.isDue(now)).toBe(false);
    expect(() => message.markPublished(now)).toThrow();
    expect(() => message.scheduleRetry(now)).toThrow();
  });

  test("caps the retry delay at five minutes", () => {
    const now = new Date(0);
    const message = OutboxMessage.enqueue(event);
    for (let i = 0; i < 20; i++) message.scheduleRetry(now);
    expect(message.nextAttemptAt).toEqual(new Date(300_000));
  });
});
