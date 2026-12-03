import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { currentTraceId, inChildSpan, inConsumerSpan, inSpan } from "../../src/observability/tracing";

describe("tracing helpers", () => {
  const exporter = new InMemorySpanExporter();
  const finishedSpan = (name: string) => exporter.getFinishedSpans().find((span) => span.name === name);

  beforeAll(() => {
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });

  afterEach(() => exporter.reset());

  afterAll(() => {
    trace.disable();
    context.disable();
    propagation.disable();
  });

  test("a child span is attached to the active span", async () => {
    await inSpan("wager.submit", {}, () => inChildSpan("wallet.lock", { "wallet.id": "w-1" }, async () => undefined));

    const parent = finishedSpan("wager.submit");
    const child = finishedSpan("wallet.lock");
    expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
    expect(child?.attributes["wallet.id"]).toBe("w-1");
  });

  test("a child span is skipped when nothing is being traced", async () => {
    expect(await inChildSpan("db.transaction", {}, async () => 42)).toBe(42);
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  test("a failure is recorded on the span and rethrown", async () => {
    await expect(inSpan("outbox.publish", {}, async () => Promise.reject(new Error("sqs is down")))).rejects.toThrow("sqs is down");

    const span = finishedSpan("outbox.publish");
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.events.map((event) => event.name)).toContain("exception");
  });

  test("a queue message continues the trace started by the provider", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const carrier = { traceparent: `00-${traceId}-00f067aa0ba902b7-01` };

    const seenTraceId = await inConsumerSpan("wager.consume", carrier, {}, async () => currentTraceId());

    const span = finishedSpan("wager.consume");
    expect(seenTraceId).toBe(traceId);
    expect(span?.kind).toBe(SpanKind.CONSUMER);
    expect(span?.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
  });

  test("there is no trace id outside a span", () => {
    expect(currentTraceId()).toBeUndefined();
  });
});
