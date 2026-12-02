import { type ArgumentsHost, Catch, type ExceptionFilter } from "@nestjs/common";
import type { Request, Response } from "express";
import { describeError, logger } from "../observability/logger";
import { correlationIdOf } from "./correlation-id";
import { toHttpError } from "./http-mapping";

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const request = host.switchToHttp().getRequest<Request>();
    const response = host.switchToHttp().getResponse<Response>();
    const correlationId = correlationIdOf(request);
    const { status, code, message } = toHttpError(error);

    if (status >= 500) {
      logger.error("http_request_failed", { correlationId, path: request.path, status, ...describeError(error) });
    }
    response.status(status).json({ statusCode: status, code, message, correlationId });
  }
}
