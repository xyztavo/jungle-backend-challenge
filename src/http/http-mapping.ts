import { HttpException, HttpStatus } from "@nestjs/common";
import { ZodError } from "zod";
import { ApplicationError, type ApplicationErrorKind } from "../application/application-error";
import type { WagerResult } from "../application/wagering.service";
import { DomainError } from "../domain/domain-error";
import { WagerTransactionStatus } from "../domain/wager-transaction";
import { isTransientInfrastructureFailure } from "../infrastructure/transient-failure";

export enum HttpErrorCode {
  InvalidPayload = "INVALID_PAYLOAD",
  AuthenticationRequired = "AUTHENTICATION_REQUIRED",
  Forbidden = "FORBIDDEN",
  RouteNotFound = "ROUTE_NOT_FOUND",
  HttpError = "HTTP_ERROR",
  InfrastructureUnavailable = "INFRASTRUCTURE_UNAVAILABLE",
  InternalError = "INTERNAL_ERROR",
}

export interface HttpError {
  status: number;
  code: string;
  message: string;
}

const STATUS_BY_KIND: Record<ApplicationErrorKind, number> = {
  invalid: HttpStatus.BAD_REQUEST,
  forbidden: HttpStatus.FORBIDDEN,
  not_found: HttpStatus.NOT_FOUND,
  conflict: HttpStatus.CONFLICT,
};

const CODE_BY_STATUS: Partial<Record<number, HttpErrorCode>> = {
  [HttpStatus.UNAUTHORIZED]: HttpErrorCode.AuthenticationRequired,
  [HttpStatus.FORBIDDEN]: HttpErrorCode.Forbidden,
  [HttpStatus.NOT_FOUND]: HttpErrorCode.RouteNotFound,
};

export function statusForWagerResult(result: WagerResult): number {
  if (result.status === WagerTransactionStatus.Rejected) return HttpStatus.UNPROCESSABLE_ENTITY;
  if (result.status === WagerTransactionStatus.PendingReference) return HttpStatus.ACCEPTED;
  return result.idempotentReplay ? HttpStatus.OK : HttpStatus.CREATED;
}

export function toHttpError(error: unknown): HttpError {
  if (error instanceof ApplicationError) {
    return { status: STATUS_BY_KIND[error.kind], code: error.code, message: error.message };
  }
  if (error instanceof ZodError) {
    const message = error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
    return { status: HttpStatus.BAD_REQUEST, code: HttpErrorCode.InvalidPayload, message };
  }
  if (error instanceof DomainError) {
    return { status: HttpStatus.BAD_REQUEST, code: error.code, message: error.message };
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    return { status, code: CODE_BY_STATUS[status] ?? HttpErrorCode.HttpError, message: error.message };
  }
  if (isTransientInfrastructureFailure(error)) {
    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      code: HttpErrorCode.InfrastructureUnavailable,
      message: "A required dependency is temporarily unavailable, retry later",
    };
  }
  return { status: HttpStatus.INTERNAL_SERVER_ERROR, code: HttpErrorCode.InternalError, message: "An unexpected error occurred" };
}
