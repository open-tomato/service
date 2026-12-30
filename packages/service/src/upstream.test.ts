import { describe, expect, it, vi } from 'vitest';

import { isUpstream, markUpstream } from './upstream.js';

describe('markUpstream and isUpstream', () => {
  it('reads an unmarked value as not upstream', () => {
    expect(isUpstream(new Error('unmarked'))).toBe(false);
    expect(isUpstream(null)).toBe(false);
    expect(isUpstream(undefined)).toBe(false);
  });

  it('leaves a thrown primitive unmarked', () => {
    markUpstream('boom');

    expect(isUpstream('boom')).toBe(false);
  });

  it('marks a frozen error, adding no property to it', () => {
    const frozen = Object.freeze(new Error('frozen'));
    const before = Reflect.ownKeys(frozen);

    markUpstream(frozen);

    expect(isUpstream(frozen)).toBe(true);
    expect(Reflect.ownKeys(frozen)).toEqual(before);
  });

  it('marks the object alone, not another with the same fields', () => {
    markUpstream({ status: 404 });

    expect(isUpstream({ status: 404 })).toBe(false);
  });
});

/** One loaded copy of the core, as a bundler such as Next.js makes one per entry. */
interface CoreCopy {
  readonly client: typeof import('./http-client.js')
  readonly errors: typeof import('./errors.js')
  readonly response: typeof import('./error-response.js')
}

/** Loads the core's modules afresh, sharing none with an earlier copy. */
async function loadCopy(): Promise<CoreCopy> {
  vi.resetModules();
  return {
    client: await import('./http-client.js'),
    errors: await import('./errors.js'),
    response: await import('./error-response.js'),
  };
}

/** What a caller catches from a client made by `copy` whose method throws `thrown`. */
async function thrownThrough(copy: CoreCopy, thrown: unknown): Promise<unknown> {
  const client = copy.client.createHttpClient({
    async call(): Promise<never> {
      throw thrown;
    },
  }, { name: 'quotes', retry: { attempts: 1 } });
  return client.call().then(() => undefined, (error: unknown) => error);
}

describe('across two module copies of the core', () => {
  it('keeps its set under the key 2.3.0 uses, so both versions share it', () => {
    const error = new Error('refused');

    markUpstream(error);

    const sets = globalThis as Record<symbol, WeakSet<object> | undefined>;
    expect(sets[Symbol.for('open-tomato.service.upstream-errors')]?.has(error)).toBe(true);
  });

  it('answers a peer\'s 404 with 502 when another copy made the client', async () => {
    const maker = await loadCopy();
    const answerer = await loadCopy();
    const refused = Object.assign(new Error('quotes upstream answered 404'), { status: 404 });

    const caught = await thrownThrough(maker, refused);

    expect(maker.response.toErrorResponse).not.toBe(answerer.response.toErrorResponse);
    expect(caught).toBe(refused);
    expect(answerer.response.toErrorResponse(caught))
      .toStrictEqual({ status: 502, body: { code: 'BAD_GATEWAY', message: 'Bad gateway' } });
  });

  it('keeps the 404 of a NotFoundError another copy\'s client throws on purpose', async () => {
    const maker = await loadCopy();
    const answerer = await loadCopy();

    const caught = await thrownThrough(maker, new maker.errors.NotFoundError('no such quote'));

    expect(caught).not.toBeInstanceOf(answerer.errors.NotFoundError);
    expect(answerer.response.toErrorResponse(caught))
      .toStrictEqual({ status: 404, body: { code: 'NOT_FOUND', message: 'no such quote' } });
  });
});
