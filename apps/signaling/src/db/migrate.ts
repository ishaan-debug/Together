// Applies the SQL migrations in apps/signaling/drizzle that this database has not run yet.
//   npm run db:migrate
// Safe to run again (it then does nothing), and safe to run from several places at once: a lock
// makes a second run wait for the first, then find nothing left to do.

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import { config } from "../config.js";
import { describeUrl, MIGRATIONS_FOLDER, MIGRATIONS_TABLE } from "./index.js";

// Any fixed number works; it only has to be the same for every run of this script.
const MIGRATION_LOCK = 7_406_311;

const client = new pg.Client({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5000 });
const where = describeUrl(config.databaseUrl);

const countApplied = async () => {
  const { rows } = await client.query<{ n: number }>(
    `select count(*)::int as n from ${MIGRATIONS_TABLE.schema}.${MIGRATIONS_TABLE.table}`,
  );
  return rows[0]!.n;
};

try {
  await client.connect();
} catch (error) {
  console.error(`Cannot connect to the database at ${where}: ${(error as Error).message}`);
  console.error("In development, start it with: npm run services:up");
  process.exit(1);
}

try {
  await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
  const before = await countApplied().catch(() => 0);
  await migrate(drizzle(client), {
    migrationsFolder: MIGRATIONS_FOLDER,
    migrationsSchema: MIGRATIONS_TABLE.schema,
    migrationsTable: MIGRATIONS_TABLE.table,
  });
  const ran = (await countApplied()) - before;
  console.log(ran ? `Applied ${ran} migration(s) to ${where}.` : `The database at ${where} is up to date.`);
} catch (error) {
  console.error(`Migration failed on ${where}:`, error);
  process.exitCode = 1;
} finally {
  await client.end();
}
