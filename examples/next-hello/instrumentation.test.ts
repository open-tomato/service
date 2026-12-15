import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { register } from './instrumentation.js';
import { ConfigError } from './src/config.js';

/** The holder's `ensureStarted`, replaced so no dependency starts. */
const ensureStarted = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock('./src/service/runtime.js', () => ({ ensureStarted }));

/** A connection string whose password a leaked message would show. */
const DATABASE_URL = 'postgres://fake-user:fake-password-abcd@example.com:5432/hello';

beforeEach(() => {
  ensureStarted.mockReset();
  ensureStarted.mockResolvedValue(undefined);
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('DATABASE_URL', DATABASE_URL);
  vi.stubEnv('QUOTES_URL', 'https://quotes.example.com');
  vi.stubEnv('START_MODE', 'eager');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('register under the Node runtime', () => {
  it('starts the runtime once when START_MODE is eager', async () => {
    await register();

    expect(ensureStarted).toHaveBeenCalledTimes(1);
  });

  it('starts the runtime when START_MODE is unset, its default being eager', async () => {
    vi.stubEnv('START_MODE', undefined);

    await register();

    expect(ensureStarted).toHaveBeenCalledTimes(1);
  });

  it('resolves only once the start has resolved', async () => {
    let finish: () => void = () => {};
    ensureStarted.mockReturnValue(new Promise<void>((resolve) => {
      finish = resolve;
    }));
    let settled = false;

    const registering = register().then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(ensureStarted).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    const settledBeforeStart = settled;
    finish();
    await registering;

    expect(settledBeforeStart).toBe(false);
    expect(settled).toBe(true);
  });

  it('rejects with the start error in eager mode', async () => {
    ensureStarted.mockRejectedValue(new Error('fake start failure'));

    await expect(register()).rejects.toThrow('fake start failure');
  });

  it('starts nothing when START_MODE is lazy', async () => {
    vi.stubEnv('START_MODE', 'lazy');

    await register();

    expect(ensureStarted).not.toHaveBeenCalled();
  });

  it('throws a ConfigError naming the bad key and never its value', async () => {
    vi.stubEnv('DATABASE_URL', 'mysql://fake-user:fake-password-abcd@example.com/hello');

    const error: unknown = await register().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).keys).toEqual(['DATABASE_URL']);
    expect((error as ConfigError).message).not.toContain('fake-password-abcd');
    expect(ensureStarted).not.toHaveBeenCalled();
  });
});

describe('register under another runtime', () => {
  it('does nothing under the edge runtime, even when eager', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge');

    await register();

    expect(ensureStarted).not.toHaveBeenCalled();
  });

  it('does nothing when NEXT_RUNTIME is unset, and reads no config', async () => {
    vi.stubEnv('NEXT_RUNTIME', undefined);
    vi.stubEnv('DATABASE_URL', undefined);

    await expect(register()).resolves.toBeUndefined();
    expect(ensureStarted).not.toHaveBeenCalled();
  });
});
