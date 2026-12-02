import { ZodError } from "zod";
import { ApplicationError } from "../../application/application-error";
import { DomainError } from "../../domain/domain-error";

export const MAX_RECEIVES_BEFORE_DLQ = 5;
const MAX_VISIBILITY_SECONDS = 5 * 60;

export enum DeadLetterReason {
  MaxReceivesExceeded = "MAX_RECEIVES_EXCEEDED",
  InvalidMessageSchema = "INVALID_MESSAGE_SCHEMA",
  InvalidJson = "INVALID_JSON",
}

type PermanentFailure = ApplicationError | DomainError | ZodError | SyntaxError;

export type FailureDecision =
  | { action: "retry"; visibilityTimeoutSeconds: number }
  | { action: "dead-letter"; reason: string };

function isPermanentFailure(error: unknown): error is PermanentFailure {
  return (
    error instanceof ApplicationError ||
    error instanceof DomainError ||
    error instanceof ZodError ||
    error instanceof SyntaxError
  );
}

export function decideFailureHandling(error: unknown, receiveCount: number): FailureDecision {
  if (isPermanentFailure(error)) {
    return { action: "dead-letter", reason: failureReason(error) };
  }
  if (receiveCount >= MAX_RECEIVES_BEFORE_DLQ) {
    return { action: "dead-letter", reason: DeadLetterReason.MaxReceivesExceeded };
  }
  const visibilityTimeoutSeconds = Math.min(MAX_VISIBILITY_SECONDS, 2 ** receiveCount);
  return { action: "retry", visibilityTimeoutSeconds };
}

function failureReason(error: PermanentFailure): string {
  if (error instanceof ApplicationError || error instanceof DomainError) return error.code;
  if (error instanceof ZodError) return DeadLetterReason.InvalidMessageSchema;
  return DeadLetterReason.InvalidJson;
}
