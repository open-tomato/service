import { integer, pgTable, text } from 'drizzle-orm/pg-core';

/**
 * The `greetings` table: one message per row, which `GET /api/greetings`
 * reads. The migration in `drizzle/` creates it and seeds one row.
 */
export const greetings = pgTable('greetings', {
  id: integer('id').primaryKey()
    .generatedAlwaysAsIdentity(),
  message: text('message').notNull(),
});

/** A row of {@link greetings} as a select returns it. */
export type Greeting = typeof greetings.$inferSelect;
