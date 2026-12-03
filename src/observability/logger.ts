import { currentTraceId } from "./tracing";

export interface LogFields {
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
  [field: string]: string | number | boolean | undefined;
}

type Level = "info" | "warn" | "error";

function write(level: Level, event: string, fields: LogFields = {}): void {
  if (process.env.LOG_LEVEL === "silent") return;
  const line = JSON.stringify({ timestamp: new Date().toISOString(), level, event, traceId: currentTraceId(), ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

export function describeError(error: unknown): LogFields {
  if (!(error instanceof Error)) return { errorName: "UnknownError" };
  const code = (error as { code?: unknown }).code;
  return { errorName: error.name, ...(code !== undefined ? { errorCode: String(code) } : {}) };
}

export const logger = {
  info: (event: string, fields?: LogFields) => write("info", event, fields),
  warn: (event: string, fields?: LogFields) => write("warn", event, fields),
  error: (event: string, fields?: LogFields) => write("error", event, fields),
};
