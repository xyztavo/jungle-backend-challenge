import { Module } from "@nestjs/common";
import { UnitOfWork } from "./application/ports";
import { WageringService } from "./application/wagering.service";
import { AuthGuard } from "./http/auth.guard";
import { HealthController } from "./http/health.controller";
import { MetricsController } from "./http/metrics.controller";
import { WageringController } from "./http/wagering.controller";
import { WalletsController } from "./http/wallets.controller";
import { DatabaseService } from "./infrastructure/database/database.service";
import { PostgresUnitOfWork } from "./infrastructure/database/postgres-unit-of-work";
import { WalletQueryService } from "./infrastructure/database/wallet-query.service";
import { OutboxPublisherService } from "./infrastructure/messaging/outbox-publisher.service";
import { PendingReferenceWorkerService } from "./infrastructure/messaging/pending-reference-worker.service";
import { SqsService } from "./infrastructure/messaging/sqs.service";
import { WagerConsumerService } from "./infrastructure/messaging/wager-consumer.service";
import { MetricsService } from "./observability/metrics.service";
import { TracingLifecycle } from "./observability/tracing";

@Module({
  controllers: [WalletsController, WageringController, HealthController, MetricsController],
  providers: [
    DatabaseService,
    MetricsService,
    SqsService,
    { provide: UnitOfWork, useClass: PostgresUnitOfWork },
    WageringService,
    WalletQueryService,
    AuthGuard,
    WagerConsumerService,
    OutboxPublisherService,
    PendingReferenceWorkerService,
    TracingLifecycle,
  ],
})
export class AppModule {}
