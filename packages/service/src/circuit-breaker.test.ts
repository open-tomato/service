import { describe, expect, it, vi } from 'vitest';

import { CircuitBreaker, CircuitOpenError } from './circuit-breaker.js';

describe('CircuitBreaker', () => {
  describe('positive cases', () => {
    it('starts in closed state with status "running"', () => {
      const breaker = new CircuitBreaker();
      expect(breaker.state).toBe('closed');
      expect(breaker.status).toBe('running');
    });

    it('returns the resolved value when the call succeeds', async () => {
      const breaker = new CircuitBreaker();
      const result = await breaker.call(async () => 42);
      expect(result).toBe(42);
    });

    it('remains closed after failures below the threshold', async () => {
      const breaker = new CircuitBreaker({ threshold: 3 });
      const failing = vi.fn(async () => {
        throw new Error('transient');
      });

      for (let i = 0; i < 2; i++) {
        await expect(breaker.call(failing)).rejects.toThrow('transient');
      }

      expect(breaker.state).toBe('closed');
      expect(breaker.status).toBe('running');
    });

    it('transitions from open to half-open after timeout elapses', async () => {
      const breaker = new CircuitBreaker({ threshold: 1, timeout: 0 });
      await expect(breaker.call(async () => { throw new Error('fail'); })).rejects.toThrow();

      // timeout: 0 means it should immediately transition when checked
      expect(breaker.state).toBe('half-open');
      expect(breaker.status).toBe('degraded');
    });

    it('closes the circuit after a successful half-open probe', async () => {
      const breaker = new CircuitBreaker({ threshold: 1, timeout: 0 });
      await expect(breaker.call(async () => { throw new Error('fail'); })).rejects.toThrow();

      // Force half-open by checking state (timeout: 0)
      expect(breaker.state).toBe('half-open');

      // Probe succeeds — circuit should close
      await breaker.call(async () => 'ok');
      expect(breaker.state).toBe('closed');
      expect(breaker.status).toBe('running');
    });

    it('resets failure count after a successful call', async () => {
      const breaker = new CircuitBreaker({ threshold: 3 });

      await expect(breaker.call(async () => { throw new Error(); })).rejects.toThrow();
      await expect(breaker.call(async () => { throw new Error(); })).rejects.toThrow();
      await breaker.call(async () => 'ok'); // resets failures

      // Two more failures should not open the circuit (counter was reset)
      await expect(breaker.call(async () => { throw new Error(); })).rejects.toThrow();
      await expect(breaker.call(async () => { throw new Error(); })).rejects.toThrow();
      expect(breaker.state).toBe('closed');
    });
  });

  describe('negative cases', () => {
    it('opens after reaching the failure threshold', async () => {
      const breaker = new CircuitBreaker({ threshold: 3 });
      const failing = vi.fn(async () => {
        throw new Error('persistent');
      });

      for (let i = 0; i < 3; i++) {
        await expect(breaker.call(failing)).rejects.toThrow('persistent');
      }

      expect(breaker.state).toBe('open');
      expect(breaker.status).toBe('error');
    });

    it('throws CircuitOpenError when the circuit is open', async () => {
      const breaker = new CircuitBreaker({ threshold: 1 });
      await expect(breaker.call(async () => { throw new Error('fail'); })).rejects.toThrow();

      expect(breaker.state).toBe('open');
      await expect(breaker.call(async () => 'should not reach')).rejects.toBeInstanceOf(CircuitOpenError);
    });

    it('applies safe defaults: opens after 5 consecutive failures', async () => {
      const breaker = new CircuitBreaker(); // default threshold: 5
      const failing = vi.fn(async () => {
        throw new Error('persistent');
      });

      for (let i = 0; i < 4; i++) {
        await expect(breaker.call(failing)).rejects.toThrow();
        expect(breaker.state).toBe('closed');
      }

      await expect(breaker.call(failing)).rejects.toThrow();
      expect(breaker.state).toBe('open');
    });

    it('re-opens the circuit when a half-open probe fails', async () => {
      // Use a large timeout so state getter doesn't immediately re-transition
      const breaker = new CircuitBreaker({ threshold: 1, timeout: 60_000 });
      await expect(breaker.call(async () => { throw new Error('fail'); })).rejects.toThrow();

      expect(breaker.state).toBe('open');

      // Manually force half-open by backdating the openedAt timestamp
      // by accessing private state via casting
      (breaker as unknown as Record<string, unknown>)['_state'] = 'half-open';
      (breaker as unknown as Record<string, unknown>)['_openedAt'] = null;

      expect(breaker.state).toBe('half-open');

      // probe fails — should go back to open
      await expect(breaker.call(async () => { throw new Error('probe fail'); })).rejects.toThrow('probe fail');
      expect(breaker.state).toBe('open');
      expect(breaker.status).toBe('error');
    });

    it('CircuitOpenError has the correct name and message', () => {
      const err = new CircuitOpenError();
      expect(err.name).toBe('CircuitOpenError');
      expect(err.message).toBe('Circuit is open — call rejected');
      expect(err).toBeInstanceOf(Error);
    });
  });
});

describe('instanceof CircuitOpenError', () => {
  it('rejects anything that is not one, an error with its name and message included', () => {
    const lookalike = Object.assign(new Error('Circuit is open — call rejected'), { name: 'CircuitOpenError' });

    expect(lookalike instanceof CircuitOpenError).toBe(false);
    expect((null as unknown) instanceof CircuitOpenError).toBe(false);
    expect(('CircuitOpenError' as unknown) instanceof CircuitOpenError).toBe(false);
  });

  it('tells a subclass from the class it extends', () => {
    class QuotesOpenError extends CircuitOpenError {}

    expect(new QuotesOpenError() instanceof QuotesOpenError).toBe(true);
    expect(new QuotesOpenError() instanceof CircuitOpenError).toBe(true);
    expect(new CircuitOpenError() instanceof QuotesOpenError).toBe(false);
  });

  it('narrows to the subclass in the types, so its own fields can be read', () => {
    class QuotesOpenError extends CircuitOpenError {
      readonly retryAfter = 30;
    }
    const retryAfterOf = (error: unknown): number | undefined => error instanceof QuotesOpenError
      ? error.retryAfter
      : undefined;

    expect(retryAfterOf(new QuotesOpenError())).toBe(30);
    expect(retryAfterOf(new CircuitOpenError())).toBeUndefined();
  });

  it('adds no property of its own to the error', () => {
    expect(Reflect.ownKeys(new CircuitOpenError()).sort()).toEqual(['message', 'name', 'stack']);
  });
});

/** One loaded copy of the core, as a bundler such as Next.js makes one per entry. */
interface CoreCopy {
  readonly breaker: typeof import('./circuit-breaker.js')
  readonly client: typeof import('./http-client.js')
  readonly response: typeof import('./error-response.js')
}

/** Loads the core's modules afresh, sharing none with an earlier copy. */
async function loadCopy(): Promise<CoreCopy> {
  vi.resetModules();
  return {
    breaker: await import('./circuit-breaker.js'),
    client: await import('./http-client.js'),
    response: await import('./error-response.js'),
  };
}

/** What a caller catches from a breaker of `copy` that is open. */
async function rejectedByOpenBreaker(copy: CoreCopy): Promise<unknown> {
  const breaker = new copy.breaker.CircuitBreaker({ threshold: 1 });
  await breaker.call(() => Promise.reject(new Error('peer down'))).catch(() => undefined);
  return breaker.call(async () => 'should not reach').catch((error: unknown) => error);
}

describe('across two module copies of the core', () => {
  it('reads another copy\'s CircuitOpenError as an instance', async () => {
    const maker = await loadCopy();
    const reader = await loadCopy();

    const caught = await rejectedByOpenBreaker(maker);

    expect(maker.breaker.CircuitOpenError).not.toBe(reader.breaker.CircuitOpenError);
    expect(caught instanceof reader.breaker.CircuitOpenError).toBe(true);
  });

  it('answers 503 for a breaker another copy opened', async () => {
    const maker = await loadCopy();
    const answerer = await loadCopy();

    const caught = await rejectedByOpenBreaker(maker);

    expect(answerer.response.toErrorResponse(caught))
      .toStrictEqual({ status: 503, body: { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' } });
  });

  it('answers 503 for the open breaker of a client another copy made', async () => {
    const maker = await loadCopy();
    const answerer = await loadCopy();
    const client = maker.client.createHttpClient({
      async random(): Promise<never> {
        throw new Error('peer down');
      },
    }, { name: 'quotes', retry: { attempts: 1 }, circuitBreaker: { threshold: 1 } });
    await client.random().catch(() => undefined);

    const caught = await client.random().then(() => undefined, (error: unknown) => error);

    expect(answerer.response.toErrorResponse(caught).status).toBe(503);
  });
});
