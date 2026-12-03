import type { NextFunction, Request, Response } from "express";
import { startServerSpan } from "../observability/tracing";

export function tracingMiddleware(request: Request, response: Response, next: NextFunction): void {
  const span = startServerSpan(`${request.method} ${request.path}`, request.headers, {
    "http.request.method": request.method,
    "url.path": request.path,
  });

  response.on("finish", () => {
    const route: string | undefined = request.route?.path;
    span.end({
      name: `${request.method} ${route ?? request.path}`,
      attributes: { "http.route": route, "http.response.status_code": response.statusCode },
      failed: response.statusCode >= 500,
    });
  });

  span.run(next);
}
