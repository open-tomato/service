import { asc } from 'drizzle-orm';

import { ListGreetingsResponseSchema } from '../../../src/api/contracts/greetings.js';
import { answerError, ok } from '../../../src/api/envelope.js';
import { greetings } from '../../../src/db/schema.js';
import { ensureStarted, getRuntime } from '../../../src/service/runtime.js';

/** Every request reads the table afresh; Next.js never renders this route at build time. */
export const dynamic = 'force-dynamic';

/**
 * `GET /api/greetings`: every row of the `greetings` table, by ascending id,
 * in the success envelope. The rows are parsed with the route's contract,
 * `ListGreetingsResponseSchema`, so the answer is what the API document says;
 * a row the contract refuses is thrown as a plain `Error`, not the
 * `ZodError`, which the core would answer as the caller's 422.
 *
 * It awaits the holder's `ensureStarted()` first, so a lazy start, or a cold
 * function that runs before `register()` resolves, starts Postgres here. Any
 * failure, a failed start, a query error or a row off the contract, is
 * answered by the envelope's error helper: reported once, and answered as a
 * 500 whose message is the core's generic text.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    await ensureStarted();
    const rows = await getRuntime().deps.postgres.client.db
      .select({ id: greetings.id, message: greetings.message })
      .from(greetings)
      .orderBy(asc(greetings.id));
    const parsed = ListGreetingsResponseSchema.safeParse(rows);
    if (!parsed.success) {
      // The core answers a `ZodError` as the caller's 422; a row off the contract is this service's fault.
      throw new Error('a greetings row is off the contract', { cause: parsed.error });
    }
    return ok(parsed.data);
  } catch (error) {
    return answerError(error, request);
  }
}
