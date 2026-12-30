import type { RandomQuoteResponse } from '../../../src/api/contracts/quotes';
import type { QuotesUpstreamError } from '../../../src/service/quotes-client';

import { answerError, ok } from '../../../src/api/envelope';
import { isQuotesUpstreamError } from '../../../src/service/quotes-client';
import { ensureStarted, getRuntime } from '../../../src/service/runtime';

/** Every request asks the upstream afresh; Next.js never renders this route at build time. */
export const dynamic = 'force-dynamic';

/** The status a failed upstream is answered with: the fault is the upstream's, not the caller's. */
const BAD_GATEWAY = 502;

/**
 * The error a failed upstream call is answered as: a plain `Error` carrying
 * 502, which the core answers with its generic `Bad gateway`. The core does
 * this by itself only for a 4xx the client got. An upstream that cannot be
 * reached carries no status and would answer 500, and its 5xx would answer as
 * this app's own.
 */
function badGateway(error: QuotesUpstreamError): Error {
  return Object.assign(new Error('the quotes upstream failed', { cause: error }), { status: BAD_GATEWAY });
}

/**
 * `GET /api/quotes`: one random quote from the quotes client, in the success
 * envelope. The client runs each call through the core's breaker and retry,
 * and parses the quote with `QuoteSchema`, whose fields the route's contract,
 * `RandomQuoteResponseSchema`, shares, so the answer is what the API document
 * says without a second parse.
 *
 * It awaits the holder's `ensureStarted()` first, so a cold function that
 * runs before `register()` resolves starts the runtime here. Every failure
 * is answered by the envelope's error helper, reported once: an upstream
 * that failed after its retries as a 502 `Bad gateway`, an open breaker as
 * the core's 503, and a failed start as a 500 with the core's generic text.
 * No answer carries the upstream's URL, status or body.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    await ensureStarted();
    // The client parsed the quote with `QuoteSchema`, whose fields the contract shares.
    const quote: RandomQuoteResponse = await getRuntime().clients.quotes.random();
    return ok(quote);
  } catch (error) {
    return answerError(isQuotesUpstreamError(error)
      ? badGateway(error)
      : error, request);
  }
}
