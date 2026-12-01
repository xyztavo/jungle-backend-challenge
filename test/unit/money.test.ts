import { describe, expect, test } from "bun:test";
import { Money } from "../../src/domain/money";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

describe("Money", () => {
  test("does exact arithmetic beyond the safe integer range of number", () => {
    const big = brl("9007199254740993.01");
    expect(big.add(brl("0.99")).toJSON()).toEqual({ amount: "9007199254740994.00", currency: "BRL" });
    expect(big.subtract(brl("3.01")).toJSON()).toEqual({ amount: "9007199254740990.00", currency: "BRL" });
  });

  test("avoids floating point rounding errors", () => {
    expect(brl("0.10").add(brl("0.20")).toJSON().amount).toBe("0.30");
    expect(brl("1.00").subtract(brl("0.99")).toJSON().amount).toBe("0.01");
  });

  test("always serializes with two decimal places", () => {
    expect(brl("5.00").toJSON().amount).toBe("5.00");
    expect(brl("0.05").toJSON().amount).toBe("0.05");
    expect(brl("0.00").negate().toJSON().amount).toBe("0.00");
    expect(brl("2.50").negate().toJSON().amount).toBe("-2.50");
    expect(brl("12.30").toString()).toBe("12.30 BRL");
  });

  test.each(["", "1", "1.0", "1.001", "1e2", "1.00e2", "NaN", "Infinity", "-Infinity", ".50", "01.00", " 1.00", "+1.00", "1,00"])(
    "rejects malformed amount %p",
    (amount) => {
      expect(() => Money.from({ amount, currency: "BRL" })).toThrow(expect.objectContaining({ code: "INVALID_AMOUNT" }));
    },
  );

  test("rejects amounts that do not fit in numeric(30,2)", () => {
    expect(() => brl("10000000000000000000000000000.00")).toThrow(expect.objectContaining({ code: "AMOUNT_OUT_OF_RANGE" }));
  });

  test("rejects unknown currencies", () => {
    expect(() => Money.from({ amount: "1.00", currency: "ZZZ" })).toThrow(expect.objectContaining({ code: "INVALID_CURRENCY" }));
    expect(() => Money.from({ amount: "1.00", currency: "brl" })).toThrow(expect.objectContaining({ code: "INVALID_CURRENCY" }));
  });

  test("refuses to mix currencies", () => {
    const usd = Money.from({ amount: "1.00", currency: "USD" });
    expect(() => brl("1.00").add(usd)).toThrow(expect.objectContaining({ code: "CURRENCY_MISMATCH" }));
    expect(() => brl("1.00").subtract(usd)).toThrow(expect.objectContaining({ code: "CURRENCY_MISMATCH" }));
    expect(() => brl("1.00").isLessThan(usd)).toThrow(expect.objectContaining({ code: "CURRENCY_MISMATCH" }));
    expect(brl("1.00").equals(usd)).toBe(false);
  });

  test("compares values", () => {
    expect(brl("1.00").isLessThan(brl("1.01"))).toBe(true);
    expect(brl("1.01").isLessThan(brl("1.00"))).toBe(false);
    expect(brl("1.00").equals(brl("1.00"))).toBe(true);
    expect(Money.zero("BRL").isZero()).toBe(true);
    expect(brl("0.01").isPositive()).toBe(true);
    expect(brl("-0.01").isNegative()).toBe(true);
  });

  test("is immutable", () => {
    const original = brl("2.50");
    original.add(brl("1.00"));
    original.negate();
    expect(original.toJSON().amount).toBe("2.50");
  });
});
