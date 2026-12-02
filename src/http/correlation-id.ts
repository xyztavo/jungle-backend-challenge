import { randomUUID } from "node:crypto";

type RequestWithCorrelation = { headers: Record<string, string | string[] | undefined>; correlationId?: string };

export function correlationIdOf(request: RequestWithCorrelation): string {
  if (!request.correlationId) {
    const header = request.headers["x-correlation-id"];
    const value = Array.isArray(header) ? header[0] : header;
    request.correlationId = value && value.length <= 128 ? value : randomUUID();
  }
  return request.correlationId;
}
