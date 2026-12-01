export enum DomainErrorCode {
  InvalidAmount = "INVALID_AMOUNT",
  InvalidCurrency = "INVALID_CURRENCY",
  AmountOutOfRange = "AMOUNT_OUT_OF_RANGE",
  CurrencyMismatch = "CURRENCY_MISMATCH",
  InsufficientFunds = "INSUFFICIENT_FUNDS",
  InvalidInitialBalance = "INVALID_INITIAL_BALANCE",
  OpeningIsInternal = "OPENING_IS_INTERNAL",
  ReferenceRequired = "REFERENCE_REQUIRED",
  ReferenceNotAllowed = "REFERENCE_NOT_ALLOWED",
  InvalidReferenceKind = "INVALID_REFERENCE_KIND",
  InvalidLedgerEntry = "INVALID_LEDGER_ENTRY",
  UnbalancedLedgerEntry = "UNBALANCED_LEDGER_ENTRY",
  InvalidInboxMessage = "INVALID_INBOX_MESSAGE",
  InboxAlreadyProcessed = "INBOX_ALREADY_PROCESSED",
  InvalidOutboxEvent = "INVALID_OUTBOX_EVENT",
  OutboxAlreadyPublished = "OUTBOX_ALREADY_PUBLISHED",
}

export class DomainError extends Error {
  constructor(
    message: string,
    readonly code: DomainErrorCode,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export class InvalidTransactionStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTransactionStateError";
  }
}
