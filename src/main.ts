import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { ApiExceptionFilter } from "./http/api-exception.filter";
import { logger } from "./observability/logger";

const app = await NestFactory.create(AppModule, { logger: false });
app.useGlobalFilters(new ApiExceptionFilter());
app.enableShutdownHooks();

const port = Number(process.env.PORT ?? 3000);
await app.listen(port, "0.0.0.0");
logger.info("application_started", { port });
