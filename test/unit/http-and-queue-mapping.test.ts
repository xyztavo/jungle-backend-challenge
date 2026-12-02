import { describe, expect, test } from "bun:test";
import { UnauthorizedException } from "@nestjs/common";
import { z } from "zod";
import {
  IdempotencyKeyRequiredError,
  IdempotencyKeyReusedError,
  ProviderIdentityMismatchError,
  WalletNotFoundError,
} from "../../src/application/application-error";
import type { WagerResult } from "../../src/application/wagering.service";
import { DomainError, DomainErrorCode } from "../../src/domain/domain-error";
import { WagerTransactionStatus } from "../../src/domain/wager-transaction";
import { statusForWagerResult, toHttpError } from "../../src/http/http-mapping";
import { decideFailureHandling, MAX_RECEIVES_BEFORE_DLQ } from "../../src/infrastructure/messaging/failure-handling";
import { isTransientInfrastructureFailure } from "../../src/infrastructure/transient-failure";

const result = (status: WagerTransactionStatus, idempotentReplay = false): WagerResult => ({
  transactionId: "tx",
  status,
  balance: { amount: "1.00", currency: "BRL" },
  idempotentReplay,
});

const zodError = (() => {
  try {
    z.object({ amount: z.string() }).parse({});
  } catch (error) {
    return error;
  }
})();

describe("HTTP status of a wager result", () => {
  test("separates applied, replayed, pending and rejected", () => {
    expect(statusForWagerResult(result(WagerTransactionStatus.Processed))).toBe(201);
    expect(statusForWagerResult(result(WagerTransactionStatus.Processed, true))).toBe(200);
    expect(statusForWagerResult(result(WagerTransactionStatus.PendingReference))).toBe(202);
    expect(statusForWagerResult(result(WagerTransactionStatus.Rejected))).toBe(422);
    expect(statusForWagerResult(result(WagerTransactionStatus.Rejected, true))).toBe(422);
  });
});

describe("HTTP status of an error", () => {
  test.each([
    ["invalid payload", zodError, 400, "INVALID_PAYLOAD"],
    ["invalid money", new DomainError("bad amount", DomainErrorCode.InvalidAmount), 400, "INVALID_AMOUNT"],
    ["missing key", new IdempotencyKeyRequiredError(), 400, "IDEMPOTENCY_KEY_REQUIRED"],
    ["no token", new UnauthorizedException(), 401, "AUTHENTICATION_REQUIRED"],
    ["other provider", new ProviderIdentityMismatchError(), 403, "PROVIDER_IDENTITY_MISMATCH"],
    ["unknown wallet", new WalletNotFoundError(), 404, "WALLET_NOT_FOUND"],
    ["idempotency conflict", new IdempotencyKeyReusedError(), 409, "IDEMPOTENCY_KEY_REUSED"],
    ["database down", { code: "ECONNREFUSED" }, 503, "INFRASTRUCTURE_UNAVAILABLE"],
    ["deadlock", { code: "40P01" }, 503, "INFRASTRUCTURE_UNAVAILABLE"],
    ["lock timeout", { code: "55P03" }, 503, "INFRASTRUCTURE_UNAVAILABLE"],
    ["bug", new Error("boom"), 500, "INTERNAL_ERROR"],
  ])("%s → %i", (_case, error, status, code) => {
    expect(toHttpError(error)).toMatchObject({ status, code });
  });
});

describe("transient infrastructure failures", () => {
  test("recognizes connection, lock and AWS throttling errors", () => {
    expect(isTransientInfrastructureFailure({ code: "08006" })).toBe(true);
    expect(isTransientInfrastructureFailure({ code: "40001" })).toBe(true);
    expect(isTransientInfrastructureFailure({ name: "ThrottlingException" })).toBe(true);
    expect(isTransientInfrastructureFailure({ $metadata: { httpStatusCode: 503 } })).toBe(true);
    expect(isTransientInfrastructureFailure({ code: "23505" })).toBe(false);
    expect(isTransientInfrastructureFailure(new Error("invalid"))).toBe(false);
  });
});

describe("queue failure handling", () => {
  test.each([
    ["broken json", new SyntaxError("Unexpected token"), "INVALID_JSON"],
    ["wrong schema", zodError, "INVALID_MESSAGE_SCHEMA"],
    ["domain error", new DomainError("bad", DomainErrorCode.OpeningIsInternal), "OPENING_IS_INTERNAL"],
    ["idempotency conflict", new IdempotencyKeyReusedError(), "IDEMPOTENCY_KEY_REUSED"],
    ["unknown wallet", new WalletNotFoundError(), "WALLET_NOT_FOUND"],
  ])("sends %s straight to the DLQ", (_case, error, reason) => {
    expect(decideFailureHandling(error, 1)).toEqual({ action: "dead-letter", reason });
  });

  test("retries transient failures with growing visibility timeout", () => {
    expect(decideFailureHandling({ code: "ECONNREFUSED" }, 1)).toEqual({ action: "retry", visibilityTimeoutSeconds: 2 });
    expect(decideFailureHandling({ code: "40P01" }, 3)).toEqual({ action: "retry", visibilityTimeoutSeconds: 8 });
    expect(decideFailureHandling(new Error("unexpected bug"), 1)).toMatchObject({ action: "retry" });
  });

  test("gives up after the receive limit", () => {
    expect(decideFailureHandling({ code: "ECONNREFUSED" }, MAX_RECEIVES_BEFORE_DLQ)).toEqual({
      action: "dead-letter",
      reason: "MAX_RECEIVES_EXCEEDED",
    });
  });
});
