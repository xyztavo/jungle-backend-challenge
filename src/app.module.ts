import { Module } from "@nestjs/common";
import { UnitOfWork } from "./application/ports";
import { WageringService } from "./application/wagering.service";
import { AuthGuard } from "./http/auth.guard";
import { HealthController } from "./http/health.controller";
import { WageringController } from "./http/wagering.controller";
import { WalletsController } from "./http/wallets.controller";
import { DatabaseService } from "./infrastructure/database/database.service";
import { PostgresUnitOfWork } from "./infrastructure/database/postgres-unit-of-work";
import { WalletQueryService } from "./infrastructure/database/wallet-query.service";
import { MetricsService } from "./observability/metrics.service";

@Module({
  controllers: [WalletsController, WageringController, HealthController],
  providers: [
    DatabaseService,
    MetricsService,
    { provide: UnitOfWork, useClass: PostgresUnitOfWork },
    WageringService,
    WalletQueryService,
    AuthGuard,
  ],
})
export class AppModule {}
