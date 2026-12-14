import type { IdentityDetector, IdentityFields } from './identity.js';
import type { Logger } from './logger.js';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { vercel } from './detectors/vercel.js';
import { readEnv } from './env.js';
import { resolveIdentity } from './identity.js';

interface Call { readonly level: string; readonly args: readonly unknown[] }

/** A logger that records every call it gets. */
function recordingLogger() {
  const calls: Call[] = [];
  const at = (level: string) => (...args: unknown[]): void => {
    calls.push({ level, args });
  };
  const logger: Logger = {
    trace: at('trace'),
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    fatal: at('fatal'),
    child: () => logger,
  };
  return { calls, logger };
}

/** An environment reader over a fixed set of variables. */
function envOf(vars: Readonly<Record<string, string>> = {}): (name: string) => string | undefined {
  return (name) => vars[name];
}

/** A detector that answers `fields` after `ms` on the timers. */
function after(ms: number, fields: Partial<IdentityFields>, finished?: string[], label?: string): IdentityDetector {
  return () => new Promise((resolve) => {
    setTimeout(() => {
      if (finished !== undefined && label !== undefined) finished.push(label);
      resolve(fields);
    }, ms);
  });
}

/** Watches a promise, so a test can ask whether it has settled yet. */
function watch<T>(promise: Promise<T>): { readonly settled: () => boolean } {
  let settled = false;
  void promise.finally(() => {
    settled = true;
  });
  return { settled: () => settled };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Moves the fake timers on by `ms`, then lets the promise chains they settle run out. The sync
 * advance and the drained microtasks keep the suite on the timer API both vitest and bun have.
 */
async function advance(ms: number): Promise<void> {
  vi.advanceTimersByTime(ms);
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

// The named detectors below are function declarations: bun's transpiler inlines a const used
// once, and the inlined arrow then has no name, so `const hangs = () => ...` reads as ''.
describe('resolveIdentity', () => {
  describe('detector failures', () => {
    it('skips a detector that never resolves at its limit, with one warn line naming it', async () => {
      vi.useFakeTimers();
      const { calls, logger } = recordingLogger();
      function hangs(): Promise<never> {
        return new Promise(() => {});
      }
      const next: IdentityDetector = () => ({ revision: 'from-next' });

      const resolving = resolveIdentity({ config: { detectors: [hangs, next] }, logger, env: envOf() });
      const watched = watch(resolving);
      await advance(1999);
      expect(watched.settled()).toBe(false);
      await advance(1);
      const identity = await resolving;

      expect(identity.revision).toBe('from-next');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.level).toBe('warn');
      expect(calls[0]?.args).toStrictEqual([
        { detector: 'hangs', timeoutMs: 2000 },
        'identity detector hangs timed out; skipped',
      ]);
    });

    it('holds each detector to detectorTimeoutMs when it is given', async () => {
      vi.useFakeTimers();
      const { calls, logger } = recordingLogger();
      function hangs(): Promise<never> {
        return new Promise(() => {});
      }

      const resolving = resolveIdentity({ config: { detectors: [hangs] }, logger, env: envOf(), detectorTimeoutMs: 50 });
      await advance(50);
      await resolving;

      expect(calls[0]?.args[0]).toStrictEqual({ detector: 'hangs', timeoutMs: 50 });
    });

    it('skips a detector that throws, with one warn line carrying the error, and uses the next one', async () => {
      const { calls, logger } = recordingLogger();
      const error = new Error('no metadata');
      function throws(): never {
        throw error;
      }
      const next: IdentityDetector = () => ({ deployId: 'deploy-7' });

      const identity = await resolveIdentity({ config: { detectors: [throws, next] }, logger, env: envOf() });

      expect(identity.deployId).toBe('deploy-7');
      expect(calls).toStrictEqual([
        { level: 'warn', args: [{ detector: 'throws', err: error }, 'identity detector throws failed; skipped'] },
      ]);
    });

    it('skips a detector that rejects, with one warn line, and uses the next one', async () => {
      const { calls, logger } = recordingLogger();
      const error = new Error('lookup failed');
      function rejects(): Promise<never> {
        return Promise.reject(error);
      }
      const next: IdentityDetector = async () => ({ deployId: 'deploy-8' });

      const identity = await resolveIdentity({ config: { detectors: [rejects, next] }, logger, env: envOf() });

      expect(identity.deployId).toBe('deploy-8');
      expect(calls).toStrictEqual([
        { level: 'warn', args: [{ detector: 'rejects', err: error }, 'identity detector rejects failed; skipped'] },
      ]);
    });

    it('names a detector with no function name by its index, counted from 0', async () => {
      const { calls, logger } = recordingLogger();
      const answers: IdentityDetector = () => ({});

      await resolveIdentity({
        config: { detectors: [answers, () => Promise.reject(new Error('anonymous'))] },
        logger,
        env: envOf(),
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.args[0]).toMatchObject({ detector: 'detector 1' });
      expect(calls[0]?.args[1]).toBe('identity detector detector 1 failed; skipped');
    });

    it('refuses a detectorTimeoutMs that is not a positive finite number', async () => {
      const { logger } = recordingLogger();

      for (const detectorTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(resolveIdentity({ logger, env: envOf(), detectorTimeoutMs })).rejects.toThrow(RangeError);
      }
      await expect(resolveIdentity({ logger, env: envOf(), detectorTimeoutMs: 0 }))
        .rejects.toThrow('detectorTimeoutMs must be a positive finite number, got 0');
    });
  });

  describe('order', () => {
    it('takes a config value over the variables and the detectors', async () => {
      const { logger } = recordingLogger();
      const detector: IdentityDetector = () => ({ revision: 'from-detector' });
      const env = envOf({ SERVICE_REVISION: 'from-variable' });

      const identity = await resolveIdentity({ config: { revision: 'from-config', detectors: [detector] }, logger, env });

      expect(identity.revision).toBe('from-config');
    });

    it('takes SERVICE_REVISION over a detector, and the detector when the variable is unset', async () => {
      const { logger } = recordingLogger();
      const detector: IdentityDetector = () => ({ revision: 'from-detector' });

      const withVariable = await resolveIdentity({
        config: { detectors: [detector] },
        logger,
        env: envOf({ SERVICE_REVISION: 'from-variable' }),
      });
      const withoutVariable = await resolveIdentity({ config: { detectors: [detector] }, logger, env: envOf() });

      expect(withVariable.revision).toBe('from-variable');
      expect(withoutVariable.revision).toBe('from-detector');
    });

    it('reads each field from its own variable', async () => {
      const { logger } = recordingLogger();
      const env = envOf({
        SERVICE_VERSION: '2.3.0',
        SERVICE_REVISION: '9f1c2ab',
        DEPLOY_ID: 'deploy-42',
        INSTANCE_ID: 'orders-1',
        SERVICE_ENV: 'staging',
      });

      const identity = await resolveIdentity({ logger, env });

      expect(identity).toStrictEqual({
        version: '2.3.0',
        revision: '9f1c2ab',
        deployId: 'deploy-42',
        instanceId: 'orders-1',
        environment: 'staging',
      });
    });

    it('takes SERVICE_ENV over NODE_ENV, and NODE_ENV for environment only', async () => {
      const { logger } = recordingLogger();

      const both = await resolveIdentity({ logger, env: envOf({ SERVICE_ENV: 'staging', NODE_ENV: 'production' }) });
      const nodeOnly = await resolveIdentity({ logger, env: envOf({ NODE_ENV: 'production' }), randomId: () => 'id' });

      expect(both.environment).toBe('staging');
      expect(nodeOnly).toStrictEqual({ version: 'unknown', instanceId: 'id', environment: 'production' });
    });

    it('takes a detector environment over NODE_ENV', async () => {
      const { logger } = recordingLogger();
      const detector: IdentityDetector = () => ({ environment: 'preview' });

      const identity = await resolveIdentity({
        config: { detectors: [detector] },
        logger,
        env: envOf({ NODE_ENV: 'production' }),
      });

      expect(identity.environment).toBe('preview');
    });

    it('takes SERVICE_ENV over a detector environment', async () => {
      const { logger } = recordingLogger();
      const detector: IdentityDetector = () => ({ environment: 'preview' });

      const identity = await resolveIdentity({
        config: { detectors: [detector] },
        logger,
        env: envOf({ SERVICE_ENV: 'staging', NODE_ENV: 'production' }),
      });

      expect(identity.environment).toBe('staging');
    });

    it('takes the vercel detector VERCEL_ENV over NODE_ENV, and SERVICE_ENV over both', async () => {
      const { logger } = recordingLogger();
      const base = { VERCEL_ENV: 'preview', NODE_ENV: 'production' };

      const detected = await resolveIdentity({ config: { detectors: [vercel] }, logger, env: envOf(base) });
      const explicit = await resolveIdentity({
        config: { detectors: [vercel] },
        logger,
        env: envOf({ ...base, SERVICE_ENV: 'staging' }),
      });

      expect(detected.environment).toBe('preview');
      expect(explicit.environment).toBe('staging');
    });

    it('takes NODE_ENV when it is the only source of environment', async () => {
      const { logger } = recordingLogger();

      const identity = await resolveIdentity({ logger, env: envOf({ NODE_ENV: 'production' }) });

      expect(identity.environment).toBe('production');
    });

    it('takes NODE_ENV after a detector that answers no environment', async () => {
      const { logger } = recordingLogger();
      const detector: IdentityDetector = () => ({ revision: 'from-detector' });

      const identity = await resolveIdentity({
        config: { detectors: [detector] },
        logger,
        env: envOf({ NODE_ENV: 'production' }),
      });

      expect(identity.environment).toBe('production');
      expect(identity.revision).toBe('from-detector');
    });

    it('takes the first listed detector over a faster later one', async () => {
      vi.useFakeTimers();
      const { logger } = recordingLogger();
      const finished: string[] = [];
      const slow = after(100, { revision: 'from-slow' }, finished, 'slow');
      const fast = after(10, { revision: 'from-fast' }, finished, 'fast');

      const resolving = resolveIdentity({ config: { detectors: [slow, fast] }, logger, env: envOf() });
      await advance(10);
      expect(finished).toStrictEqual(['fast']);
      await advance(90);
      const identity = await resolving;

      expect(finished).toStrictEqual(['fast', 'slow']);
      expect(identity.revision).toBe('from-slow');
    });

    it('merges the fields of several detectors, each from the first that answers it', async () => {
      const { logger } = recordingLogger();
      const first: IdentityDetector = () => ({ revision: 'r1' });
      const second: IdentityDetector = async () => ({ revision: 'r2', deployId: 'd2' });

      const identity = await resolveIdentity({ config: { detectors: [first, second] }, logger, env: envOf() });

      expect(identity.revision).toBe('r1');
      expect(identity.deployId).toBe('d2');
    });

    it('starts every detector at once, so two slow ones take as long as one', async () => {
      vi.useFakeTimers();
      const { calls, logger } = recordingLogger();
      const first = after(1500, { revision: 'r1' });
      const second = after(1500, { deployId: 'd2' });

      const resolving = resolveIdentity({ config: { detectors: [first, second] }, logger, env: envOf() });
      const watched = watch(resolving);
      await advance(1500);

      expect(watched.settled()).toBe(true);
      expect(await resolving).toMatchObject({ revision: 'r1', deployId: 'd2' });
      expect(calls).toHaveLength(0);
    });
  });

  describe('answers', () => {
    it('trims the values it keeps', async () => {
      const { logger } = recordingLogger();
      const detector: IdentityDetector = () => ({ deployId: ' deploy-1\n' });

      const identity = await resolveIdentity({
        config: { version: ' 2.3.0 ', detectors: [detector] },
        logger,
        env: envOf({ SERVICE_REVISION: '\t9f1c2ab\n' }),
      });

      expect(identity.version).toBe('2.3.0');
      expect(identity.revision).toBe('9f1c2ab');
      expect(identity.deployId).toBe('deploy-1');
    });

    it('passes over a value that is empty after trimming, in each source', async () => {
      const { logger } = recordingLogger();
      const blank: IdentityDetector = () => ({ environment: '   ' });
      const next: IdentityDetector = () => ({ environment: 'from-next' });

      const identity = await resolveIdentity({
        config: { environment: ' ', detectors: [blank, next] },
        logger,
        env: envOf({ SERVICE_ENV: '', NODE_ENV: '\n' }),
      });

      expect(identity.environment).toBe('from-next');
    });

    it('passes over a detector value that is not a string, and keys it does not know', async () => {
      const { logger } = recordingLogger();
      const odd = (() => ({ revision: 42, region: 'eu' })) as unknown as IdentityDetector;

      const identity = await resolveIdentity({ config: { detectors: [odd] }, logger, env: envOf(), randomId: () => 'id' });

      expect(identity).toStrictEqual({ version: 'unknown', instanceId: 'id' });
    });

    it('answers nothing for a detector that returns undefined or a non-object, with no warn line', async () => {
      const { calls, logger } = recordingLogger();
      const none: IdentityDetector = () => undefined;
      const odd = (() => 'revision') as unknown as IdentityDetector;

      const identity = await resolveIdentity({ config: { detectors: [none, odd] }, logger, env: envOf(), randomId: () => 'id' });

      expect(identity).toStrictEqual({ version: 'unknown', instanceId: 'id' });
      expect(calls).toHaveLength(0);
    });

    it('hands each detector the env reader it was given', async () => {
      const { logger } = recordingLogger();
      const env = envOf({ VERCEL_GIT_COMMIT_SHA: 'abc123' });
      const seen: unknown[] = [];
      const detector: IdentityDetector = (read) => {
        seen.push(read);
        return { revision: read('VERCEL_GIT_COMMIT_SHA') };
      };

      const identity = await resolveIdentity({ config: { detectors: [detector] }, logger, env });

      expect(seen).toStrictEqual([env]);
      expect(identity.revision).toBe('abc123');
    });

    it('reads the variables through readEnv when no reader is given, and hands it to the detectors', async () => {
      const before = process.env.SERVICE_REVISION;
      process.env.SERVICE_REVISION = 'from-process';
      try {
        const { logger } = recordingLogger();
        const seen: unknown[] = [];
        const detector: IdentityDetector = (read) => {
          seen.push(read);
          return undefined;
        };

        const identity = await resolveIdentity({ config: { detectors: [detector] }, logger });

        expect(identity.revision).toBe('from-process');
        expect(seen).toStrictEqual([readEnv]);
      } finally {
        if (before === undefined) delete process.env.SERVICE_REVISION;
        else process.env.SERVICE_REVISION = before;
      }
    });
  });

  describe('fallback', () => {
    it('answers a UUID instanceId that differs across two calls, with no config and no variables', async () => {
      const { logger } = recordingLogger();

      const first = await resolveIdentity({ logger, env: envOf() });
      const second = await resolveIdentity({ logger, env: envOf() });

      expect(first.instanceId).toMatch(UUID);
      expect(second.instanceId).toMatch(UUID);
      expect(first.instanceId).not.toBe(second.instanceId);
    });

    it('answers unknown for the version and leaves the other fields unset', async () => {
      const { logger } = recordingLogger();

      const identity = await resolveIdentity({ logger, env: envOf(), randomId: () => 'instance-1' });

      expect(identity).toStrictEqual({ version: 'unknown', instanceId: 'instance-1' });
    });

    it('takes fallbackVersion, trimmed, when no source answers a version, and unknown for a blank one', async () => {
      const { logger } = recordingLogger();

      const given = await resolveIdentity({ logger, env: envOf(), fallbackVersion: ' 1.4.0 ' });
      const blank = await resolveIdentity({ logger, env: envOf(), fallbackVersion: '  ' });

      expect(given.version).toBe('1.4.0');
      expect(blank.version).toBe('unknown');
    });

    it('takes SERVICE_VERSION over fallbackVersion, and INSTANCE_ID over randomId', async () => {
      const { logger } = recordingLogger();
      const randomId = vi.fn(() => 'random');

      const identity = await resolveIdentity({
        logger,
        env: envOf({ SERVICE_VERSION: '3.0.0', INSTANCE_ID: 'orders-1' }),
        fallbackVersion: '1.4.0',
        randomId,
      });

      expect(identity.version).toBe('3.0.0');
      expect(identity.instanceId).toBe('orders-1');
      expect(randomId).not.toHaveBeenCalled();
    });
  });

  it('answers a frozen identity', async () => {
    const { logger } = recordingLogger();

    const identity = await resolveIdentity({ logger, env: envOf() });

    expect(Object.isFrozen(identity)).toBe(true);
    expect(() => {
      (identity as { version: string }).version = 'changed';
    }).toThrow(TypeError);
  });
});
