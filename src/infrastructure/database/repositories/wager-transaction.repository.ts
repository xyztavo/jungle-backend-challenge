import type { FilterQuery } from "@mikro-orm/core";
import type { EntityManager } from "@mikro-orm/postgresql";
import type { WagerTransactionRepository } from "../../../application/ports";
import { Money } from "../../../domain/money";
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from "../../../domain/wager-transaction";
import { WagerTransactionRecord } from "../records/wager-transaction.record";

export class PostgresWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {}

  async insert(transaction: WagerTransaction): Promise<boolean> {
    const result = await this.em
      .createQueryBuilder(WagerTransactionRecord)
      .insert({
        id: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        idempotencyKey: transaction.idempotencyKey,
        payloadHash: transaction.payloadHash,
        wallet: transaction.walletId,
        playerId: transaction.playerId,
        roundId: transaction.roundId,
        gameId: transaction.gameId,
        kind: transaction.kind,
        amount: transaction.money.toJSON().amount,
        currency: transaction.money.currency,
        referenceExternalTransactionId: transaction.referenceExternalTransactionId ?? null,
        status: transaction.status,
        resultBalance: transaction.observedBalance?.toJSON().amount ?? null,
        attempts: transaction.referenceAttempts,
        createdAt: transaction.createdAt,
        processedAt: transaction.processedAt ?? null,
      })
      .onConflict()
      .ignore()
      .execute("run");
    return result.affectedRows === 1;
  }

  async save(transaction: WagerTransaction): Promise<void> {
    await this.em.nativeUpdate(
      WagerTransactionRecord,
      { id: transaction.id },
      {
        status: transaction.status,
        failureCode: transaction.failureCode ?? null,
        referenceTransactionId: transaction.referenceTransactionId ?? null,
        resultBalance: transaction.observedBalance?.toJSON().amount ?? null,
        attempts: transaction.referenceAttempts,
        nextAttemptAt: transaction.nextReferenceAttemptAt ?? null,
        processedAt: transaction.processedAt ?? null,
      },
    );
  }

  findById(id: string): Promise<WagerTransaction | undefined> {
    return this.findOne({ id });
  }

  findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined> {
    return this.findOne({ idempotencyKey });
  }

  findByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined> {
    return this.findOne({ providerId, externalTransactionId });
  }

  async hasProcessedReversal(referenceTransactionId: string): Promise<boolean> {
    const reversals = await this.em.count(WagerTransactionRecord, {
      referenceTransactionId,
      kind: { $in: [WagerTransactionKind.Refund, WagerTransactionKind.Rollback] },
      status: WagerTransactionStatus.Processed,
    });
    return reversals > 0;
  }

  async findDueForReferenceRetry(limit: number): Promise<{ transactionId: string; walletId: string }[]> {
    const due = await this.em.find(
      WagerTransactionRecord,
      { status: WagerTransactionStatus.PendingReference, nextAttemptAt: { $lte: new Date() } },
      { orderBy: { nextAttemptAt: "asc" }, limit, fields: ["id", "wallet"], disableIdentityMap: true },
    );
    return due.map((record) => ({ transactionId: record.id, walletId: record.wallet.id }));
  }

  async wakeUpTransactionsWaitingFor(reference: WagerTransaction): Promise<void> {
    await this.em.nativeUpdate(
      WagerTransactionRecord,
      {
        status: WagerTransactionStatus.PendingReference,
        wallet: reference.walletId,
        providerId: reference.providerId,
        referenceExternalTransactionId: reference.externalTransactionId,
      },
      { nextAttemptAt: new Date() },
    );
  }

  private async findOne(where: FilterQuery<WagerTransactionRecord>): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionRecord, where, {
      populate: ["wallet"],
      disableIdentityMap: true,
    });
    return record ? toDomain(record) : undefined;
  }
}

function toDomain(record: WagerTransactionRecord): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: record.id,
    providerId: record.providerId,
    externalTransactionId: record.externalTransactionId,
    idempotencyKey: record.idempotencyKey,
    payloadHash: record.payloadHash,
    walletId: record.wallet.id,
    playerId: record.playerId,
    roundId: record.roundId,
    gameId: record.gameId,
    kind: record.kind,
    money: Money.from({ amount: record.amount, currency: record.currency }),
    referenceExternalTransactionId: record.referenceExternalTransactionId ?? undefined,
    createdAt: record.createdAt,
    status: record.status,
    referenceTransactionId: record.referenceTransactionId ?? undefined,
    failureCode: record.failureCode ?? undefined,
    processedAt: record.processedAt ?? undefined,
    observedBalance: record.resultBalance ? Money.from({ amount: record.resultBalance, currency: record.wallet.currency }) : undefined,
    referenceAttempts: record.attempts,
    nextReferenceAttemptAt: record.nextAttemptAt ?? undefined,
  });
}
