import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit's config: `drizzle-kit generate` reads the schema and writes
 * the SQL migration into `drizzle/`. It needs no connection, so the config
 * holds none; `bun run db:migrate` applies the migrations with
 * `DATABASE_URL` from env.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
