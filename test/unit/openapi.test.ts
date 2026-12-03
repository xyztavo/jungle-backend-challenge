import "reflect-metadata";
import { describe, expect, test } from "bun:test";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { HealthController } from "../../src/http/health.controller";
import { MetricsController } from "../../src/http/metrics.controller";
import { buildOpenApiDocument } from "../../src/http/openapi";
import { WageringController } from "../../src/http/wagering.controller";
import { WalletsController } from "../../src/http/wallets.controller";

type ControllerClass = new (...args: never[]) => object;

interface ObjectSchema {
  properties: Record<string, { enum?: string[] }>;
  required: string[];
}

function toOpenApiPath(...parts: string[]): string {
  const segments = parts
    .flatMap((part) => part.split("/"))
    .filter(Boolean)
    .map((segment) => (segment.startsWith(":") ? `{${segment.slice(1)}}` : segment));
  return `/${segments.join("/")}`;
}

function routesOf(controller: ControllerClass): string[] {
  const basePath: string = Reflect.getMetadata(PATH_METADATA, controller);
  const prototype = controller.prototype as Record<string, unknown>;

  return Object.getOwnPropertyNames(prototype)
    .map((name) => prototype[name])
    .filter((handler): handler is object => typeof handler === "function" && Reflect.hasMetadata(METHOD_METADATA, handler))
    .map((handler) => {
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod].toLowerCase();
      return `${method} ${toOpenApiPath(basePath, Reflect.getMetadata(PATH_METADATA, handler))}`;
    });
}

describe("OpenAPI document", () => {
  const document = buildOpenApiDocument();
  const schemas = document.components?.schemas ?? {};

  test("documents exactly the routes the controllers expose", () => {
    const exposed = [WalletsController, WageringController, HealthController, MetricsController].flatMap(routesOf);
    const documented = Object.entries(document.paths).flatMap(([path, operations]) =>
      Object.keys(operations).map((method) => `${method} ${path}`),
    );

    expect(documented.sort()).toEqual(exposed.sort());
  });

  test("request bodies come from the same zod schemas used for validation", () => {
    const wagerRequest = schemas.WagerRequest as unknown as ObjectSchema;

    expect(wagerRequest.properties.kind.enum).toEqual(["BET", "WIN", "LOSS", "REFUND", "ROLLBACK"]);
    expect(wagerRequest.required).not.toContain("referenceExternalTransactionId");
    expect(wagerRequest.required).toContain("money");
  });

  test("every reference points to a declared schema", () => {
    const references = [...JSON.stringify(document).matchAll(/#\/components\/schemas\/(\w+)/g)].map((match) => match[1]);

    expect(references.length).toBeGreaterThan(0);
    for (const name of references) expect(schemas).toHaveProperty(name);
  });
});
