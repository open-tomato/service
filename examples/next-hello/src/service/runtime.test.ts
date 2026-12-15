import type { ServiceLoggerOptions } from './logger.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * State shared by every module copy the test loads: `vi.resetModules()`
 * re-runs each mock factory, so the counters live here, outside them.
 */
const seen = vi.hoisted(() => ({
  /** Pools the fake postgres.js driver opened. */
  connects: 0,
  /** Calls to the core's `resolveIdentity`. */
  identities: 0,
  /** Every log line written, as JSON text. */
  lines: [] as string[],
}));

// postgres.js, faked: a pool with the surface drizzle reads, whose `select 1` answers one row.
vi.mock('postgres', () => ({
  default: () => {
    seen.connects += 1;
    const unsafe = () => {
      const pending = Promise.resolve([{ '?column?': 1 }]);
      return Object.assign(pending, { values: () => pending });
    };
    return { options: { parsers: {}, serializers: {} }, unsafe, end: async () => {} };
  },
}));

// The core, with `resolveIdentity` counted and otherwise its own.
vi.mock('@open-tomato/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@open-tomato/service')>();
  return {
    ...actual,
    resolveIdentity: (...args: Parameters<typeof actual.resolveIdentity>) => {
      seen.identities += 1;
      return actual.resolveIdentity(...args);
    },
  };
});

// The logger, writing to `seen.lines` instead of stdout.
vi.mock('./logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./logger.js')>();
  return {
    ...actual,
    createServiceLogger: (options: ServiceLoggerOptions = {}) => actual.createServiceLogger({
      ...options,
      stream: { write: (line: string) => seen.lines.push(line) },
    }),
  };
});

/** The key the holder lives under, read from the registry as every module copy reads it. */
const KEY = Symbol.for('open-tomato.next-hello.runtime');

/** How many `dependency started` lines name `dependency`. */
function starts(dependency: string): number {
  return seen.lines
    .map((line) => JSON.parse(line) as { msg?: string; dependency?: string })
    .filter((record) => record.msg === 'dependency started' && record.dependency === dependency)
    .length;
}

/** Loads a fresh copy of the holder module, as Next.js does for a second bundle. */
async function loadCopy(): Promise<typeof import('./runtime.js')> {
  vi.resetModules();
  return import('./runtime.js');
}

beforeEach(() => {
  seen.connects = 0;
  seen.identities = 0;
  seen.lines.length = 0;
  Reflect.deleteProperty(globalThis, KEY);
  vi.stubEnv('DATABASE_URL', 'postgres://fake-user:fake-password-abcd@example.com:5432/hello');
  vi.stubEnv('QUOTES_URL', 'https://quotes.example.com');
  vi.stubEnv('START_MODE', 'eager');
  vi.stubEnv('LOG_LEVEL', 'info');
  vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_fake-abcd');
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'fake-sha-abcd');
  // The stack's own variables win over a detector; blank ones answer nothing.
  vi.stubEnv('DEPLOY_ID', '');
  vi.stubEnv('SERVICE_ENV', '');
  vi.stubEnv('SERVICE_REVISION', '');
});

afterEach(async () => {
  const held = (globalThis as Record<symbol, { runtime?: { stop(): Promise<unknown> } } | undefined>)[KEY];
  await held?.runtime?.stop();
  Reflect.deleteProperty(globalThis, KEY);
  vi.unstubAllEnvs();
});

describe('the runtime holder', () => {
  it('keys the holder by Symbol.for, so every module copy reads the same key', async () => {
    const { RUNTIME_KEY } = await loadCopy();

    expect(RUNTIME_KEY).toBe(KEY);
  });

  it('creates nothing on import: no runtime on globalThis, no pool, no identity', async () => {
    await loadCopy();

    expect(Reflect.has(globalThis, KEY)).toBe(false);
    expect(seen.connects).toBe(0);
    expect(seen.identities).toBe(0);
  });

  it('starts each dependency once and resolves one identity across two module copies', async () => {
    const first = await loadCopy();
    const second = await loadCopy();

    await Promise.all([first.ensureStarted(), second.ensureStarted()]);
    await first.ensureStarted();
    await second.ensureStarted();

    // The control: two module copies, each with its own functions.
    expect(second.ensureStarted).not.toBe(first.ensureStarted);
    expect(second.getRuntime()).toBe(first.getRuntime());
    expect(first.getRuntime().state).toBe('running');
    expect(seen.connects).toBe(1);
    expect(starts('postgres')).toBe(1);
    expect(starts('quotes')).toBe(1);
    expect(seen.identities).toBe(1);
    expect(await second.getIdentity()).toBe(await first.getIdentity());
  });

  it('resolves the identity through the vercel detector', async () => {
    const { ensureStarted, getIdentity } = await loadCopy();

    await ensureStarted();

    expect(await getIdentity()).toMatchObject({
      revision: 'fake-sha-abcd',
      deployId: 'dpl_fake-abcd',
      environment: 'preview',
    });
  });

  it('resolves the identity once when it is asked for before the first start', async () => {
    const first = await loadCopy();
    const second = await loadCopy();

    const early = await first.getIdentity();
    await second.ensureStarted();

    expect(seen.identities).toBe(1);
    expect(await second.getIdentity()).toBe(early);
  });

  it('logs the runtime lines under the Runtime domain', async () => {
    const { ensureStarted } = await loadCopy();

    await ensureStarted();

    const started = seen.lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record['msg'] === 'dependency started');
    expect(started).toHaveLength(2);
    expect(started.every((record) => record['domain'] === 'Runtime' && record['scope'] === 'lifecycle')).toBe(true);
  });

  it('throws a ConfigError naming the bad key, keeps no holder, and reads env again on the next call', async () => {
    vi.stubEnv('DATABASE_URL', 'not-a-url');
    const { getRuntime } = await loadCopy();

    expect(getRuntime).toThrow('invalid env: DATABASE_URL');
    expect(getRuntime).not.toThrow('not-a-url');
    expect(Reflect.has(globalThis, KEY)).toBe(false);

    vi.stubEnv('DATABASE_URL', 'postgres://fake-user:fake-password-abcd@example.com:5432/hello');
    expect(getRuntime().state).toBe('idle');
  });
});

describe('createServiceRuntime', () => {
  // The control for the holder's test: two runtimes do start twice, so the counters can read 2.
  it('starts its dependencies anew for each runtime it creates', async () => {
    const { createServiceRuntime } = await loadCopy();
    const { loadConfig } = await import('../config.js');
    const { createServiceLogger } = await import('./logger.js');
    const config = loadConfig(process.env);
    const runtimes = [
      createServiceRuntime(config, createServiceLogger()),
      createServiceRuntime(config, createServiceLogger()),
    ];

    await Promise.all(runtimes.map((runtime) => runtime.ensureStarted()));

    expect(seen.connects).toBe(2);
    expect(starts('postgres')).toBe(2);
    expect(starts('quotes')).toBe(2);
    await Promise.all(runtimes.map((runtime) => runtime.stop()));
  });
});
