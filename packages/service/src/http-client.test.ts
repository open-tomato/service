import type { HttpClientOpts, TypedClient } from './types.js';

import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { CircuitOpenError } from './circuit-breaker.js';
import { createHealthCheck } from './health-check.js';
import { createHttpClient } from './http-client.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

class FakeClient {
  fetchData = vi.fn(async (): Promise<string> => 'ok');
  getUser = vi.fn(async (id: number): Promise<{ id: number }> => ({ id }));
  readonly baseUrl = 'https://api.example.com';
}

// ---------------------------------------------------------------------------
// Positive tests
// ---------------------------------------------------------------------------

describe('createHttpClient — positive', () => {
  it('returns the underlying client resolved value through the Proxy', async () => {
    const sdk = new FakeClient();
    const client = createHttpClient(sdk, { name: 'fake' });

    const result = await client.fetchData();

    expect(result).toBe('ok');
    expect(sdk.fetchData).toHaveBeenCalledTimes(1);
  });

  it('forwards arguments to the underlying method', async () => {
    const sdk = new FakeClient();
    const client = createHttpClient(sdk, { name: 'fake' });

    const result = await client.getUser(42);

    expect(result).toEqual({ id: 42 });
    expect(sdk.getUser).toHaveBeenCalledWith(42);
  });

  it('exposes non-function properties from the underlying client', () => {
    const sdk = new FakeClient();
    const client = createHttpClient(sdk, { name: 'fake' });

    expect(client.baseUrl).toBe('https://api.example.com');
  });

  it('starts with status "running" (circuit closed)', async () => {
    const sdk = new FakeClient();
    const client = createHttpClient(sdk, { name: 'fake' });

    expect(client.status).toBe('running');
  });

  it('start() clears stopped state', async () => {
    const sdk = new FakeClient();
    const client = createHttpClient(sdk, { name: 'fake' });

    await client.stop();
    expect(client.status).toBe('stopped');

    await client.start();
    expect(client.status).toBe('running');
  });

  it('stop() sets status to "stopped"', async () => {
    const sdk = new FakeClient();
    const client = createHttpClient(sdk, { name: 'fake' });

    await client.stop();

    expect(client.status).toBe('stopped');
  });

  it('succeeds on a retry attempt after transient failure', async () => {
    let calls = 0;
    const sdk = {
      fetch: async () => {
        calls++;
        if (calls < 3) throw new Error('transient');
        return 'recovered';
      },
    };

    const client = createHttpClient(sdk, {
      name: 'fake',
      retry: { attempts: 5, backoff: 'linear', jitter: false },
    });

    const result = await client.fetch();

    expect(result).toBe('recovered');
    expect(calls).toBe(3);
  });

  it('status transitions to "running" after a successful call resets the circuit', async () => {
    let failCount = 0;
    const sdk = {
      action: async () => {
        if (failCount < 4) {
          failCount++;
          throw new Error('fail');
        }
        return 'ok';
      },
    };

    // threshold 5 so 4 failures keep circuit closed
    const client = createHttpClient(sdk, {
      name: 'fake',
      retry: { attempts: 1 },
      circuitBreaker: { threshold: 5, timeout: 30_000 },
    });

    // 4 failures — circuit still closed
    for (let i = 0; i < 4; i++) {
      await expect(client.action()).rejects.toThrow('fail');
    }

    expect(client.status).toBe('running');

    // success — resets failure counter
    const result = await client.action();
    expect(result).toBe('ok');
    expect(client.status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// Negative tests
// ---------------------------------------------------------------------------

describe('createHttpClient — negative', () => {
  it('surfaces CircuitOpenError when the circuit is open (retry budget not involved)', async () => {
    const sdk = {
      action: vi.fn(async () => {
        throw new Error('upstream error');
      }),
    };

    // threshold 1 so the first failure opens the circuit
    const client = createHttpClient(sdk, {
      name: 'fake',
      retry: { attempts: 1 },
      circuitBreaker: { threshold: 1, timeout: 60_000 },
    });

    // First call fails and opens the circuit
    await expect(client.action()).rejects.toThrow('upstream error');
    expect(client.status).toBe('error');

    // Second call should be rejected by the open circuit without calling the sdk
    const callsBefore = (sdk.action as ReturnType<typeof vi.fn>).mock.calls.length;
    await expect(client.action()).rejects.toBeInstanceOf(CircuitOpenError);
    expect((sdk.action as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);
  });

  it('exhausts retry attempts and propagates the last error', async () => {
    const sdk = {
      fetch: vi.fn(async () => {
        throw new Error('persistent failure');
      }),
    };

    const client = createHttpClient(sdk, {
      name: 'fake',
      retry: { attempts: 3, backoff: 'linear', jitter: false },
      circuitBreaker: { threshold: 10 }, // high threshold so circuit stays closed
    });

    await expect(client.fetch()).rejects.toThrow('persistent failure');
    expect((sdk.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(3);
  });

  it('records a single circuit-breaker failure after all retries are exhausted', async () => {
    let failures = 0;
    const sdk = {
      action: async () => {
        failures++;
        throw new Error('fail');
      },
    };

    // threshold 2: circuit opens after 2 circuit-breaker failures
    // Each call does 3 retry attempts but counts as 1 circuit-breaker failure
    const client = createHttpClient(sdk, {
      name: 'fake',
      retry: { attempts: 3, backoff: 'linear', jitter: false },
      circuitBreaker: { threshold: 2, timeout: 60_000 },
    });

    // First call: 3 retries, 1 circuit-breaker failure recorded — circuit still closed
    await expect(client.action()).rejects.toThrow('fail');
    expect(client.status).toBe('running');
    expect(failures).toBe(3);

    // Second call: 3 retries, 2nd circuit-breaker failure — circuit opens
    await expect(client.action()).rejects.toThrow('fail');
    expect(client.status).toBe('error');
    expect(failures).toBe(6);

    // Third call: circuit is open, no sdk call
    await expect(client.action()).rejects.toBeInstanceOf(CircuitOpenError);
    expect(failures).toBe(6); // unchanged
  });
});

// ---------------------------------------------------------------------------
// Name
// ---------------------------------------------------------------------------

/** The error a missing or blank name raises: a TypeError that names the field. */
const NAME_ERROR = new TypeError('createHttpClient: opts.name must be a non-empty string');

describe('createHttpClient — name', () => {
  it('names the client from opts.name', () => {
    const client = createHttpClient(new FakeClient(), { name: 'inventory' });

    expect(client.name).toBe('inventory');
  });

  it('keeps two clients apart by name', () => {
    const inventory = createHttpClient(new FakeClient(), { name: 'inventory' });
    const payments = createHttpClient(new FakeClient(), { name: 'payments' });

    expect([inventory.name, payments.name]).toEqual(['inventory', 'payments']);
  });

  it('requires a string name in its options type', () => {
    expectTypeOf<HttpClientOpts['name']>().toEqualTypeOf<string>();
  });

  it('rejects a call without options', () => {
    // @ts-expect-error -- the options are required, for their name
    expect(() => createHttpClient(new FakeClient())).toThrow(NAME_ERROR);
  });

  it('rejects options without a name', () => {
    // @ts-expect-error -- name is required
    expect(() => createHttpClient(new FakeClient(), { retry: { attempts: 1 } })).toThrow(NAME_ERROR);
  });

  it.each(['', '   '])('rejects the blank name %j', (name) => {
    expect(() => createHttpClient(new FakeClient(), { name })).toThrow(NAME_ERROR);
  });
});

// ---------------------------------------------------------------------------
// check and required
// ---------------------------------------------------------------------------

describe('createHttpClient — check', () => {
  it('has no check of its own when none is given', () => {
    const client = createHttpClient(new FakeClient(), { name: 'fake' });

    expect(client.check).toBeUndefined();
  });

  it('passes the signal to the given check, bypassing the wrapped client', async () => {
    const check = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {});
    const sdk = new FakeClient();
    const client = createHttpClient(sdk, { name: 'fake', check });
    const controller = new AbortController();

    await client.check?.(controller.signal);

    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]?.[0]).toBe(controller.signal);
    expect(sdk.fetchData).not.toHaveBeenCalled();
  });

  it('runs the check while the breaker is open, with no retry', async () => {
    const sdk = {
      action: vi.fn(async () => {
        throw new Error('upstream error');
      }),
    };
    const fault = new Error('peer not ready');
    const check = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {
      throw fault;
    });
    const client = createHttpClient(sdk, {
      name: 'fake',
      retry: { attempts: 3, backoff: 'linear' },
      circuitBreaker: { threshold: 1, timeout: 60_000 },
      check,
    });
    await expect(client.action()).rejects.toThrow('upstream error');
    expect(client.status).toBe('error');

    await expect(client.check?.(new AbortController().signal)).rejects.toBe(fault);

    expect(check).toHaveBeenCalledTimes(1);
    expect(client.status).toBe('error');
  });

  it('leaves status as it was when the check rejects', async () => {
    const client = createHttpClient(new FakeClient(), {
      name: 'fake',
      check: () => Promise.reject(new Error('peer not ready')),
    });

    await expect(client.check?.(new AbortController().signal)).rejects.toThrow('peer not ready');
    expect(client.status).toBe('running');
  });

  it('serves the given check before a check method of the wrapped client', async () => {
    const sdk = { check: vi.fn(async () => 'sdk') };
    const check = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {});
    const client = createHttpClient(sdk, { name: 'fake', check });

    await client.check?.(new AbortController().signal);

    expect(check).toHaveBeenCalledTimes(1);
    expect(sdk.check).not.toHaveBeenCalled();
  });
});

describe('createHttpClient — required', () => {
  it('leaves required unset when none is given', () => {
    expect(createHttpClient(new FakeClient(), { name: 'fake' }).required).toBeUndefined();
  });

  it.each([true, false])('carries required: %s', (required) => {
    expect(createHttpClient(new FakeClient(), { name: 'fake', required }).required).toBe(required);
  });

  it('keeps required as given when the client is assigned another', () => {
    const client = createHttpClient(new FakeClient(), { name: 'fake', required: true });

    // @ts-expect-error -- required is read-only on Dependency
    client.required = false;

    expect(client.required).toBe(true);
  });

  it('types check and required on its options as optional', () => {
    expectTypeOf<HttpClientOpts['required']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<HttpClientOpts['check']>()
      .toEqualTypeOf<((signal: AbortSignal) => Promise<void>) | undefined>();
  });
});

/** An SDK that carries `check` and `required` members of its own. */
class SdkWithCheck {
  check = vi.fn(async (): Promise<string> => 'sdk');
  readonly required = true;
}

describe('createHttpClient — over an SDK with its own check and required', () => {
  it('reads check as undefined when no check is given', () => {
    const client = createHttpClient(new SdkWithCheck(), { name: 'fake' });

    expect(client.check).toBeUndefined();
  });

  it('is never probed through the SDK by a health run', async () => {
    const sdk = new SdkWithCheck();
    const client = createHttpClient(sdk, { name: 'fake' });
    const runner = createHealthCheck([{ kind: 'client', target: client }], { cacheMs: 0 });

    const entries = await runner.run();

    expect(sdk.check).not.toHaveBeenCalled();
    expect(entries).toEqual([{ name: 'fake', status: 'running', required: false }]);
  });

  it('reaches the SDK check through a given check that calls it', async () => {
    const sdk = new SdkWithCheck();
    const client = createHttpClient(sdk, {
      name: 'fake',
      async check() {
        await sdk.check();
      },
    });
    const runner = createHealthCheck([{ kind: 'client', target: client }], { cacheMs: 0 });

    await runner.run();

    expect(sdk.check).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no check', {}],
    ['a check', { check: async (): Promise<void> => {} }],
  ])('serves required from its options and never from the SDK, given %s', (_given, opts) => {
    const unset = createHttpClient(new SdkWithCheck(), { name: 'fake', ...opts });
    const given = createHttpClient(new SdkWithCheck(), { name: 'fake', required: false, ...opts });

    expect(unset.required).toBeUndefined();
    expect(given.required).toBe(false);
  });
});

/** An SDK whose own `required` holds something other than a flag. */
class SdkWithRequiredField {
  readonly required = 'id' as string;
}

/** An SDK with a private member and neither `check` nor `required`. */
class SdkWithPrivateMember {
  private readonly region = 'eu';

  async describe(): Promise<string> {
    return `region ${this.region}`;
  }
}

describe('createHttpClient — the type over an SDK with its own check or required', () => {
  it('refuses an unguarded call of check and accepts a guarded one', async () => {
    const sdk = new SdkWithCheck();
    const client = createHttpClient(sdk, { name: 'fake' });
    const unguarded = async (signal: AbortSignal) => {
      // @ts-expect-error -- check is optional here, whatever the SDK declares
      await client.check(signal);
    };

    await client.check?.(new AbortController().signal);

    expectTypeOf(unguarded).toBeFunction(); // never called: it would throw
    expectTypeOf(client.check).toEqualTypeOf<HttpClientOpts['check']>();
    expect(sdk.check).not.toHaveBeenCalled();
  });

  it('reads required as an optional flag, not as the type the SDK gives it', () => {
    const client = createHttpClient(new SdkWithRequiredField(), { name: 'fake' });

    expectTypeOf(client.required).toEqualTypeOf<boolean | undefined>();
    expect(client.required).toBeUndefined();
  });

  it('keeps a client over an SDK with neither key assignable to the SDK class', async () => {
    const sdk: SdkWithPrivateMember = createHttpClient(new SdkWithPrivateMember(), { name: 'fake' });

    await expect(sdk.describe()).resolves.toBe('region eu');
  });

  it('accepts clients over both kinds of SDK in one list', () => {
    const clients: TypedClient<unknown>[] = [
      createHttpClient(new SdkWithPrivateMember(), { name: 'neither' }),
      createHttpClient(new SdkWithCheck(), { name: 'own-check' }),
    ];

    expect(clients.map(client => client.name)).toEqual(['neither', 'own-check']);
  });
});
