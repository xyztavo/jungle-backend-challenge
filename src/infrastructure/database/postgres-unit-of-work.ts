import { setTimeout as sleep } from "node:timers/promises";
import { Injectable } from "@nestjs/common";
import { type Repositories, UnitOfWork } from "../../application/ports";
import { logger } from "../../observability/logger";
import { Metric, MetricsService } from "../../observability/metrics.service";
import { inChildSpan } from "../../observability/tracing";
import { isLockConflict } from "../transient-failure";
import { DatabaseService } from "./database.service";
import { PostgresInboxRepository } from "./repositories/inbox.repository";
import { PostgresLedgerRepository } from "./repositories/ledger.repository";
import { PostgresOutboxRepository } from "./repositories/outbox.repository";
import { PostgresWagerTransactionRepository } from "./repositories/wager-transaction.repository";
import { PostgresWalletRepository } from "./repositories/wallet.repository";

const SET_LOCK_TIMEOUT = "SET LOCAL lock_timeout = '5s'";
const MAX_ATTEMPTS = 3;

@Injectable()
export class PostgresUnitOfWork extends UnitOfWork {
  constructor(
    private readonly database: DatabaseService,
    private readonly metrics: MetricsService,
  ) {
    super();
  }

  async run<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await inChildSpan("db.transaction", { "db.system": "postgresql", "db.transaction.attempt": attempt }, () =>
          this.runOnce(work),
        );
      } catch (error) {
        if (!isLockConflict(error)) throw error;

        this.metrics.increment(Metric.lockConflicts);
        logger.warn("wallet_lock_conflict", { attempt, errorCode: String((error as { code: string }).code) });
        if (attempt >= MAX_ATTEMPTS) throw error;

        this.metrics.increment(Metric.retries, { operation: "lock" });
        await sleep(20 * attempt + Math.random() * 30);
      }
    }
  }

  private runOnce<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return this.database.transactional(async (em) => {
      await em.execute(SET_LOCK_TIMEOUT);
      return work({
        wallets: new PostgresWalletRepository(em),
        transactions: new PostgresWagerTransactionRepository(em),
        ledger: new PostgresLedgerRepository(em),
        inbox: new PostgresInboxRepository(em),
        outbox: new PostgresOutboxRepository(em),
      });
    });
  }
}
