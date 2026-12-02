const LOCK_CONFLICT_CODES = new Set(["40P01", "40001", "55P03"]);

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "53400",
  "57014",
]);

const TRANSIENT_AWS_ERRORS = new Set(["TimeoutError", "NetworkingError", "ServiceUnavailable", "ThrottlingException"]);
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

export function isLockConflict(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && LOCK_CONFLICT_CODES.has(code);
}

export function isTransientInfrastructureFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (isLockConflict(error)) return true;

  const { code, name, $metadata } = error as { code?: unknown; name?: unknown; $metadata?: { httpStatusCode?: number } };
  const errorCode = typeof code === "string" ? code : "";
  return (
    errorCode.startsWith("08") ||
    TRANSIENT_ERROR_CODES.has(errorCode) ||
    TRANSIENT_AWS_ERRORS.has(String(name)) ||
    TRANSIENT_HTTP_STATUSES.has($metadata?.httpStatusCode ?? 0)
  );
}
