import { randomUUID } from "node:crypto";
import { DomainError, DomainErrorCode } from "./domain-error";
import { LedgerDirection, WalletLedgerEntry } from "./ledger-entry";
import { Money } from "./money";

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class Wallet {
  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly currency: string,
    private _balance: Money,
    private _version: number,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: { id: string; playerId: string; initialBalance: Money; at?: Date }): Wallet {
    if (props.initialBalance.isNegative()) {
      throw new DomainError("Initial balance cannot be negative", DomainErrorCode.InvalidInitialBalance);
    }
    const at = props.at ?? new Date();
    return new Wallet(props.id, props.playerId, props.initialBalance.currency, props.initialBalance, 1, at, at);
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  openingEntry(openingTransactionId: string): WalletLedgerEntry | undefined {
    if (!this._balance.isPositive()) return undefined;
    return WalletLedgerEntry.create({
      id: randomUUID(),
      walletId: this.id,
      transactionId: openingTransactionId,
      direction: LedgerDirection.Credit,
      money: this._balance,
      balanceBefore: Money.zero(this.currency),
      balanceAfter: this._balance,
      createdAt: this.createdAt,
    });
  }

  canDebit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.isLessThan(money);
  }

  debit(transactionId: string, money: Money, at: Date): WalletLedgerEntry {
    if (!this.canDebit(money)) {
      throw new DomainError("Insufficient funds", DomainErrorCode.InsufficientFunds);
    }
    return this.move(LedgerDirection.Debit, transactionId, money, at);
  }

  credit(transactionId: string, money: Money, at: Date): WalletLedgerEntry {
    this.assertSameCurrency(money);
    return this.move(LedgerDirection.Credit, transactionId, money, at);
  }

  apply(direction: LedgerDirection, transactionId: string, money: Money, at: Date): WalletLedgerEntry {
    return direction === LedgerDirection.Debit
      ? this.debit(transactionId, money, at)
      : this.credit(transactionId, money, at);
  }

  private move(direction: LedgerDirection, transactionId: string, money: Money, at: Date): WalletLedgerEntry {
    const balanceBefore = this._balance;
    const balanceAfter =
      direction === LedgerDirection.Credit ? balanceBefore.add(money) : balanceBefore.subtract(money);

    const entry = WalletLedgerEntry.create({
      id: randomUUID(),
      walletId: this.id,
      transactionId,
      direction,
      money,
      balanceBefore,
      balanceAfter,
      createdAt: at,
    });

    this._balance = balanceAfter;
    this._version += 1;
    this._updatedAt = at;
    return entry;
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new DomainError("Wallet currency does not match transaction currency", DomainErrorCode.CurrencyMismatch);
    }
  }
}
