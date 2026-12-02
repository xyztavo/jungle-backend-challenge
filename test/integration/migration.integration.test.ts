import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { DatabaseService } from "../../src/infrastructure/database/database.service";
import { runMigrations } from "../../src/infrastructure/database/migrate";
import { createIsolatedDatabase, describeWithDatabase, runSql } from "./support";

describeWithDatabase("migrations and schema constraints", () => {
  let isolated: Awaited<ReturnType<typeof createIsolatedDatabase>>;
  let database: DatabaseService;
  const playerId = randomUUID();
  const walletId = randomUUID();
  const now = new Date("2026-01-01T00:00:00.000Z");

  beforeAll(async () => {
    isolated = await createIsolatedDatabase();
    expect(await runMigrations("up", isolated.url)).toEqual(["0001_financial_core", "0002_financial_hardening"]);
    expect(await runMigrations("up", isolated.url)).toEqual([]);
    database = new DatabaseService();
    await database.connect(isolated.url);
  });

  afterAll(async () => {
    await database?.close();
    await isolated?.drop();
  });

  const insertWallet = (id: string, player: string, balance: string, version = 1) =>
    runSql(
      database,
      `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
       VALUES (?, ?, 'BRL', ?, ?, ?, ?)`,
      [id, player, balance, version, now, now],
    );

  const insertTransaction = (sql: (q: string, p: unknown[]) => Promise<unknown>, id: string, kind = "OPENING") =>
    sql(
      `INSERT INTO wager_transactions
         (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
          round_id, game_id, kind, amount, currency, status, result_balance, created_at, processed_at)
       VALUES (?, 'internal', ?, ?, ?, ?, ?, 'r', 'g', ?, 10.00, 'BRL', 'PROCESSED', 10.00, ?, ?)`,
      [id, id, id, "a".repeat(64), walletId, playerId, kind, now, now],
    );

  const insertLedger = (sql: (q: string, p: unknown[]) => Promise<unknown>, transactionId: string, before: string, after: string) =>
    sql(
      `INSERT INTO wallet_ledger_entries
         (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
       VALUES (?, ?, ?, 'CREDIT', 10.00, 'BRL', ?, ?, ?)`,
      [randomUUID(), walletId, transactionId, before, after, now],
    );

  test("a wallet with balance needs an opening ledger entry in the same transaction", async () => {
    await expect(insertWallet(randomUUID(), randomUUID(), "10.00")).rejects.toMatchObject({ code: "23514" });

    await database.transactional(async (em) => {
      await em.execute(
        `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
         VALUES (?, ?, 'BRL', 10.00, 1, ?, ?)`,
        [walletId, playerId, now, now],
      );
      const openingId = randomUUID();
      await insertTransaction((q, p) => em.execute(q, p), openingId);
      await insertLedger((q, p) => em.execute(q, p), openingId, "0.00", "10.00");
    });
  });

  test("one wallet per player and currency, never negative", async () => {
    await expect(insertWallet(randomUUID(), playerId, "0.00")).rejects.toMatchObject({ code: "23505" });
    await expect(insertWallet(randomUUID(), randomUUID(), "-1.00")).rejects.toMatchObject({ code: "23514" });
  });

  test("balance cannot change without a ledger entry", async () => {
    await expect(
      runSql(database, "UPDATE wallets SET balance = 20.00, version = 2 WHERE id = ?", [walletId]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("version grows by exactly one, and only with the balance", async () => {
    await expect(runSql(database, "UPDATE wallets SET version = 5 WHERE id = ?", [walletId])).rejects.toMatchObject({ code: "23514" });
    await expect(runSql(database, "UPDATE wallets SET currency = 'USD' WHERE id = ?", [walletId])).rejects.toMatchObject({
      code: "23514",
    });
  });

  test("ledger entries are immutable and must balance", async () => {
    const [entry] = await runSql<{ id: string }>(database, "SELECT id FROM wallet_ledger_entries WHERE wallet_id = ?", [walletId]);
    await expect(runSql(database, "UPDATE wallet_ledger_entries SET amount = 2.00 WHERE id = ?", [entry.id])).rejects.toMatchObject({
      code: "P0001",
    });
    await expect(runSql(database, "DELETE FROM wallet_ledger_entries WHERE id = ?", [entry.id])).rejects.toMatchObject({
      code: "P0001",
    });
    await expect(runSql(database, "TRUNCATE wallet_ledger_entries CASCADE")).rejects.toMatchObject({ code: "P0001" });

    const transactionId = randomUUID();
    await insertTransaction((q, p) => runSql(database, q, p), transactionId, "WIN");
    await expect(insertLedger((q, p) => runSql(database, q, p), transactionId, "10.00", "25.00")).rejects.toMatchObject({
      code: "23514",
    });
  });

  test("one ledger entry per transaction, in the transaction's wallet", async () => {
    const [opening] = await runSql<{ transaction_id: string }>(
      database,
      "SELECT transaction_id FROM wallet_ledger_entries WHERE wallet_id = ?",
      [walletId],
    );
    await expect(insertLedger((q, p) => runSql(database, q, p), opening.transaction_id, "10.00", "20.00")).rejects.toMatchObject({
      code: "23505",
    });
  });

  test("rejections need a known failure code", async () => {
    const id = randomUUID();
    const insert = (status: string, failureCode: string | null) =>
      runSql(
        database,
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
            round_id, game_id, kind, amount, currency, status, failure_code, created_at, processed_at)
         VALUES (?, 'p', ?, ?, ?, ?, ?, 'r', 'g', 'BET', 1.00, 'BRL', ?, ?, ?, ?)`,
        [id, id, id, "a".repeat(64), walletId, playerId, status, failureCode, now, now],
      );
    await expect(insert("REJECTED", null)).rejects.toMatchObject({ code: "23514" });
    await expect(insert("REJECTED", "SOMETHING_ELSE")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("PROCESSED", "INSUFFICIENT_FUNDS")).rejects.toMatchObject({ code: "23514" });
    await insert("REJECTED", "INSUFFICIENT_FUNDS");
  });

  test("a transaction can be reversed only once", async () => {
    const [opening] = await runSql<{ id: string }>(database, "SELECT id FROM wager_transactions WHERE kind = 'OPENING'", []);
    const insertReversal = (kind: string) => {
      const id = randomUUID();
      return runSql(
        database,
        `INSERT INTO wager_transactions
           (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id,
            game_id, kind, amount, currency, reference_external_transaction_id, reference_transaction_id, status,
            created_at, processed_at)
         VALUES (?, 'p', ?, ?, ?, ?, ?, 'r', 'g', ?, 10.00, 'BRL', 'x', ?, 'PROCESSED', ?, ?)`,
        [id, id, id, "a".repeat(64), walletId, playerId, kind, opening.id, now, now],
      );
    };
    await insertReversal("REFUND");
    await expect(insertReversal("ROLLBACK")).rejects.toMatchObject({ code: "23505" });
  });

  test("migrations are reversible", async () => {
    await database.close();
    expect(await runMigrations("down", isolated.url)).toEqual(["0002_financial_hardening"]);
    expect(await runMigrations("down", isolated.url)).toEqual(["0001_financial_core"]);

    await database.connect(isolated.url);
    const tables = await runSql(
      database,
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name <> 'schema_migrations'`,
    );
    expect(tables).toHaveLength(0);
    expect(await runSql(database, "SELECT * FROM schema_migrations")).toHaveLength(0);

    expect(await runMigrations("up", isolated.url)).toHaveLength(2);
  });
});
