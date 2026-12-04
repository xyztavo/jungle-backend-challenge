# Jungle Wagering Processor

[![CI](https://github.com/xyztavo/jungle-backend-challenge/actions/workflows/ci.yml/badge.svg)](https://github.com/xyztavo/jungle-backend-challenge/actions/workflows/ci.yml)

Serviço NestJS que processa apostas de provedores de jogos: saldo da carteira, ledger imutável, idempotência, filas SQS e outbox transacional.

- [Enunciado do desafio](CHALLENGE.md)
- [Decisões de arquitetura](ARCHITECTURE.md)
- [Teste de carga](docs/LOAD_TEST.md)

## Requisitos

Bun 1.x e Docker Compose.

## Subir o ambiente

```sh
cp .env.example .env
docker compose up --build -d
```

O Compose sobe PostgreSQL, LocalStack (filas SQS), Keycloak e 3 réplicas da API, em `http://localhost:3000`, `3001` e `3002`. Cada réplica roda as migrations ao iniciar. Use `APP_REPLICAS=1` para subir só uma.

```sh
curl localhost:3000/health/live
curl localhost:3000/health/ready
curl localhost:3000/metrics
```

Para parar: `docker compose down`.

### Observabilidade (opcional)

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile observability up --build -d
```

| Serviço | Endereço |
|---|---|
| Swagger UI | http://localhost:3000/docs (sempre disponível) |
| Grafana, com o dashboard já carregado | http://localhost:3100 (login `admin`/`admin`, ou anônimo só leitura) |
| Prometheus | http://localhost:9090 |
| Jaeger (traces) | http://localhost:16686 |

Sem essa variável, o tracing fica desligado.

Para rodar a API fora do Docker, com os serviços do Compose de pé:

```sh
bun install
bun run db:migrate
bun run start:dev
```

## Usar a API

Pegue um token do Keycloak local:

```sh
TOKEN=$(curl -s -X POST localhost:8080/realms/jungle/protocol/openid-connect/token \
  -d grant_type=password -d client_id=jungle-dev \
  -d username=provider-a -d password=provider-a | jq -r .access_token)
```

Crie uma carteira e envie uma aposta:

```sh
curl -s localhost:3000/wallets -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"playerId":"3f8e6d9c-1b2a-4c5d-8e7f-0a1b2c3d4e5f","initialBalance":{"amount":"100.00","currency":"BRL"}}'

curl -s localhost:3000/wagering/transactions -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" -H "idempotency-key: provider-a:tx-1" \
  -d '{"providerId":"provider-a","externalTransactionId":"tx-1","playerId":"3f8e6d9c-1b2a-4c5d-8e7f-0a1b2c3d4e5f","walletId":"<id da carteira>","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
```

| Método | Rota | Descrição |
|---|---|---|
| POST | `/wallets` | cria carteira |
| GET | `/wallets/:id` | saldo e versão |
| GET | `/wallets/:id/ledger?limit=&cursor=` | lançamentos, paginados |
| POST | `/wallets/:id/reconciliation` | compara saldo com o ledger |
| POST | `/wagering/transactions` | envia BET, WIN, LOSS, REFUND ou ROLLBACK |
| GET | `/wagering/transactions/:id` | consulta por id interno |
| GET | `/providers/:providerId/wagering/transactions/:externalId` | consulta pelo id do provedor |
| GET | `/health/live`, `/health/ready`, `/metrics` | públicos |
| GET | `/docs`, `/docs-json` | Swagger UI e especificação OpenAPI, públicos |

No Swagger UI, o botão Authorize aceita o token e libera as rotas protegidas.

As mesmas transações podem chegar pela fila `wager-transactions.fifo`. Os eventos saem na fila `wager-events.fifo`. O formato está em [ARCHITECTURE.md](ARCHITECTURE.md).

## Testar

```sh
bun run typecheck
bun run build
bun run test
```

`bun run test` roda os testes unitários, que não precisam de banco.

Os testes de integração usam PostgreSQL e LocalStack de verdade. Suba o Compose e rode:

```sh
env TEST_DATABASE_URL=postgresql://jungle:jungle@localhost:5432/jungle \
  TEST_SQS_ENDPOINT=http://localhost:4566 bun run test:integration
```

Sem essas variáveis, os testes de integração aparecem como ignorados. Cada arquivo cria um banco e filas temporários, então o usuário do banco precisa poder criar e remover bancos.

Teste de carga no núcleo, com as mesmas variáveis:

```sh
env TEST_DATABASE_URL=postgresql://jungle:jungle@localhost:5432/jungle \
  TEST_SQS_ENDPOINT=http://localhost:4566 bun run test:load
```

Teste de carga via HTTP, com k6 em Docker, contra as 3 réplicas do Compose:

```sh
docker compose up --build -d
bun run test:load:http
RATE=400 DURATION=2m bun run test:load:http
```

O CI roda typecheck, build, testes unitários, testes de integração, uma rodada curta do teste de carga e o build da imagem a cada push e pull request.

### Organização dos testes

```
test/
  unit/          regras de domínio e casos de uso, sem infraestrutura
  integration/   PostgreSQL e SQS reais: migrations, concorrência, consumidor, outbox, queda de processo, API HTTP
    processes/   scripts que rodam em processos separados nos testes de concorrência e queda
  load/          teste de carga
```

## Configuração

Todas as variáveis estão em `.env.example`. As principais:

| Variável | Padrão | Uso |
|---|---|---|
| `DATABASE_URL` | local | conexão PostgreSQL |
| `DATABASE_POOL_SIZE` | 10 | conexões por instância |
| `WAGER_QUEUE_URL`, `WAGER_DLQ_URL`, `WAGER_EVENTS_QUEUE_URL` | LocalStack | filas |
| `SQS_VISIBILITY_TIMEOUT_SECONDS` | 60 | tempo que a mensagem fica invisível enquanto é processada |
| `WORKERS_ENABLED` | true | `false` desliga consumidor, outbox e retry de referências na instância |
| `OIDC_ISSUER`, `OIDC_JWKS_URI`, `OIDC_AUDIENCE` | Keycloak local | validação do token |
| `LOG_LEVEL` | info | `silent` desliga os logs |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | vazio | liga o tracing e envia os spans por OTLP/HTTP |

## Keycloak local

O realm `jungle` é importado pelo Compose. Use o cliente `jungle-dev` e o usuário `provider-a` com senha `provider-a`. O console administrativo fica em `http://localhost:8080/admin`, com usuário e senha `admin`.

Essas credenciais são só para desenvolvimento.
