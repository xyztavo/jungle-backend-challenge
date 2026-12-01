import { createHash } from "node:crypto";
import type { Wallet } from "../domain/wallet";
import type { WagerRequest } from "./requests";

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, fieldValue]) => fieldValue !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, fieldValue]) => `${JSON.stringify(key)}:${canonicalJson(fieldValue)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function hashWagerPayload(request: WagerRequest): string {
  const businessFields = {
    providerId: request.providerId,
    externalTransactionId: request.externalTransactionId,
    playerId: request.playerId,
    walletId: request.walletId,
    roundId: request.roundId,
    gameId: request.gameId,
    kind: request.kind,
    money: { amount: request.money.amount, currency: request.money.currency },
    referenceExternalTransactionId: request.referenceExternalTransactionId,
  };
  return sha256Hex(canonicalJson(businessFields));
}

export function hashOpeningPayload(wallet: Wallet): string {
  return sha256Hex(canonicalJson({ walletId: wallet.id, initialBalance: wallet.balance.toJSON() }));
}
