# Teste de carga

```sh
docker compose up -d postgres localstack
env TEST_DATABASE_URL=postgresql://jungle:jungle@localhost:5432/jungle \
  TEST_SQS_ENDPOINT=http://localhost:4566 bun run test:load
```

Variáveis opcionais: `LOAD_REQUESTS` (padrão 5000), `LOAD_CONCURRENCY` (64), `LOAD_WALLETS` (200) e `DATABASE_POOL_SIZE` (20).

## Metodologia

- O script (`test/load/load-test.ts`) cria um banco isolado, roda as migrations e abre 200 wallets com R$ 1.000 e uma carteira quente com R$ 100.000.
- 64 workers concorrentes chamam o caso de uso `WageringService.submit`, o mesmo que a API e o consumidor SQS usam, dentro do processo. Assim medimos o núcleo (PostgreSQL, locks, ledger, inbox e outbox) sem somar o custo do HTTP e do JWT.
- O tráfego tem 80% de BET e 20% de WIN, com valores entre 1,00 e 9,99.
- 15% das requisições vão para a carteira quente, para forçar disputa pelo mesmo lock.
- 5% são replays de uma requisição já enviada, com a mesma chave e o mesmo payload.
- Dois publishers de outbox rodam ao mesmo tempo publicando no SQS (LocalStack). O lag da outbox é medido a cada 200 ms.
- No fim, o script espera a outbox esvaziar e reconcilia todas as wallets (saldo gravado vs soma do ledger). O script sai com erro se houver qualquer falha ou divergência.

## Resultado

Duas execuções seguidas na mesma máquina, com a configuração padrão:

| Item | Execução 1 | Execução 2 |
|---|---|---|
| Ambiente | 12 CPUs (AMD Ryzen 5 5600G), 15 GiB, Bun 1.4.5, PostgreSQL 17 e LocalStack em Docker na mesma máquina | igual |
| Requisições | 5000 (concorrência 64, pool de 20 conexões) | igual |
| Replays detectados | 236 | 250 |
| Duração | 10,10 s | 10,49 s |
| Throughput | 495 req/s | 477 req/s |
| Latência p50 / p95 / p99 (todas) | 104,5 / 213,0 / 714,5 ms | 106,5 / 219,2 / 837,9 ms |
| Latência p50 / p95 / p99 (carteiras normais) | 100,5 / 148,9 / 210,8 ms | 102,8 / 158,2 / 246,4 ms |
| Latência p50 / p95 / p99 (carteira quente) | 153,7 / 813,1 / 1113,5 ms | 150,0 / 908,7 / 1342,6 ms |
| Latência máxima | 1668,3 ms | 1700,8 ms |
| Taxa de erro | 0,00% | 0,00% |
| Conflitos de lock (deadlock/timeout) | 0 | 0 |
| Outbox lag máximo durante a carga | 4,50 s | 3,75 s |
| Tempo para esvaziar a outbox depois | 1,14 s | 1,04 s |
| Wallets inconsistentes | 0 de 201 | 0 de 201 |

## Análise

- Não houve erro, deadlock nem lock timeout. As 201 wallets fecham com o ledger. Todos os replays devolveram o resultado original sem mover saldo de novo.
- O gargalo é o pool de conexões, não o lock. Com 64 workers e 20 conexões, a maior parte do p50 de ~100 ms é espera por conexão livre. Nas carteiras normais o p99 fica em ~200 ms.
- A carteira quente recebe ~750 operações em 10 s, todas esperando o mesmo `SELECT ... FOR UPDATE`, e o p99 dela chega a 1,1 a 1,3 s. Ainda fica abaixo do `lock_timeout` de 5 s, por isso não houve retry. Com mais tráfego numa única wallet, o próximo passo seria agrupar operações da mesma wallet num só lock ou particionar o saldo.
- Na primeira versão, o publisher da outbox enviava um evento por vez, e o lag chegou a 35 s: a carga gera ~1.000 eventos/s e o publisher não acompanhava. Trocamos para lotes de 100 linhas com `SendMessageBatch` (10 por chamada) e um único `UPDATE` para marcar os publicados. O lag máximo caiu para ~4 s e a fila esvazia em ~1 s depois da carga.

## Teste via HTTP (k6)

O teste acima mede o núcleo. Para medir o caminho completo (HTTP, validação do JWT, Nest e as 3 réplicas), existe `test/load/http-load.js`:

```sh
docker compose up --build -d
bun run test:load:http
```

- O k6 roda em Docker com `--network host` e pega um token real no Keycloak, renovado a cada minuto.
- Cria 100 carteiras normais e 1 carteira quente, depois envia 200 requisições por segundo durante 60 s com taxa de chegada constante. As requisições continuam chegando no mesmo ritmo mesmo que o servidor fique lento, então a fila de espera aparece na latência.
- Usa a mesma mistura do teste do núcleo: 80% BET e 20% WIN, 15% na carteira quente e 5% de replays.
- Cada requisição vai para uma réplica sorteada.
- O resumo traz p50/p95/p99 separados por `wallet:normal` e `wallet:hot`.
- O teste falha se mais de 1% das requisições falhar, se algum replay não devolver `idempotentReplay: true`, ou se o p99 passar de 1 s nas carteiras normais ou de 5 s na carteira quente.
- Ajuste com `RATE`, `DURATION`, `WALLETS` e `BASE_URLS`.

Com o profile `observability` ligado, o dashboard do Grafana mostra o teste acontecendo, inclusive o lag da outbox por réplica.

Ainda não há resultados do k6 registrados.

## Limites do experimento

- Banco, LocalStack e gerador de carga dividem a mesma máquina, então competem por CPU. Os números absolutos valem só como comparação entre versões.
- O teste do núcleo não passa por HTTP nem pela validação de JWT. Para isso existe o teste com k6.
- LocalStack não reproduz a latência nem os limites de throughput do SQS real.
- Foram 10 segundos de carga. Não testamos efeitos de longa duração, como crescimento das tabelas de inbox e outbox ou autovacuum.
