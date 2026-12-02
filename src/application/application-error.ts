export type ApplicationErrorKind = "invalid" | "forbidden" | "not_found" | "conflict";

export enum ApplicationErrorCode {
  IdempotencyKeyRequired = "IDEMPOTENCY_KEY_REQUIRED",
  InvalidId = "INVALID_ID",
  InvalidLimit = "INVALID_LIMIT",
  InvalidCursor = "INVALID_CURSOR",
  ProviderIdentityMismatch = "PROVIDER_IDENTITY_MISMATCH",
  WalletNotFound = "WALLET_NOT_FOUND",
  TransactionNotFound = "TRANSACTION_NOT_FOUND",
  WalletAlreadyExists = "WALLET_ALREADY_EXISTS",
  IdempotencyKeyReused = "IDEMPOTENCY_KEY_REUSED",
  ExternalTransactionIdConflict = "EXTERNAL_TRANSACTION_ID_CONFLICT",
  InboxMessageIdReused = "INBOX_MESSAGE_ID_REUSED",
}

export abstract class ApplicationError extends Error {
  abstract readonly kind: ApplicationErrorKind;
  abstract readonly code: ApplicationErrorCode;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class IdempotencyKeyRequiredError extends ApplicationError {
  readonly kind = "invalid";
  readonly code = ApplicationErrorCode.IdempotencyKeyRequired;

  constructor() {
    super("Idempotency-Key is required");
  }
}

export class InvalidIdError extends ApplicationError {
  readonly kind = "invalid";
  readonly code = ApplicationErrorCode.InvalidId;

  constructor(field: string) {
    super(`${field} must be a UUID`);
  }
}

export class InvalidLimitError extends ApplicationError {
  readonly kind = "invalid";
  readonly code = ApplicationErrorCode.InvalidLimit;

  constructor() {
    super("limit must be a positive integer");
  }
}

export class InvalidCursorError extends ApplicationError {
  readonly kind = "invalid";
  readonly code = ApplicationErrorCode.InvalidCursor;

  constructor() {
    super("Ledger cursor is invalid");
  }
}

export class ProviderIdentityMismatchError extends ApplicationError {
  readonly kind = "forbidden";
  readonly code = ApplicationErrorCode.ProviderIdentityMismatch;

  constructor() {
    super("Token provider does not match providerId");
  }
}

export class WalletNotFoundError extends ApplicationError {
  readonly kind = "not_found";
  readonly code = ApplicationErrorCode.WalletNotFound;

  constructor() {
    super("Wallet was not found");
  }
}

export class TransactionNotFoundError extends ApplicationError {
  readonly kind = "not_found";
  readonly code = ApplicationErrorCode.TransactionNotFound;

  constructor() {
    super("Transaction was not found");
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  readonly kind = "conflict";
  readonly code = ApplicationErrorCode.WalletAlreadyExists;

  constructor() {
    super("A wallet already exists for this player and currency");
  }
}

export class IdempotencyKeyReusedError extends ApplicationError {
  readonly kind = "conflict";
  readonly code = ApplicationErrorCode.IdempotencyKeyReused;

  constructor() {
    super("Idempotency-Key was already used with a different payload");
  }
}

export class ExternalTransactionIdConflictError extends ApplicationError {
  readonly kind = "conflict";
  readonly code = ApplicationErrorCode.ExternalTransactionIdConflict;

  constructor() {
    super("This providerId + externalTransactionId was already submitted with another Idempotency-Key");
  }
}

export class InboxMessageIdReusedError extends ApplicationError {
  readonly kind = "conflict";
  readonly code = ApplicationErrorCode.InboxMessageIdReused;

  constructor() {
    super("This messageId was already used for another request");
  }
}
