import { z } from 'zod';

/** One row of the `greetings` table, as `GET /api/greetings` answers it. */
export const GreetingSchema = z.object({
  id: z.number().int()
    .positive()
    .describe('The row id, assigned by the database.'),
  message: z.string().describe('The greeting text.'),
}).describe('One greeting.');

/** A parsed greeting. */
export type GreetingOutput = z.output<typeof GreetingSchema>;

/**
 * The `data` of `GET /api/greetings`: every greeting, by ascending id; an
 * empty list when the table holds none. The route takes no input, so the
 * contract has no request schema.
 */
export const ListGreetingsResponseSchema = z.array(GreetingSchema)
  .describe('Every greeting, by ascending id.');

/** A parsed `GET /api/greetings` answer. */
export type ListGreetingsResponse = z.output<typeof ListGreetingsResponseSchema>;
