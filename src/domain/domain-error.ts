export enum DomainErrorCode {
  InvalidAmount = "INVALID_AMOUNT",
  InvalidCurrency = "INVALID_CURRENCY",
  AmountOutOfRange = "AMOUNT_OUT_OF_RANGE",
  CurrencyMismatch = "CURRENCY_MISMATCH",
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

