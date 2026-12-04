# Arquitetura

Provedores de jogos enviam transações (BET, WIN, REFUND...) e o serviço atualiza o saldo da carteira do jogador. Elas chegam pela API HTTP ou por uma fila SQS, e os dois caminhos usam o mesmo código.

## Fluxo de uma transação

1. A requisição chega em `POST /wagering/transactions` ou na fila.
2. O payload é validado e o token identifica o provedor.
3. O `WageringService` abre uma transação no banco e trava a carteira.
4. As regras do tipo decidem o resultado: processada, rejeitada ou esperando uma referência.
5. Saldo, lançamento no ledger, a transação e os eventos são gravados no mesmo commit.
6. Depois do commit, um worker publica os eventos em outra fila.

## Pastas

```
src/
  domain/          regras de negócio, sem framework
  application/     casos de uso, como o WageringService
  infrastructure/  banco, SQS e workers
  http/            controllers, autenticação e respostas de erro
  observability/   logs, métricas e tracing
```

`domain` não importa NestJS, MikroORM nem AWS. `application` depende só das interfaces de `application/ports.ts`, e os testes unitários usam implementações em memória delas.

## Banco de dados

Cada tabela tem uma entidade do MikroORM em `infrastructure/database/records`. Os repositórios convertem essas entidades para os objetos do domínio e usam a API do `EntityManager`: `findOne`, `find`, `insert`, `nativeUpdate` e o QueryBuilder quando precisam de `ON CONFLICT DO NOTHING`. SQL escrito à mão só aparece nas migrations, onde ficam constraints e triggers, e no `SET LOCAL lock_timeout` da unit of work.

## Erros

Os códigos de erro ficam em enums, um por camada:

- `DomainErrorCode` (`domain/domain-error.ts`): regras das entidades, como valor inválido ou moeda diferente.
- `ApplicationErrorCode` (`application/application-error.ts`): cada código tem sua classe, como `WalletNotFoundError` e `IdempotencyKeyReusedError`. Services e controllers só fazem `throw new WalletNotFoundError()`.
- `HttpErrorCode` (`http/http-mapping.ts`): erros que só existem no HTTP, como token ausente e payload inválido.

O `http-mapping.ts` transforma qualquer um deles na resposta HTTP, e o consumidor da fila usa o mesmo código como motivo da DLQ.

## Dinheiro

Valores chegam como texto com duas casas (`"25.00"`) e são convertidos para `bigint` em centavos. `"25.5"` e `"25.001"` são rejeitados, porque não há arredondamento. No banco, a coluna é `numeric(30,2)`.

## Concorrência

Toda operação começa com `SELECT ... FOR UPDATE` na carteira. Duas apostas na mesma carteira rodam uma depois da outra, e carteiras diferentes rodam em paralelo.

Depois de 5 segundos esperando o lock, ou em caso de deadlock, a transação é repetida até 3 vezes. Se continuar falhando, a API responde 503, e reenviar com a mesma chave é seguro.

## Idempotência

O header `Idempotency-Key` é obrigatório. O serviço guarda um SHA-256 dos campos de negócio junto com a chave.

- Mesma chave e mesmo hash: devolve o resultado original com `idempotentReplay: true`, sem aplicar nada de novo.
- Mesma chave e hash diferente: `409 IDEMPOTENCY_KEY_REUSED`.

## Referências fora de ordem

Um REFUND aponta para um BET. Se o REFUND chegar primeiro, ele fica `PENDING_REFERENCE` e a API responde 202. Um worker tenta de novo com espera crescente por cerca de uma hora. Quando o BET é processado, o REFUND é processado em seguida. Se o prazo acabar, ele é rejeitado com `REFERENCE_NOT_FOUND`.

Uma transação começa em `PENDING` e termina em `PROCESSED` ou `REJECTED`. Quando falta a referência, ela passa por `PENDING_REFERENCE` antes de chegar a um desses dois estados.

## Fila de entrada

- A fila é FIFO, com `MessageGroupId` igual ao `walletId`. Mensagens da mesma carteira chegam em ordem.
- Cada mensagem processada é registrada em `inbox_messages` no mesmo commit do saldo. Se o worker cair antes de apagar a mensagem, ela é entregue de novo, o registro já existe e o saldo não muda outra vez.
- Payload inválido ou carteira inexistente mandam a mensagem direto para a DLQ.
- Banco fora do ar devolve a mensagem para a fila. Na quinta entrega, ela vai para a DLQ.
- Saldo insuficiente e outras rejeições de negócio são gravados e publicados como qualquer resultado. Não vão para a DLQ.

## Outbox

Publicar no SQS direto do caso de uso perderia o evento se o processo caísse entre o commit e o envio. Por isso os eventos são gravados em `outbox_messages` no mesmo commit, e um worker os publica depois.

O worker pega os eventos com `FOR UPDATE SKIP LOCKED`, então várias instâncias publicam em paralelo sem repetir eventos. Um envio que falha é reagendado, e nenhum evento é descartado. Um evento pode ser entregue duas vezes em casos raros, então o consumidor deve ignorar `eventId` repetido.

## Regras no banco

Algumas regras também são constraints e triggers:

- saldo não pode ser negativo;
- mudança de saldo exige um lançamento no ledger no mesmo commit;
- o ledger não aceita UPDATE nem DELETE;
- uma transação só pode ser revertida uma vez.

## Regras de negócio

| Tipo | Referência | Efeito no saldo |
|---|---|---|
| BET | nenhuma | débito |
| WIN | opcional, um BET | crédito |
| LOSS | opcional, um BET | nenhum |
| REFUND | obrigatória, um BET | crédito do mesmo valor |
| ROLLBACK | obrigatória, BET, WIN ou REFUND | desfaz a referência |

- Se chegarem um REFUND e um ROLLBACK para o mesmo BET, o segundo é rejeitado com `REFERENCE_ALREADY_REVERSED`.
- Moeda ou jogador diferente da carteira grava uma transação REJECTED em vez de responder 400, para o provedor poder consultá-la depois.

## Autenticação

O token vem do Keycloak e é validado com `jose`. A claim `provider_id` identifica o provedor, e um `providerId` diferente no payload resulta em 403. Mensagens da fila não têm token: a permissão de escrita na fila já identifica quem envia.

## Encerramento

No `SIGTERM`, os workers terminam a mensagem atual e param, e depois o pool do banco e o cliente SQS são fechados. Se o processo morrer sem aviso, o banco desfaz o que não foi comitado e a mensagem volta para a fila depois do visibility timeout.

## Observabilidade

- Logs em JSON, uma linha por evento, com `correlationId`, `walletId` e `traceId`. Valores e payloads não aparecem nos logs.
- Métricas em `GET /metrics`, no formato Prometheus.
- `docker compose --profile observability up` sobe Prometheus, Grafana e Jaeger já configurados.
- O tracing liga quando `OTEL_EXPORTER_OTLP_ENDPOINT` está definida. Cada requisição aparece no Jaeger com os spans `wager.submit`, `db.transaction` e `wallet.lock`.
- `/health/live` responde enquanto o processo está de pé. `/health/ready` também testa o banco e a fila.

## Documentação da API

O Swagger fica em `/docs`. O documento é gerado dos mesmos schemas zod que validam as requisições, e um teste falha se alguma rota dos controllers não estiver documentada.

## Testes

- `test/unit`: regras de negócio e caso de uso com repositórios em memória. Roda sem Docker.
- `test/integration`: PostgreSQL e SQS reais, cobrindo concorrência, queda de processo, fila e API HTTP.
- `test/load`: teste de carga, descrito em [docs/LOAD_TEST.md](docs/LOAD_TEST.md).

O CI (`.github/workflows/ci.yml`) roda os três e faz o build da imagem Docker.

## Limitações

- Operações na mesma carteira são serializadas. No teste de carga, a carteira mais usada chega a um p99 de quase 1s.
- A reconciliação carrega todos os lançamentos da carteira e soma com `Money`. Para carteiras com milhões de lançamentos, a soma teria que ir para o banco ou ser feita por partes.
- As métricas ficam em memória e zeram quando a instância reinicia.
- `/metrics` e `/docs` são públicos. Em produção, ficariam numa rede interna.
- Inbox e outbox nunca são limpos. Em produção, um job apagaria os registros antigos.
- O status `FAILED` existe no schema e não é usado, porque falhas de infraestrutura fazem rollback e não deixam registro.

## Referência

### Códigos de rejeição

Ficam gravados na transação e voltam com HTTP 422.

| Código | Quando |
|---|---|
| `INSUFFICIENT_FUNDS` | BET maior que o saldo |
| `REVERSAL_WOULD_OVERDRAW` | ROLLBACK de um crédito deixaria o saldo negativo |
| `CURRENCY_MISMATCH` | moeda diferente da carteira |
| `WALLET_PLAYER_MISMATCH` | o jogador não é o dono da carteira |
| `REFERENCE_NOT_FOUND` | a referência não chegou no prazo |
| `REFERENCE_NOT_PROCESSED` | a referência foi rejeitada |
| `INVALID_REFERENCE_KIND` | tipo de referência não permitido, como REFUND de um WIN |
| `REFERENCE_CONTEXT_MISMATCH` | referência de outra carteira, jogador, rodada ou jogo |
| `REFERENCE_AMOUNT_MISMATCH` | valor diferente do da referência |
| `REFERENCE_ALREADY_REVERSED` | a referência já foi revertida |

### Respostas HTTP

| Status | Quando |
|---|---|
| 201 | transação nova processada |
| 200 | replay da mesma requisição |
| 202 | esperando a referência |
| 400 | payload, id ou header inválido |
| 401 | token ausente ou inválido |
| 403 | token de outro provedor |
| 404 | carteira ou transação não encontrada |
| 409 | conflito de idempotência ou carteira já existente |
| 422 | rejeitada por regra de negócio, com `failureCode` |
| 503 | banco ou fila indisponível; reenviar com a mesma chave é seguro |

### Métricas

| Métrica | O que mede |
|---|---|
| `wager_transactions_total{status}` | transações por status |
| `wager_duplicate_requests_total{source}` | requisições repetidas |
| `wager_retries_total{operation}` | novas tentativas por operação |
| `wager_dead_letter_messages_total{reason}` | mensagens enviadas para a DLQ |
| `wallet_lock_conflicts_total` | deadlocks e lock timeouts |
| `wallet_lock_wait_seconds` | tempo esperando o lock da carteira |
| `wager_processing_duration_seconds{source}` | tempo de processamento |
| `outbox_lag_seconds` | idade do evento mais antigo não publicado |
| `outbox_published_total` | eventos publicados |
| `wallet_reconciliation_mismatches_total` | carteiras com saldo diferente da soma do ledger |
