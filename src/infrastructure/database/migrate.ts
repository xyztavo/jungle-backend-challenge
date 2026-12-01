import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "../../observability/logger";
import { DatabaseService } from "./database.service";

const MIGRATIONS_DIR = join(import.meta.dir, "migrations");

export type MigrationDirection = "up" | "down";

async function migrationNames(): Promise<string[]> {
  const files = await readdir(MIGRATIONS_DIR);
  return files
    .filter((file) => file.endsWith("_up.sql"))
    .map((file) => file.replace(/_up\.sql$/, ""))
    .sort();
}

async function readMigration(name: string, direction: MigrationDirection): Promise<string> {
  return Bun.file(join(MIGRATIONS_DIR, `${name}_${direction}.sql`)).text();
}

export async function runMigrations(direction: MigrationDirection, databaseUrl?: string): Promise<string[]> {
  const database = new DatabaseService();
  await database.connect(databaseUrl);
  try {
    const em = database.entityManager();
    await em.execute(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const appliedRows = await em.execute<{ name: string }[]>("SELECT name FROM schema_migrations ORDER BY name");
    const applied = appliedRows.map((row) => row.name);

    const toRun = direction === "up"
      ? (await migrationNames()).filter((name) => !applied.includes(name))
      : applied.slice(-1);

    const executed: string[] = [];
    for (const name of toRun) {
      const script = await readMigration(name, direction);
      const ran = await database.transactional(async (em) => {
        await em.execute("SELECT pg_advisory_xact_lock(hashtext('schema_migrations'))");
        const alreadyApplied = (await em.execute("SELECT 1 FROM schema_migrations WHERE name = ?", [name])).length > 0;
        if (alreadyApplied !== (direction === "down")) return false;

        await em.execute(script);
        if (direction === "up") await em.execute("INSERT INTO schema_migrations (name) VALUES (?)", [name]);
        else await em.execute("DELETE FROM schema_migrations WHERE name = ?", [name]);
        return true;
      });
      if (!ran) continue;
      executed.push(name);
      logger.info(direction === "up" ? "migration_applied" : "migration_reverted", { migration: name });
    }
    return executed;
  } finally {
    await database.close();
  }
}

if (import.meta.main) {
  const direction = Bun.argv[2] ?? "up";
  if (direction !== "up" && direction !== "down") {
    console.error("usage: bun src/infrastructure/database/migrate.ts up|down");
    process.exit(1);
  }
  await runMigrations(direction);
}
