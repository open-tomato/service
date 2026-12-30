import type { CircuitBreakerConfig, RetryConfig, TypedClient } from '@open-tomato/service';

import { createHttpClient } from '@open-tomato/service';
import { z } from 'zod';

/** The client's name, in health reports and the runtime's log lines. */
export const QUOTES_CLIENT = 'quotes';

/** The upstream's path for one random quote, relative to `QUOTES_URL`. */
export const RANDOM_QUOTE_PATH = 'quotes/random';

/** Milliseconds one attempt waits for the upstream before it is aborted and counts as a failure. */
export const QUOTES_TIMEOUT_MS = 5_000;

/** The retry every call gets: three attempts, exponential backoff from the core's 100 ms base. */
export const QUOTES_RETRY: Readonly<RetryConfig> = { attempts: 3, backoff: 'exponential', jitter: true };

/** The breaker every call goes through: open after five failed calls, probe again after 30 s. */
export const QUOTES_CIRCUIT_BREAKER: Readonly<CircuitBreakerConfig> = { threshold: 5, timeout: 30_000 };

/** One quote, as the upstream answers it and `GET /api/quotes` passes it on. */
export const QuoteSchema = z.object({
  text: z.string().min(1),
  author: z.string().min(1),
});

/** A parsed quote. */
export type Quote = z.output<typeof QuoteSchema>;

/** What the quotes client offers a route; each call runs through the core's breaker and retry. */
export interface QuotesApi {
  /**
   * Fetches one random quote.
   *
   * @throws {@link QuotesUpstreamError} when the upstream is unreachable,
   *   times out, answers a non-2xx status or a body that is not a quote,
   *   after the retry's last attempt.
   * @throws `CircuitOpenError` from the core when the breaker is open, with
   *   no request made.
   */
  random(): Promise<Quote>;
}

/** The `fetch` the client calls; tests pass a stub. */
export type FetchQuotes = (input: URL, init: RequestInit) => Promise<Response>;

/** Options for {@link createQuotesClient}. */
export interface QuotesClientOptions {
  /** The upstream's base URL, read from `QUOTES_URL`. */
  readonly baseUrl: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchQuotes;
  /** Defaults to {@link QUOTES_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Defaults to {@link QUOTES_RETRY}. */
  readonly retry?: RetryConfig;
  /** Defaults to {@link QUOTES_CIRCUIT_BREAKER}. */
  readonly circuitBreaker?: CircuitBreakerConfig;
}

/** The name every {@link QuotesUpstreamError} carries, in any copy of this module. */
const QUOTES_UPSTREAM_ERROR = 'QuotesUpstreamError';

/**
 * Thrown by one failed attempt: the upstream did not answer in time or at
 * all, answered a non-2xx status, or answered a body that is not a quote.
 * Its message names the failure and the status, never the upstream's URL or
 * its body. Tell it apart with {@link isQuotesUpstreamError}.
 */
export class QuotesUpstreamError extends Error {
  override readonly name = QUOTES_UPSTREAM_ERROR;

  /** The upstream's HTTP status, when it answered one. */
  readonly status: number | undefined;

  constructor(message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined
      ? undefined
      : { cause: options.cause });
    this.status = options.status;
  }
}

/**
 * Tells whether `error` is a {@link QuotesUpstreamError}, by its name.
 * `instanceof` is not enough: Next.js loads this file once for
 * `instrumentation.ts` and once for the routes, so a client that
 * `register()` created throws the other copy's class.
 */
export function isQuotesUpstreamError(error: unknown): error is QuotesUpstreamError {
  return error instanceof Error && error.name === QUOTES_UPSTREAM_ERROR;
}

/**
 * Resolves the random quote's URL under `baseUrl`, keeping any path the base
 * carries: `https://quotes.example.com/v1` reaches `/v1/quotes/random`.
 */
export function randomQuoteUrl(baseUrl: string): URL {
  const base = baseUrl.endsWith('/')
    ? baseUrl
    : `${baseUrl}/`;
  return new URL(RANDOM_QUOTE_PATH, base);
}

/** Reads a 2xx answer's body as a quote. */
async function readQuote(response: Response): Promise<Quote> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new QuotesUpstreamError('quotes upstream answered a body that is not JSON', { status: response.status, cause: error });
  }
  const parsed = QuoteSchema.safeParse(body);
  if (!parsed.success) {
    throw new QuotesUpstreamError('quotes upstream answered a body that is not a quote', { status: response.status });
  }
  return parsed.data;
}

/** The plain client, one attempt per call; {@link createQuotesClient} wraps it. */
function plainQuotesApi(url: URL, fetchQuotes: FetchQuotes, timeoutMs: number): QuotesApi {
  return {
    async random() {
      let response: Response;
      try {
        response = await fetchQuotes(url, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new QuotesUpstreamError('quotes upstream unreachable', { cause: error });
      }
      if (!response.ok) {
        throw new QuotesUpstreamError(`quotes upstream answered ${response.status}`, { status: response.status });
      }
      return readQuote(response);
    },
  };
}

/**
 * Creates the typed quotes client: a {@link QuotesApi} that the core's
 * `createHttpClient` wraps, so every call runs `CircuitBreaker.call →
 * withRetry → fetch`, and that is a `Dependency` the runtime starts, stops
 * and reports in health. Its status is the breaker's: `running` while it is
 * closed, `error` while it is open, `degraded` while it probes.
 *
 * The core's retry has no predicate, so a 4xx answer is retried like a 5xx
 * one, and the breaker counts a call only once its retries are spent.
 */
export function createQuotesClient(options: QuotesClientOptions): TypedClient<QuotesApi> {
  const api = plainQuotesApi(
    randomQuoteUrl(options.baseUrl),
    options.fetch ?? fetch,
    options.timeoutMs ?? QUOTES_TIMEOUT_MS,
  );
  return createHttpClient(api, {
    name: QUOTES_CLIENT,
    retry: options.retry ?? QUOTES_RETRY,
    circuitBreaker: options.circuitBreaker ?? QUOTES_CIRCUIT_BREAKER,
  });
}
