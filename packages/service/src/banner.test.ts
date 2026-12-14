import type { Logger } from './logger.js';

import { describe, expect, it } from 'vitest';

import { logStarted, STARTED_MESSAGE } from './banner.js';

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

const base = {
  version: '1.2.3',
  transport: 'http',
  url: 'http://localhost:3000',
  features: { auth: true, workers: 2 },
};

describe('logStarted', () => {
  it('leaves fallbackPort out when it is not set', () => {
    const { calls, logger } = recordingLogger();

    logStarted(logger, base);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0]).not.toHaveProperty('fallbackPort');
  });

  it('leaves url out when it is not set', () => {
    const { calls, logger } = recordingLogger();
    const stdio = {
      version: base.version,
      transport: 'stdio',
      features: base.features,
    };

    logStarted(logger, stdio);

    expect(calls[0]?.args[0]).not.toHaveProperty('url');
    expect(calls[0]?.args[0]).toStrictEqual(stdio);
  });

  it('keeps the named fields over extra fields of the same name', () => {
    const { calls, logger } = recordingLogger();

    logStarted(logger, { ...base, extra: { transport: 'other', healthUrl: 'http://localhost:3001' } });

    expect(calls[0]?.args[0]).toStrictEqual({ ...base, healthUrl: 'http://localhost:3001' });
  });

  it('drops a service key from extra, because the logger binds service on every line', () => {
    const { calls, logger } = recordingLogger();

    logStarted(logger, { ...base, extra: { service: 'users', healthUrl: 'http://localhost:3001' } });

    expect(calls[0]?.args[0]).not.toHaveProperty('service');
    expect(calls[0]?.args[0]).toStrictEqual({ ...base, healthUrl: 'http://localhost:3001' });
  });

  it('writes one info record with message started and the banner fields', () => {
    const { calls, logger } = recordingLogger();

    logStarted(logger, base);

    expect(STARTED_MESSAGE).toBe('started');
    expect(calls).toStrictEqual([{ level: 'info', args: [base, 'started'] }]);
  });

  it('adds fallbackPort when the service fell back', () => {
    const { calls, logger } = recordingLogger();

    logStarted(logger, { ...base, fallbackPort: 3000, url: 'http://localhost:3001' });

    expect(calls[0]?.args[0]).toStrictEqual({ ...base, url: 'http://localhost:3001', fallbackPort: 3000 });
  });

  it('takes version from identity and adds revision, deployId and environment, never instanceId', () => {
    const { calls, logger } = recordingLogger();
    const identity = {
      version: '2.0.0',
      revision: '9f1c2ab',
      deployId: 'dpl_1',
      instanceId: 'pod-7',
      environment: 'production',
    };

    logStarted(logger, { ...base, identity });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0]).not.toHaveProperty('instanceId');
    expect(calls[0]?.args[0]).not.toHaveProperty('identity');
    expect(calls[0]?.args[0]).toStrictEqual({
      ...base,
      version: '2.0.0',
      revision: '9f1c2ab',
      deployId: 'dpl_1',
      environment: 'production',
    });
  });

  it('leaves out the identity fields that are not set', () => {
    const { calls, logger } = recordingLogger();

    logStarted(logger, { ...base, identity: { version: '2.0.0', instanceId: 'pod-7' } });

    expect(calls[0]?.args[0]).toStrictEqual({ ...base, version: '2.0.0' });
  });

  it('writes the same record as before when identity is not set', () => {
    const { calls, logger } = recordingLogger();

    logStarted(logger, { ...base, identity: undefined });

    expect(calls).toStrictEqual([{ level: 'info', args: [base, 'started'] }]);
  });
});
