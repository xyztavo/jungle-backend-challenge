import { Controller, Get, Res } from "@nestjs/common";
import type { Response } from "express";
import { DatabaseService } from "../infrastructure/database/database.service";
import { SqsService } from "../infrastructure/messaging/sqs.service";

@Controller("health")
export class HealthController {
  constructor(
    private readonly database: DatabaseService,
    private readonly sqs: SqsService,
  ) {}

  @Get("live")
  live() {
    return { status: "ok" };
  }

  @Get("ready")
  async ready(@Res({ passthrough: true }) response: Response) {
    const [postgres, sqs] = await Promise.all([check(() => this.database.ready()), check(() => this.sqs.ready())]);
    const ready = postgres === "ok" && sqs === "ok";
    response.status(ready ? 200 : 503);
    return { status: ready ? "ready" : "not_ready", postgres, sqs };
  }
}

async function check(probe: () => Promise<void>): Promise<"ok" | "unavailable"> {
  try {
    await probe();
    return "ok";
  } catch {
    return "unavailable";
  }
}
