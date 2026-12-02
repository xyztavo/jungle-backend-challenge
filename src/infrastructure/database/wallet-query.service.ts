import type { FilterQuery } from "@mikro-orm/core";
import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { InvalidCursorError, TransactionNotFoundError, WalletNotFoundError } from "../../application/application-error";
import type { WalletView } from "../../application/wagering.service";
import { LedgerDirection } from "../../domain/ledger-entry";
import { Money, type MoneyProps } from "../../domain/money";
import { logger } from "../../observability/logger";
import { Metric, MetricsService } from "../../observability/metrics.service";
import { DatabaseService } from "./database.service";
import { LedgerEntryRecord } from "./records/ledger-entry.record";
import { WagerTransactionRecord } from "./records/wager-transaction.record";
import { WalletRecord } from "./records/wallet.record";

export interface LedgerEntryView {
  id: string;
  transactionId: string;
  direction: string;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  createdAt: string;
}

export interface LedgerPage {
  entries: LedgerEntryView[];
  nextCursor?: string;
}

export interface TransactionView {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  kind: string;
  status: string;
  money: MoneyProps;
  balance?: MoneyProps;
  referenceExternalTransactionId?: string;
  referenceTransactionId?: string;
  failureCode?: string;
  createdAt: string;
  processedAt?: string;
}

export interface ReconciliationReport {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

interface LedgerCursor {
  createdAt: Date;
  id: string;
}

const MAX_PAGE_SIZE = 100;

const ledgerCursorSchema = z.object({ createdAt: z.iso.datetime(), id: z.uuid() });

@Injectable()
export class WalletQueryService {
  constructor(
    private readonly database: DatabaseService,
    private readonly metrics: MetricsService,
  ) {}

  async getWallet(walletId: string): Promise<WalletView> {
    const wallet = await this.findWallet(walletId);
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: money(wallet.balance, wallet.currency),
      version: wallet.version,
    };
  }

  async getLedger(walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage> {
    await this.findWallet(walletId);
    const pageSize = Math.min(Math.max(limit, 1), MAX_PAGE_SIZE);
    const after = cursor ? decodeCursor(cursor) : undefined;

    const records = await this.database.entityManager().find(
      LedgerEntryRecord,
      after
        ? {
            walletId,
            $or: [{ createdAt: { $lt: after.createdAt } }, { createdAt: after.createdAt, id: { $lt: after.id } }],
          }
        : { walletId },
      { orderBy: { createdAt: "desc", id: "desc" }, limit: pageSize + 1 },
    );

    const page = records.slice(0, pageSize);
    const last = page.at(-1);
    const hasMore = records.length > pageSize;
    return {
      entries: page.map(toLedgerEntryView),
      ...(hasMore && last ? { nextCursor: encodeCursor(last) } : {}),
    };
  }

  getTransaction(transactionId: string): Promise<TransactionView> {
    return this.findTransaction({ id: transactionId });
  }

  getProviderTransaction(providerId: string, externalTransactionId: string): Promise<TransactionView> {
    return this.findTransaction({ providerId, externalTransactionId });
  }

  async reconcile(walletId: string): Promise<ReconciliationReport> {
    const wallet = await this.findWallet(walletId);
    const entries = await this.database
      .entityManager()
      .find(LedgerEntryRecord, { walletId }, { fields: ["direction", "amount"] });

    const storedBalance = Money.from({ amount: wallet.balance, currency: wallet.currency });
    const calculatedBalance = entries.reduce((balance, entry) => {
      const amount = Money.from({ amount: entry.amount, currency: wallet.currency });
      return entry.direction === LedgerDirection.Credit ? balance.add(amount) : balance.subtract(amount);
    }, Money.zero(wallet.currency));
    const difference = storedBalance.subtract(calculatedBalance);
    const consistent = difference.isZero();

    if (!consistent) {
      this.metrics.increment(Metric.reconciliationMismatches);
      logger.error("wallet_reconciliation_mismatch", { walletId, checkedEntries: entries.length });
    }

    return {
      walletId,
      storedBalance: storedBalance.toJSON(),
      calculatedBalance: calculatedBalance.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: entries.length,
    };
  }

  private async findWallet(walletId: string): Promise<WalletRecord> {
    const wallet = await this.database.entityManager().findOne(WalletRecord, { id: walletId });
    if (!wallet) throw new WalletNotFoundError();
    return wallet;
  }

  private async findTransaction(where: FilterQuery<WagerTransactionRecord>): Promise<TransactionView> {
    const transaction = await this.database
      .entityManager()
      .findOne(WagerTransactionRecord, where, { populate: ["wallet"] });
    if (!transaction) throw new TransactionNotFoundError();
    return toTransactionView(transaction);
  }
}

function money(amount: string, currency: string): MoneyProps {
  return Money.from({ amount, currency }).toJSON();
}

function toLedgerEntryView(entry: LedgerEntryRecord): LedgerEntryView {
  return {
    id: entry.id,
    transactionId: entry.transactionId,
    direction: entry.direction,
    money: money(entry.amount, entry.currency),
    balanceBefore: money(entry.balanceBefore, entry.currency),
    balanceAfter: money(entry.balanceAfter, entry.currency),
    createdAt: entry.createdAt.toISOString(),
  };
}

function toTransactionView(transaction: WagerTransactionRecord): TransactionView {
  return {
    transactionId: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    walletId: transaction.wallet.id,
    kind: transaction.kind,
    status: transaction.status,
    money: money(transaction.amount, transaction.currency),
    ...(transaction.resultBalance ? { balance: money(transaction.resultBalance, transaction.wallet.currency) } : {}),
    ...(transaction.referenceExternalTransactionId
      ? { referenceExternalTransactionId: transaction.referenceExternalTransactionId }
      : {}),
    ...(transaction.referenceTransactionId ? { referenceTransactionId: transaction.referenceTransactionId } : {}),
    ...(transaction.failureCode ? { failureCode: transaction.failureCode } : {}),
    createdAt: transaction.createdAt.toISOString(),
    ...(transaction.processedAt ? { processedAt: transaction.processedAt.toISOString() } : {}),
  };
}

function encodeCursor(entry: LedgerEntryRecord): string {
  const cursor = { createdAt: entry.createdAt.toISOString(), id: entry.id };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(cursor: string): LedgerCursor {
  try {
    const decoded = ledgerCursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return { createdAt: new Date(decoded.createdAt), id: decoded.id };
  } catch {
    throw new InvalidCursorError();
  }
}
