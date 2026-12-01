import { describe, expect, test } from "bun:test";
import { canonicalJson, hashWagerPayload } from "../../src/application/payload-hash";
import type { WagerRequest } from "../../src/application/requests";
import { WagerTransactionKind } from "../../src/domain/wager-transaction";

const request: WagerRequest = {
  providerId: "provider-a",
  externalTransactionId: "transaction-123",
  playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
  roundId: "round-987",
  gameId: "fortune-chimp",
  kind: WagerTransactionKind.Bet,
  money: { amount: "25.00", currency: "BRL" },
};

describe("canonicalJson", () => {
  test("sorts keys at every level and drops undefined fields", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

describe("hashWagerPayload", () => {
  test("is a sha-256 hex digest", () => {
    expect(hashWagerPayload(request)).toMatch(/^[a-f0-9]{64}$/);
  });

  test("does not depend on key order", () => {
    const reordered = Object.fromEntries(Object.entries(request).reverse()) as WagerRequest;
    expect(hashWagerPayload(reordered)).toBe(hashWagerPayload(request));
  });

  test.each([
    ["amount", { money: { amount: "25.01", currency: "BRL" } }],
    ["kind", { kind: WagerTransactionKind.Win }],
    ["round", { roundId: "round-988" }],
    ["reference", { referenceExternalTransactionId: "bet-1" }],
  ])("changes when the %s changes", (_field, change) => {
    expect(hashWagerPayload({ ...request, ...change } as WagerRequest)).not.toBe(hashWagerPayload(request));
  });
});
