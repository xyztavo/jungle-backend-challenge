import { z } from "zod";
import { WagerTransactionKind } from "../domain/wager-transaction";

export const moneySchema = z
  .object({
    amount: z.string().regex(/^(0|[1-9]\d*)\.\d{2}$/, "amount must be a decimal string with two places"),
    currency: z.string().regex(/^[A-Z]{3}$/, "currency must be an ISO-4217 code"),
  })
  .strict();

export const createWalletRequestSchema = z
  .object({
    playerId: z.uuid(),
    initialBalance: moneySchema,
  })
  .strict();

const submittableKinds = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;

export const wagerRequestSchema = z
  .object({
    providerId: z.string().min(1).max(128),
    externalTransactionId: z.string().min(1).max(256),
    playerId: z.uuid(),
    walletId: z.uuid(),
    roundId: z.string().min(1).max(256),
    gameId: z.string().min(1).max(256),
    kind: z.enum(submittableKinds),
    money: moneySchema,
    referenceExternalTransactionId: z.string().min(1).max(256).optional(),
  })
  .strict();

export const wagerQueueMessageSchema = z
  .object({
    messageId: z.string().min(1).max(256),
    type: z.literal("WagerTransactionRequested"),
    occurredAt: z.iso.datetime(),
    data: wagerRequestSchema.extend({ idempotencyKey: z.string().min(1).max(512) }),
  })
  .strict();

export type CreateWalletRequest = z.infer<typeof createWalletRequestSchema>;
export type WagerRequest = z.infer<typeof wagerRequestSchema>;
export type WagerQueueMessage = z.infer<typeof wagerQueueMessageSchema>;
