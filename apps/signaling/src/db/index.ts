// The connection to PostgreSQL, shared by the whole server.

import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";

import { config } from "../config.js";
import * as schema from "./schema.js";

/** The SQL migrations, at apps/signaling/drizzle (the same path from src/db and dist/db). */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Where Drizzle records which migrations have run (its defaults). */
export const MIGRATIONS_TABLE = { schema: "drizzle", table: "__drizzle_migrations" } as const;

export function createPool(max = 10) {
  return new pg.Pool({
    connectionString: config.databaseUrl,
    max,
    // Fail fast when the database is unreachable, instead of hanging a request.
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });
}

export const pool = createPool();
// An idle connection can be cut (database restart, network blip). pg then emits "error" on the pool,
// which would crash the process if nobody listened. The pool replaces the connection by itself.
pool.on("error", (error) => console.error("Database connection error:", error.message));

export const db = drizzle(pool, { schema });

/** Thrown at startup when the server cannot work with the database; the message says what to do. */
export class DatabaseNotReadyError extends Error {}

/**
 * Checks that the database can be reached and every migration in the repo has been applied, so the
 * server refuses to start rather than fail later, on some request, with a confusing error.
 */
export async function checkDatabase(): Promise<void> {
  const where = describeUrl(config.databaseUrl);
  let applied: number | null;
  try {
    const { rows } = await pool.query<{ last: string | null }>(
      `select max(created_at)::text as last from ${MIGRATIONS_TABLE.schema}.${MIGRATIONS_TABLE.table}`,
    );
    applied = rows[0]?.last ? Number(rows[0].last) : null;
  } catch (error) {
    const code = (error as { code?: string }).code;
    // 42P01: the migrations table does not exist yet, so nothing has been migrated.
    if (code === "42P01") applied = null;
    else
      throw new DatabaseNotReadyError(
        `Cannot connect to the database at ${where}: ${(error as Error).message || code}.\n` +
          "In development, start it with: npm run services:up",
        { cause: error },
      );
  }
  const latest = Math.max(0, ...readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map((m) => m.folderMillis));
  if (latest > 0 && (applied === null || applied < latest)) {
    throw new DatabaseNotReadyError(
      `The database at ${where} is missing migrations. Apply them with: npm run db:migrate`,
    );
  }
}

/** For /health: true if the database answers within a couple of seconds. */
export async function databaseIsUp(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), 2000)));
  const ping = pool.query("select 1").then(
    () => true,
    () => false,
  );
  try {
    return await Promise.race([ping, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** host:port/database, without the password, for log messages. */
export function describeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || 5432}${u.pathname}`;
  } catch {
    return "(invalid DATABASE_URL)";
  }
}
