import type { FetchQuotes, Quote } from '../../../src/service/quotes-client';
import type { ServiceIdentity } from '@open-tomato/service';

import { createRuntime, toErrorResponse } from '@open-tomato/service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RandomQuoteResponseSchema } from '../../../src/api/contracts/quotes';
import { createServiceLogger } from '../../../src/service/logger';
import { createQuotesClient, QuotesUpstreamError } from '../../../src/service/quotes-client';

import { dynamic, GET } from './route';

/** The upstream's base URL; no answer may name its host. */
const QUOTES_URL = 'https://quotes.example.com';

/** A quote no real upstream answers, so a stray live answer shows on sight. */
const STUB_QUOTE: Quote = { text: 'stub-quote-1', author: 'stub-author-1' };

/** pino's `warn` level: the route reports nothing at or above it on a success. */
const WARN_LEVEL = 40;

/** The breaker's threshold in these tests: it opens after this many failed calls. */
const THRESHOLD = 2;

/** The identity the faked holder answers. */
const IDENTITY: ServiceIdentity = { version: '1.2.3', instanceId: 'instance-a' };

/** What the stub upstream does for one request: answers a response, or throws. */
type Answer = () => Response;

/** The faked holder's state, and every log line its logger wrote, parsed. */
const held = vi.hoisted(() => ({
  runtime: undefined as unknown as { ensureStarted(): Promise<void> },
  lines: [] as Record<string, unknown>[],
}));

vi.mock('../../../src/service/runtime', () => ({
  getRuntime: () => held.runtime,
  getIdentity: async () => IDENTITY,
  ensureStarted: () => held.runtime.ensureStarted(),
}));

/** The example's logger, capturing its lines into {@link held}. */
const logger = createServiceLogger({
  stream: { write: (line: string) => held.lines.push(JSON.parse(line) as Record<string, unknown>) },
});

/** Every URL the stub upstream received, in order. */
let requests: string[];

/** A stub `fetch` that records each request and answers it with `answer`. */
function stubFetch(answer: Answer): FetchQuotes {
  return async (input) => {
    requests.push(input.href);
    return answer();
  };
}

/** A JSON answer from the upstream. */
function upstream(body: unknown, status = 200): Answer {
  return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** An upstream that cannot be reached, its address in the message as `fetch` writes it. */
function unreachable(): Answer {
  return () => {
    throw new TypeError(`fetch failed: connect ECONNREFUSED ${QUOTES_URL}`);
  };
}

/** What {@link useRuntime} takes beside the upstream's answer. */
interface RuntimeSetup {
  /** The one dependency's start; it succeeds when absent. */
  readonly start?: () => Promise<void>;
  /** Makes the quotes client; this file's own copy when absent. */
  readonly createClient?: typeof createQuotesClient;
}

/** Installs a runtime holding only the quotes client over a stub upstream: one attempt a call, so no backoff. */
function useRuntime(answer: Answer, { start = async () => {}, createClient = createQuotesClient }: RuntimeSetup = {}): void {
  held.runtime = createRuntime({
    serviceId: 'next-hello',
    dependencies: {
      gate: { name: 'gate', status: 'running', start, stop: async () => {} },
    },
    clients: {
      quotes: createClient({
        baseUrl: QUOTES_URL,
        fetch: stubFetch(answer),
        retry: { attempts: 1 },
        circuitBreaker: { threshold: THRESHOLD, timeout: 60_000 },
      }),
    },
    logger,
    stopTimeoutMs: 1_000,
  });
}

/** A request to `GET /api/quotes`, with the trace id `trace-abcd`. */
function request(): Request {
  return new Request('https://app.example.com/api/quotes', { headers: { 'x-request-id': 'trace-abcd' } });
}

/** The route's answer, read: its status and its parsed body. */
async function random(): Promise<{ status: number; body: unknown }> {
  const response = await GET(request());
  return { status: response.status, body: await response.json() };
}

/** The failure envelope the route answers a failed upstream with. */
const BAD_GATEWAY_BODY = { success: false, error: { name: 'Error', message: 'Bad gateway' } };

beforeEach(() => {
  requests = [];
  held.lines.length = 0;
});

describe('GET /api/quotes', () => {
  it('GUARD: asks the stub upstream for one random quote, and answers it in the success envelope', async () => {
    useRuntime(upstream(STUB_QUOTE));

    const { status, body } = await random();

    expect(requests).toEqual([`${QUOTES_URL}/quotes/random`]);
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: STUB_QUOTE });
    expect(held.lines.filter((line) => Number(line['level']) >= WARN_LEVEL)).toEqual([]);
  });

  it('answers data the contract accepts, without a field the upstream added', async () => {
    useRuntime(upstream({ ...STUB_QUOTE, id: 'stub-id-1' }));

    const { body } = await random();
    const data = (body as { data: unknown }).data;

    expect(data).toEqual(STUB_QUOTE);
    expect(RandomQuoteResponseSchema.safeParse(data).success).toBe(true);
  });

  it('CONTROL: the core alone would answer an upstream it cannot reach as this app\'s own 500', () => {
    const response = toErrorResponse(new QuotesUpstreamError('quotes upstream unreachable'));

    expect(response).toMatchObject({ status: 500, body: { code: 'INTERNAL_ERROR' } });
  });

  it.each([
    ['a 404', upstream({ message: 'stub-missing' }, 404)],
    ['a 500', upstream({ message: 'stub-broken' }, 500)],
    ['a body that is not a quote', upstream({ text: '' })],
    ['no answer at all', unreachable()],
  ])('answers an upstream that gave %s as a generic 502', async (_label, answer) => {
    useRuntime(answer);

    const { status, body } = await random();

    expect(requests).toHaveLength(1);
    expect(status).toBe(502);
    expect(body).toEqual(BAD_GATEWAY_BODY);
    expect(JSON.stringify(body)).not.toContain('example.com');
  });

  it('answers 502 too when another copy of the module made the client, as register() does', async () => {
    vi.resetModules();
    const other = await import('../../../src/service/quotes-client');
    useRuntime(upstream({ message: 'stub-broken' }, 500), { createClient: other.createQuotesClient });

    const { status, body } = await random();

    expect(other.QuotesUpstreamError).not.toBe(QuotesUpstreamError);
    expect(status).toBe(502);
    expect(body).toEqual(BAD_GATEWAY_BODY);
  });

  it('reports a failed upstream once, by trace id', async () => {
    useRuntime(upstream({}, 404));

    await random();
    const errorLines = held.lines.filter((line) => line['traceId'] === 'trace-abcd');

    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toMatchObject({ level: 50, status: 502, code: 'BAD_GATEWAY' });
  });

  it('answers an open breaker with the core\'s 503, making no request', async () => {
    useRuntime(upstream({}, 500));
    for (let call = 0; call < THRESHOLD; call += 1) await random();
    requests = [];

    const { status, body } = await random();

    expect(requests).toEqual([]);
    expect(status).toBe(503);
    expect(body).toEqual({ success: false, error: { name: 'CircuitOpenError', message: 'Service unavailable' } });
  });

  it('answers a failed start with a generic 500, asking the upstream nothing', async () => {
    useRuntime(upstream(STUB_QUOTE), {
      start: async () => {
        throw new Error(`start failed at ${QUOTES_URL}`);
      },
    });

    const { status, body } = await random();

    expect(requests).toEqual([]);
    expect(status).toBe(500);
    expect(body).toEqual({ success: false, error: { name: 'Error', message: 'An unexpected error occurred' } });
  });

  it('opts out of static rendering, so no build asks the upstream', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
