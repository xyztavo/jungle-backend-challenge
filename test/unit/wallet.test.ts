import { describe, expect, test } from "bun:test";
import { LedgerDirection, WalletLedgerEntry } from "../../src/domain/ledger-entry";
import { Money } from "../../src/domain/money";
import { Wallet } from "../../src/domain/wallet";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });
const openWallet = (amount = "10.00") => Wallet.open({ id: "wallet", playerId: "player", initialBalance: brl(amount) });

describe("Wallet", () => {
  test("starts at version 1 even with an initial balance", () => {
    const wallet = openWallet("100.00");
    expect(wallet.version).toBe(1);
    expect(wallet.balance.toJSON().amount).toBe("100.00");
    expect(wallet.currency).toBe("BRL");
  });

  test("creates the opening ledger entry only for a positive initial balance", () => {
    const entry = openWallet("100.00").openingEntry("opening");
    expect(entry?.direction).toBe(LedgerDirection.Credit);
    expect(entry?.balanceBefore.toJSON().amount).toBe("0.00");
    expect(entry?.balanceAfter.toJSON().amount).toBe("100.00");
    expect(openWallet("0.00").openingEntry("opening")).toBeUndefined();
  });

  test("rejects a negative initial balance", () => {
    expect(() => openWallet("-1.00")).toThrow(expect.objectContaining({ code: "INVALID_INITIAL_BALANCE" }));
  });

  test("returns a balanced ledger entry for every movement and bumps the version", () => {
    const wallet = openWallet("10.00");
    const at = new Date();

    const debit = wallet.debit("bet", brl("4.00"), at);
    expect(debit.isBalanced()).toBe(true);
    expect(debit.balanceBefore.toJSON().amount).toBe("10.00");
    expect(debit.balanceAfter.toJSON().amount).toBe("6.00");
    expect(wallet.version).toBe(2);

    const credit = wallet.credit("win", brl("1.50"), at);
    expect(credit.balanceAfter.toJSON().amount).toBe("7.50");
    expect(wallet.balance.toJSON().amount).toBe("7.50");
    expect(wallet.version).toBe(3);
    expect(wallet.updatedAt).toBe(at);
  });

  test("never goes negative", () => {
    const wallet = openWallet("10.00");
    expect(wallet.canDebit(brl("10.01"))).toBe(false);
    expect(() => wallet.debit("bet", brl("10.01"), new Date())).toThrow(expect.objectContaining({ code: "INSUFFICIENT_FUNDS" }));
    expect(wallet.balance.toJSON().amount).toBe("10.00");
    expect(wallet.version).toBe(1);

    wallet.debit("bet", brl("10.00"), new Date());
    expect(wallet.balance.isZero()).toBe(true);
  });

  test("rejects a movement in another currency without changing state", () => {
    const wallet = openWallet("10.00");
    const usd = Money.from({ amount: "1.00", currency: "USD" });
    expect(() => wallet.credit("win", usd, new Date())).toThrow(expect.objectContaining({ code: "CURRENCY_MISMATCH" }));
    expect(() => wallet.debit("bet", usd, new Date())).toThrow(expect.objectContaining({ code: "CURRENCY_MISMATCH" }));
    expect(wallet.version).toBe(1);
  });

  test("rejects zero movements", () => {
    const wallet = openWallet("10.00");
    expect(() => wallet.credit("win", brl("0.00"), new Date())).toThrow(expect.objectContaining({ code: "INVALID_LEDGER_ENTRY" }));
    expect(wallet.version).toBe(1);
  });
});

describe("WalletLedgerEntry", () => {
  const entry = (balanceAfter: string) =>
    WalletLedgerEntry.create({
      id: "entry",
      walletId: "wallet",
      transactionId: "transaction",
      direction: LedgerDirection.Debit,
      money: brl("2.00"),
      balanceBefore: brl("5.00"),
      balanceAfter: brl(balanceAfter),
      createdAt: new Date(),
    });

  test("checks the arithmetic on creation", () => {
    expect(entry("3.00").isBalanced()).toBe(true);
    expect(() => entry("4.00")).toThrow(expect.objectContaining({ code: "UNBALANCED_LEDGER_ENTRY" }));
  });

  test("has no way to be changed", () => {
    const created = entry("3.00");
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(created)).sort()).toEqual(["constructor", "isBalanced"]);
  });
});
