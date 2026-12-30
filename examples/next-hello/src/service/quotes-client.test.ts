import type { FetchQuotes, Quote } from './quotes-client';

import { CircuitOpenError, createRuntime } from '@open-tomato/service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createServiceLogger } from './logger';
import {
  createQuotesClient,
  isQuotesUpstreamError,
  QUOTES_CLIENT,
  QuotesUpstreamError,
  randomQuoteUrl,
} from './quotes-client';

const QUOTES_URL = 'https://quotes.example.com';

/** A quote no real upstream answers, so a stray live answer shows on sight. */
const STUB_QUOTE: Quote = { text: 'stub-quote-1', author: 'stub-author-1' };

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string;
  readonly accept: string | null;
}

interface StubFetch {
  readonly fetch: FetchQuotes;
  /** Every request the stub received, in order. */
  readonly requests: RecordedRequest[];
}

/** What the stub does for one request: answers a fresh response, or throws. */
type StubAnswer = Error | ((init: RequestInit) => Response | Promise<Response>);

/** A stub `fetch` that records each request and answers `answers` in order, the last one repeating. */
function stubFetch(...answers: StubAnswer[]): StubFetch {
  const requests: RecordedRequest[] = [];
  const fetchQuotes: FetchQuotes = async (input, init) => {
    requests.push({ method: init.method, url: input.href, accept: new Headers(init.headers).get('accept') });
    const answer = answers[Math.min(requests.length, answers.length) - 1];
    if (answer === undefined) throw new Error('stub has no answer');
    if (answer instanceof Error) throw answer;
    return answer(init);
  };
  return { fetch: fetchQuotes, requests };
}

function quoteResponse(body: unknown = STUB_QUOTE, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createQuotesClient', () => {
  it('GUARD: the stub is what gets called, with a GET for one random quote', async () => {
    const stub = stubFetch(quoteResponse());
    const client = createQuotesClient({ baseUrl: QUOTES_URL, fetch: stub.fetch });

    const quote = await client.random();

    expect(stub.requests.length).toBeGreaterThan(0);
    expect(stub.requests).toEqual([
      { method: 'GET', url: 'https://quotes.example.com/quotes/random', accept: 'application/json' },
    ]);
    expect(quote).toEqual(STUB_QUOTE);
  });

  it('keeps the base URL\'s path, with or without a trailing slash', () => {
    expect(randomQuoteUrl('https://quotes.example.com/v1').href).toBe('https://quotes.example.com/v1/quotes/random');
    expect(randomQuoteUrl('https://quotes.example.com/v1/').href).toBe('https://quotes.example.com/v1/quotes/random');
  });

  it('is a dependency named quotes whose status follows start and stop', async () => {
    const client = createQuotesClient({ baseUrl: QUOTES_URL, fetch: stubFetch(quoteResponse()).fetch });

    expect(client.name).toBe(QUOTES_CLIENT);
    expect(client.status).toBe('running');
    await client.stop();
    expect(client.status).toBe('stopped');
    await client.start();
    expect(client.status).toBe('running');
  });

  it('retries a failed answer and returns the quote a later attempt reads', async () => {
    const stub = stubFetch(quoteResponse({}, 503), new Error('socket hang up'), quoteResponse());
    const client = createQuotesClient({ baseUrl: QUOTES_URL, fetch: stub.fetch });

    const quote = await client.random();

    expect(stub.requests).toHaveLength(3);
    expect(quote).toEqual(STUB_QUOTE);
  });

  it('throws the last attempt\'s error once the retry is spent, naming the status and not the URL', async () => {
    const stub = stubFetch(quoteResponse({}, 500));
    const client = createQuotesClient({ baseUrl: QUOTES_URL, fetch: stub.fetch });

    const error = await client.random().catch((caught: unknown) => caught);

    expect(stub.requests).toHaveLength(3);
    expect(error).toBeInstanceOf(QuotesUpstreamError);
    expect(error).toMatchObject({ name: 'QuotesUpstreamError', status: 500, message: 'quotes upstream answered 500' });
    expect(String(error)).not.toContain('example.com');
  });

  it('reads a body that is not a quote, or not JSON, as a failure', async () => {
    const notAQuote = stubFetch(quoteResponse({ text: 'stub-quote-2' }));
    const notJson = stubFetch(() => new Response('stub-not-json', { status: 200 }));
    const once = { attempts: 1 };

    await expect(createQuotesClient({ baseUrl: QUOTES_URL, fetch: notAQuote.fetch, retry: once }).random())
      .rejects.toMatchObject({ name: 'QuotesUpstreamError', message: 'quotes upstream answered a body that is not a quote' });
    await expect(createQuotesClient({ baseUrl: QUOTES_URL, fetch: notJson.fetch, retry: once }).random())
      .rejects.toMatchObject({ name: 'QuotesUpstreamError', message: 'quotes upstream answered a body that is not JSON' });
    expect(notAQuote.requests).toHaveLength(1);
    expect(notJson.requests).toHaveLength(1);
  });

  it('wraps a network failure, keeping it as the cause', async () => {
    const refused = new Error('connect ECONNREFUSED');
    const stub = stubFetch(refused);
    const client = createQuotesClient({ baseUrl: QUOTES_URL, fetch: stub.fetch, retry: { attempts: 1 } });

    const error = await client.random().catch((caught: unknown) => caught);

    expect(stub.requests).toHaveLength(1);
    expect(error).toBeInstanceOf(QuotesUpstreamError);
    expect(error).toMatchObject({ message: 'quotes upstream unreachable', status: undefined, cause: refused });
  });

  it('aborts an attempt the upstream leaves unanswered past the timeout', async () => {
    const hang = (init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
    const stub = stubFetch(hang);
    const client = createQuotesClient({ baseUrl: QUOTES_URL, fetch: stub.fetch, timeoutMs: 20, retry: { attempts: 1 } });

    const error = await client.random().catch((caught: unknown) => caught);

    expect(stub.requests).toHaveLength(1);
    expect(error).toMatchObject({ message: 'quotes upstream unreachable', cause: { name: 'TimeoutError' } });
  });

  it('opens the breaker after the threshold, rejects without a request while open, and closes on a good probe', async () => {
    vi.useFakeTimers();
    const stub = stubFetch(quoteResponse({}, 502), quoteResponse({}, 502), quoteResponse());
    const client = createQuotesClient({
      baseUrl: QUOTES_URL,
      fetch: stub.fetch,
      retry: { attempts: 1 },
      circuitBreaker: { threshold: 2, timeout: 1_000 },
    });

    await expect(client.random()).rejects.toBeInstanceOf(QuotesUpstreamError);
    expect(client.status).toBe('running');
    await expect(client.random()).rejects.toBeInstanceOf(QuotesUpstreamError);
    expect(client.status).toBe('error');

    await expect(client.random()).rejects.toBeInstanceOf(CircuitOpenError);
    expect(stub.requests).toHaveLength(2);

    vi.advanceTimersByTime(1_000);
    expect(client.status).toBe('degraded');
    await expect(client.random()).resolves.toEqual(STUB_QUOTE);
    expect(stub.requests).toHaveLength(3);
    expect(client.status).toBe('running');
  });

  it('runs as a runtime client: started with the runtime and reported in its health', async () => {
    const stub = stubFetch(quoteResponse());
    const lines: string[] = [];
    const logger = createServiceLogger({ stream: { write: (line: string) => lines.push(line) } });
    const quotes = createQuotesClient({ baseUrl: QUOTES_URL, fetch: stub.fetch });
    const runtime = createRuntime({ serviceId: 'next-hello', clients: { quotes }, logger });

    await runtime.ensureStarted();
    const quote = await runtime.clients.quotes.random();

    expect(stub.requests).toHaveLength(1);
    expect(quote).toEqual(STUB_QUOTE);
    expect(runtime.health()).toEqual({ status: 'ok', ready: true, dependencies: { [QUOTES_CLIENT]: 'running' } });
    await runtime.stop();
    expect(quotes.status).toBe('stopped');
  });
});

describe('isQuotesUpstreamError', () => {
  it('holds for this file\'s own error', () => {
    expect(isQuotesUpstreamError(new QuotesUpstreamError('quotes upstream unreachable'))).toBe(true);
  });

  it('holds for the error of another copy of the module, where instanceof does not', async () => {
    vi.resetModules();
    const other = await import('./quotes-client');
    const error: unknown = new other.QuotesUpstreamError('quotes upstream answered 500', { status: 500 });

    expect(error instanceof QuotesUpstreamError).toBe(false);
    expect(isQuotesUpstreamError(error)).toBe(true);
  });

  it.each([
    ['a plain error', new Error('stub-failure')],
    ['the core\'s open breaker', new CircuitOpenError()],
    ['an object that only carries the name', { name: 'QuotesUpstreamError' }],
    ['nothing', undefined],
  ])('does not hold for %s', (_label, value) => {
    expect(isQuotesUpstreamError(value)).toBe(false);
  });
});
