import { Injectable } from "@nestjs/common";

export type Labels = Record<string, string>;

const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export const Metric = {
  transactions: "wager_transactions_total",
  duplicates: "wager_duplicate_requests_total",
  retries: "wager_retries_total",
  deadLetters: "wager_dead_letter_messages_total",
  lockConflicts: "wallet_lock_conflicts_total",
  lockWait: "wallet_lock_wait_seconds",
  processingDuration: "wager_processing_duration_seconds",
  outboxLag: "outbox_lag_seconds",
  outboxPublished: "outbox_published_total",
  reconciliationMismatches: "wallet_reconciliation_mismatches_total",
} as const;

interface Histogram {
  bucketCounts: number[];
  count: number;
  sum: number;
}

@Injectable()
export class MetricsService {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly histograms = new Map<string, Histogram>();

  increment(name: string, labels: Labels = {}, amount = 1): void {
    const key = seriesKey(name, labels);
    this.counters.set(key, (this.counters.get(key) ?? 0) + amount);
  }

  setGauge(name: string, value: number, labels: Labels = {}): void {
    this.gauges.set(seriesKey(name, labels), value);
  }

  observe(name: string, seconds: number, labels: Labels = {}): void {
    const key = seriesKey(name, labels);
    const histogram = this.histograms.get(key) ?? { bucketCounts: LATENCY_BUCKETS.map(() => 0), count: 0, sum: 0 };
    LATENCY_BUCKETS.forEach((limit, index) => {
      if (seconds <= limit) histogram.bucketCounts[index] += 1;
    });
    histogram.count += 1;
    histogram.sum += seconds;
    this.histograms.set(key, histogram);
  }

  counterValue(name: string, labels: Labels = {}): number {
    return this.counters.get(seriesKey(name, labels)) ?? 0;
  }

  render(): string {
    const lines: string[] = [];
    for (const [key, value] of this.counters) lines.push(`${key} ${value}`);
    for (const [key, value] of this.gauges) lines.push(`${key} ${value}`);
    for (const [key, histogram] of this.histograms) {
      const { name, labelText } = splitKey(key);
      LATENCY_BUCKETS.forEach((limit, index) => {
        lines.push(`${name}_bucket${withLabel(labelText, `le="${limit}"`)} ${histogram.bucketCounts[index]}`);
      });
      lines.push(`${name}_bucket${withLabel(labelText, 'le="+Inf"')} ${histogram.count}`);
      lines.push(`${name}_count${braces(labelText)} ${histogram.count}`);
      lines.push(`${name}_sum${braces(labelText)} ${histogram.sum}`);
    }
    return `${lines.join("\n")}\n`;
  }
}

function seriesKey(name: string, labels: Labels): string {
  const labelText = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, value]) => `${label}="${value.replace(/["\\\n]/g, "_")}"`)
    .join(",");
  return labelText ? `${name}{${labelText}}` : name;
}

function splitKey(key: string): { name: string; labelText: string } {
  const start = key.indexOf("{");
  return start === -1 ? { name: key, labelText: "" } : { name: key.slice(0, start), labelText: key.slice(start + 1, -1) };
}

function braces(labelText: string): string {
  return labelText ? `{${labelText}}` : "";
}

function withLabel(labelText: string, extra: string): string {
  return `{${labelText ? `${labelText},` : ""}${extra}}`;
}
