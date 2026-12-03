// drizzle-kit settings. `npm run db:generate` compares src/db/schema.ts with the last migration and
// writes the difference as a new SQL file in ./drizzle, to review and commit.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  strict: true,
});
