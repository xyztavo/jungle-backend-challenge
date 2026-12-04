import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { AppModule } from "../../src/app.module";
import { ApiExceptionFilter } from "../../src/http/api-exception.filter";
import { setUpOpenApi } from "../../src/http/openapi";
import { tracingMiddleware } from "../../src/http/tracing.middleware";
import { createTestQueues, databaseUrl, describeWithDatabaseAndSqs, queueEnvConfig, startApp, type TestQueues } from "./support";

describeWithDatabaseAndSqs("HTTP API", () => {
  let app: INestApplication;
  let jwks: ReturnType<typeof Bun.serve>;
  let queues: TestQueues;
  let baseUrl: string;
  let token: string;
  const issuer = "http://issuer.test/realms/jungle";

  beforeAll(async () => {
    await (await startApp()).close();
    queues = await createTestQueues();

    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const publicJwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
    jwks = Bun.serve({ port: 0, fetch: () => Response.json({ keys: [publicJwk] }) });
    const sign = (providerId: string) =>
      new SignJWT({ provider_id: providerId })
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .setIssuer(issuer)
        .setAudience("jungle-api")
        .setSubject(`service-account-${providerId}`)
        .setExpirationTime("10m")
        .sign(privateKey);
    token = await sign("provider-a");

    Object.assign(process.env, {
      DATABASE_URL: databaseUrl,
      WORKERS_ENABLED: "false",
      OIDC_ISSUER: issuer,
      OIDC_AUDIENCE: "jungle-api",
      OIDC_JWKS_URI: `http://localhost:${jwks.port}/certs`,
      ...queueEnvConfig(queues.config),
    });

    app = await NestFactory.create(AppModule, { logger: false });
    app.use(tracingMiddleware);
    app.useGlobalFilters(new ApiExceptionFilter());
    setUpOpenApi(app);
    await app.listen(0);
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    jwks?.stop(true);
    await queues?.close();
  });

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text };
  }

  async function createWallet(amount = "100.00") {
    const playerId = randomUUID();
    const response = await call("POST", "/wallets", { playerId, initialBalance: { amount, currency: "BRL" } });
    return { playerId, walletId: response.body.id as string, response };
  }

  function bet(wallet: { playerId: string; walletId: string }, overrides: Record<string, unknown> = {}) {
    return {
      providerId: "provider-a",
      externalTransactionId: `tx-${randomUUID()}`,
      playerId: wallet.playerId,
      walletId: wallet.walletId,
      roundId: "round-987",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "25.00", currency: "BRL" },
      ...overrides,
    };
  }

  const submit = (body: ReturnType<typeof bet>, key = `provider-a:${body.externalTransactionId}`) =>
    call("POST", "/wagering/transactions", body, { "idempotency-key": key });

  test("health checks are public", async () => {
    expect((await fetch(`${baseUrl}/health/live`)).status).toBe(200);
    const ready = await fetch(`${baseUrl}/health/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready", postgres: "ok", sqs: "ok" });
  });

  test("business endpoints need a valid token", async () => {
    expect((await call("GET", `/wallets/${randomUUID()}`, undefined, { authorization: "" })).status).toBe(401);
    expect((await call("GET", `/wallets/${randomUUID()}`, undefined, { authorization: "Bearer forged" })).status).toBe(401);
  });

  test("creates a wallet and refuses a duplicate", async () => {
    const { playerId, response } = await createWallet("1000.00");
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ playerId, balance: { amount: "1000.00", currency: "BRL" }, version: 1 });

    const duplicate = await call("POST", "/wallets", { playerId, initialBalance: { amount: "1.00", currency: "BRL" } });
    expect(duplicate).toMatchObject({ status: 409, body: { code: "WALLET_ALREADY_EXISTS" } });
  });

  test("each outcome of a submission has its own status code", async () => {
    const wallet = await createWallet();
    const request = bet(wallet);

    expect(await submit(request)).toMatchObject({ status: 201, body: { status: "PROCESSED", balance: { amount: "75.00" }, idempotentReplay: false } });
    expect(await submit(request)).toMatchObject({ status: 200, body: { idempotentReplay: true, balance: { amount: "75.00" } } });
    expect(await submit({ ...request, money: { amount: "26.00", currency: "BRL" } })).toMatchObject({
      status: 409,
      body: { code: "IDEMPOTENCY_KEY_REUSED" },
    });
    expect(await submit(bet(wallet, { money: { amount: "500.00", currency: "BRL" } }))).toMatchObject({
      status: 422,
      body: { status: "REJECTED", failureCode: "INSUFFICIENT_FUNDS" },
    });
    expect(await submit(bet(wallet, { kind: "REFUND", referenceExternalTransactionId: "not-yet" }))).toMatchObject({
      status: 202,
      body: { status: "PENDING_REFERENCE" },
    });
    expect(await submit(bet(wallet, { money: { amount: "1.5", currency: "BRL" } }))).toMatchObject({
      status: 400,
      body: { code: "INVALID_PAYLOAD" },
    });
    expect(await submit(bet(wallet, { kind: "OPENING" }))).toMatchObject({ status: 400 });
    expect(await call("POST", "/wagering/transactions", bet(wallet))).toMatchObject({
      status: 400,
      body: { code: "IDEMPOTENCY_KEY_REQUIRED" },
    });
    expect(await submit(bet({ ...wallet, walletId: randomUUID() }))).toMatchObject({ status: 404, body: { code: "WALLET_NOT_FOUND" } });
    expect(await submit(bet(wallet, { providerId: "provider-b" }))).toMatchObject({
      status: 403,
      body: { code: "PROVIDER_IDENTITY_MISMATCH" },
    });
  });

  test("queries, ledger and reconciliation", async () => {
    const wallet = await createWallet();
    const request = bet(wallet);
    const submitted = await submit(request);

    expect(await call("GET", `/wallets/${wallet.walletId}`)).toMatchObject({ status: 200, body: { balance: { amount: "75.00" }, version: 2 } });
    expect(await call("GET", `/wagering/transactions/${submitted.body.transactionId}`)).toMatchObject({
      status: 200,
      body: { status: "PROCESSED", kind: "BET" },
    });
    expect(await call("GET", `/providers/provider-a/wagering/transactions/${request.externalTransactionId}`)).toMatchObject({
      status: 200,
      body: { transactionId: submitted.body.transactionId },
    });
    expect((await call("GET", `/providers/provider-b/wagering/transactions/${request.externalTransactionId}`)).status).toBe(403);

    const ledger = await call("GET", `/wallets/${wallet.walletId}/ledger?limit=1`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.entries).toHaveLength(1);
    const nextPage = await call("GET", `/wallets/${wallet.walletId}/ledger?limit=1&cursor=${ledger.body.nextCursor}`);
    expect(nextPage.body.entries[0].direction).toBe("CREDIT");

    expect(await call("POST", `/wallets/${wallet.walletId}/reconciliation`)).toMatchObject({
      status: 200,
      body: { consistent: true, checkedEntries: 2, difference: { amount: "0.00" } },
    });
    expect((await call("GET", "/wallets/not-a-uuid")).status).toBe(400);
    expect((await call("GET", `/wagering/transactions/${randomUUID()}`)).status).toBe(404);
  });

  test("the OpenAPI document and Swagger UI are public", async () => {
    const spec = await fetch(`${baseUrl}/docs-json`);
    expect(spec.status).toBe(200);
    const document = (await spec.json()) as { paths: Record<string, unknown> };
    expect(Object.keys(document.paths)).toContain("/wagering/transactions");

    const ui = await fetch(`${baseUrl}/docs`);
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain("swagger");
  });

  test("metrics are exposed in Prometheus format", async () => {
    const response = await fetch(`${baseUrl}/metrics`);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain('wager_transactions_total{status="PROCESSED"}');
    expect(text).toContain("wallet_lock_wait_seconds_bucket");
  });
});
