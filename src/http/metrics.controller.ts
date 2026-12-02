import { Controller, Get, Header } from "@nestjs/common";
import { MetricsService } from "../observability/metrics.service";

@Controller("metrics")
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header("Content-Type", "text/plain; version=0.0.4")
  render(): string {
    return this.metrics.render();
  }
}
