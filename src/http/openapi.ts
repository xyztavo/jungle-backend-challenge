import type { INestApplication } from "@nestjs/common";
import { type OpenAPIObject, SwaggerModule } from "@nestjs/swagger";
import { z } from "zod";
import { createWalletRequestSchema, moneySchema, wagerRequestSchema } from "../application/requests";
import { FailureCode } from "../domain/failure-code";
import { LedgerDirection } from "../domain/ledger-entry";
import { WagerTransactionKind, WagerTransactionStatus } from "../domain/wager-transaction";

const signedMoneySchema = moneySchema.extend({ amount: z.string().regex(/^-?(0|[1-9]\d*)\.\d{2}$/) });

const walletSchema = z.object({
  id: z.uuid(),
  playerId: z.uuid(),
  balance: moneySchema,
  version: z.int().min(1),
});

const wagerResultSchema = z.object({
  transactionId: z.uuid(),
  status: z.enum(WagerTransactionStatus),
  balance: moneySchema,
  idempotentReplay: z.boolean(),
  failureCode: z.enum(FailureCode).optional(),
});

const transactionSchema = z.object({
  transactionId: z.uuid(),
  providerId: z.string(),
  externalTransactionId: z.string(),
  walletId: z.uuid(),
  kind: z.enum(WagerTransactionKind),
  status: z.enum(WagerTransactionStatus),
  money: moneySchema,
  balance: moneySchema.optional(),
  referenceExternalTransactionId: z.string().optional(),
  referenceTransactionId: z.uuid().optional(),
  failureCode: z.enum(FailureCode).optional(),
  createdAt: z.iso.datetime(),
  processedAt: z.iso.datetime().optional(),
});

const ledgerPageSchema = z.object({
  entries: z.array(
    z.object({
      id: z.uuid(),
      transactionId: z.uuid(),
      direction: z.enum(LedgerDirection),
      money: moneySchema,
      balanceBefore: moneySchema,
      balanceAfter: moneySchema,
      createdAt: z.iso.datetime(),
    }),
  ),
  nextCursor: z.string().optional(),
});

const reconciliationSchema = z.object({
  walletId: z.uuid(),
  storedBalance: moneySchema,
  calculatedBalance: moneySchema,
  difference: signedMoneySchema,
  consistent: z.boolean(),
  checkedEntries: z.int(),
});

const readinessSchema = z.object({
  status: z.enum(["ready", "not_ready"]),
  postgres: z.enum(["ok", "unavailable"]),
  sqs: z.enum(["ok", "unavailable"]),
});

const errorSchema = z.object({
  statusCode: z.int(),
  code: z.string(),
  message: z.string(),
  correlationId: z.string(),
});

const schemas = {
  CreateWalletRequest: createWalletRequestSchema,
  WagerRequest: wagerRequestSchema,
  Wallet: walletSchema,
  WagerResult: wagerResultSchema,
  Transaction: transactionSchema,
  LedgerPage: ledgerPageSchema,
  Reconciliation: reconciliationSchema,
  Readiness: readinessSchema,
  Error: errorSchema,
};

type SchemaName = keyof typeof schemas;

const authenticated = [{ bearer: [] }];

const correlationIdHeader = {
  name: "X-Correlation-Id",
  in: "header",
  required: false,
  description: "Propagado para logs e eventos. Gerado pelo servidor quando ausente.",
  schema: { type: "string", maxLength: 128 },
};

const idempotencyKeyHeader = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  description: "Mesma chave e mesmo payload devolvem o resultado original. Mesma chave com outro payload devolve 409.",
  schema: { type: "string", maxLength: 512 },
};

function pathParameter(name: string, format?: "uuid") {
  return { name, in: "path", required: true, schema: { type: "string", ...(format && { format }) } };
}

function jsonContent(schema: SchemaName) {
  return { "application/json": { schema: { $ref: `#/components/schemas/${schema}` } } };
}

function jsonBody(schema: SchemaName) {
  return { required: true, content: jsonContent(schema) };
}

function jsonResponse(description: string, schema: SchemaName) {
  return { description, content: jsonContent(schema) };
}

const errors = {
  400: jsonResponse("Payload, parâmetro ou cursor inválido", "Error"),
  401: jsonResponse("Token ausente, expirado ou inválido", "Error"),
  403: jsonResponse("O provedor do token não é o provedor da requisição", "Error"),
  404: jsonResponse("Não encontrado", "Error"),
  409: jsonResponse("Conflito de idempotência ou recurso já existente", "Error"),
  503: jsonResponse("Banco, fila ou lock indisponível. Reenviar com a mesma chave é seguro.", "Error"),
};

const paths = {
  "/wallets": {
    post: {
      tags: ["wallets"],
      summary: "Cria uma carteira com saldo inicial",
      security: authenticated,
      parameters: [correlationIdHeader],
      requestBody: jsonBody("CreateWalletRequest"),
      responses: {
        201: jsonResponse("Carteira criada", "Wallet"),
        400: errors[400],
        401: errors[401],
        409: errors[409],
      },
    },
  },
  "/wallets/{walletId}": {
    get: {
      tags: ["wallets"],
      summary: "Saldo e versão da carteira",
      security: authenticated,
      parameters: [pathParameter("walletId", "uuid")],
      responses: { 200: jsonResponse("Carteira", "Wallet"), 400: errors[400], 401: errors[401], 404: errors[404] },
    },
  },
  "/wallets/{walletId}/ledger": {
    get: {
      tags: ["wallets"],
      summary: "Lançamentos do ledger, do mais recente para o mais antigo",
      security: authenticated,
      parameters: [
        pathParameter("walletId", "uuid"),
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
        { name: "cursor", in: "query", required: false, description: "Valor de nextCursor da página anterior", schema: { type: "string" } },
      ],
      responses: { 200: jsonResponse("Página do ledger", "LedgerPage"), 400: errors[400], 401: errors[401], 404: errors[404] },
    },
  },
  "/wallets/{walletId}/reconciliation": {
    post: {
      tags: ["wallets"],
      summary: "Compara o saldo gravado com a soma do ledger, sem corrigir nada",
      security: authenticated,
      parameters: [pathParameter("walletId", "uuid")],
      responses: { 200: jsonResponse("Relatório", "Reconciliation"), 400: errors[400], 401: errors[401], 404: errors[404] },
    },
  },
  "/wagering/transactions": {
    post: {
      tags: ["wagering"],
      summary: "Envia BET, WIN, LOSS, REFUND ou ROLLBACK",
      security: authenticated,
      parameters: [idempotencyKeyHeader, correlationIdHeader],
      requestBody: jsonBody("WagerRequest"),
      responses: {
        200: jsonResponse("Replay: mesma chave e mesmo payload, devolve o resultado original", "WagerResult"),
        201: jsonResponse("Transação processada", "WagerResult"),
        202: jsonResponse("Aguardando a transação de referência", "WagerResult"),
        422: jsonResponse("Rejeitada por regra de negócio, veja failureCode", "WagerResult"),
        ...errors,
      },
    },
  },
  "/wagering/transactions/{transactionId}": {
    get: {
      tags: ["wagering"],
      summary: "Consulta pelo id interno",
      security: authenticated,
      parameters: [pathParameter("transactionId", "uuid")],
      responses: { 200: jsonResponse("Transação", "Transaction"), 400: errors[400], 401: errors[401], 404: errors[404] },
    },
  },
  "/providers/{providerId}/wagering/transactions/{externalTransactionId}": {
    get: {
      tags: ["wagering"],
      summary: "Consulta pelo id do provedor",
      security: authenticated,
      parameters: [pathParameter("providerId"), pathParameter("externalTransactionId")],
      responses: {
        200: jsonResponse("Transação", "Transaction"),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    },
  },
  "/health/live": {
    get: {
      tags: ["operations"],
      summary: "O processo está de pé",
      responses: { 200: { description: "Vivo" } },
    },
  },
  "/health/ready": {
    get: {
      tags: ["operations"],
      summary: "PostgreSQL e SQS respondem",
      responses: { 200: jsonResponse("Pronto", "Readiness"), 503: jsonResponse("Alguma dependência falhou", "Readiness") },
    },
  },
  "/metrics": {
    get: {
      tags: ["operations"],
      summary: "Métricas no formato Prometheus",
      responses: { 200: { description: "Métricas", content: { "text/plain": { schema: { type: "string" } } } } },
    },
  },
};

export function buildOpenApiDocument(): OpenAPIObject {
  const componentSchemas = Object.fromEntries(
    Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema)]),
  );

  return {
    openapi: "3.1.0",
    info: {
      title: "Jungle Wagering Processor",
      version: "1.0.0",
      description:
        "Processa apostas de provedores de jogos com saldo, ledger imutável e idempotência. " +
        "Valores monetários são strings decimais com duas casas, como \"25.00\".",
    },
    tags: [
      { name: "wallets", description: "Carteiras, ledger e reconciliação" },
      { name: "wagering", description: "Transações de aposta" },
      { name: "operations", description: "Health checks e métricas, sem autenticação" },
    ],
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
      schemas: componentSchemas,
    },
  } as OpenAPIObject;
}

export function setUpOpenApi(app: INestApplication): void {
  SwaggerModule.setup("docs", app, buildOpenApiDocument());
}
