import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { ApiExceptionFilter } from "./http/api-exception.filter";
import { setUpOpenApi } from "./http/openapi";
import { tracingMiddleware } from "./http/tracing.middleware";
import { logger } from "./observability/logger";
import { startTracing } from "./observability/tracing";

startTracing();

const app = await NestFactory.create(AppModule, { logger: false });
app.use(tracingMiddleware);
app.useGlobalFilters(new ApiExceptionFilter());
setUpOpenApi(app);
app.enableShutdownHooks();

const port = Number(process.env.PORT ?? 3000);
await app.listen(port, "0.0.0.0");
logger.info("application_started", { port });
