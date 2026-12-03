import { setTimeout as sleep } from "node:timers/promises";
import { Injectable, type OnModuleDestroy, type OnApplicationBootstrap } from "@nestjs/common";
import { WageringService } from "../../application/wagering.service";
import { describeError, logger } from "../../observability/logger";
import { workersEnabled } from "./workers-enabled";

const POLL_INTERVAL_MS = 1000;

@Injectable()
export class PendingReferenceWorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private running = false;
  private loop?: Promise<void>;

  constructor(private readonly wagering: WageringService) {}

  onApplicationBootstrap(): void {
    if (!workersEnabled()) return;
    this.running = true;
    this.loop = this.run();
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        await this.wagering.retryPendingReferences();
      } catch (error) {
        logger.error("pending_reference_worker_failed", describeError(error));
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }
}
