import { DomainError, DomainErrorCode } from "./domain-error";

export interface MoneyProps {
  amount: string;
  currency: string;
}

const ISO_4217_CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
const MAX_ABSOLUTE_CENTS = 10n ** 30n - 1n;
const AMOUNT_PATTERN = /^-?(0|[1-9]\d*)\.\d{2}$/;

export class Money {
  private constructor(
    private readonly cents: bigint,
    readonly currency: string,
  ) {
    if (cents > MAX_ABSOLUTE_CENTS || cents < -MAX_ABSOLUTE_CENTS) {
      throw new DomainError("Amount exceeds the supported precision", DomainErrorCode.AmountOutOfRange);
    }
  }

  static from({ amount, currency }: MoneyProps): Money {
    if (!ISO_4217_CURRENCIES.has(currency)) {
      throw new DomainError("Currency must be an ISO-4217 code", DomainErrorCode.InvalidCurrency);
    }
    if (typeof amount !== "string" || !AMOUNT_PATTERN.test(amount)) {
      throw new DomainError("Amount must be a decimal string with exactly two places", DomainErrorCode.InvalidAmount);
    }

    const isNegative = amount.startsWith("-");
    const [units, fraction] = amount.replace("-", "").split(".");
    const cents = BigInt(units) * 100n + BigInt(fraction);
    return new Money(isNegative ? -cents : cents, currency);
  }

  static zero(currency: string): Money {
    return Money.from({ amount: "0.00", currency });
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.cents + other.cents, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.cents - other.cents, this.currency);
  }

  negate(): Money {
    return new Money(-this.cents, this.currency);
  }

  isZero(): boolean {
    return this.cents === 0n;
  }

  isPositive(): boolean {
    return this.cents > 0n;
  }

  isNegative(): boolean {
    return this.cents < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.cents < other.cents;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.cents === other.cents;
  }

  toJSON(): MoneyProps {
    const absoluteCents = this.cents < 0n ? -this.cents : this.cents;
    const units = absoluteCents / 100n;
    const fraction = (absoluteCents % 100n).toString().padStart(2, "0");
    const sign = this.cents < 0n ? "-" : "";
    return { amount: `${sign}${units}.${fraction}`, currency: this.currency };
  }

  toString(): string {
    return `${this.toJSON().amount} ${this.currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new DomainError("Money currencies do not match", DomainErrorCode.CurrencyMismatch);
    }
  }
}
