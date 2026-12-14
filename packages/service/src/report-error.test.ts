import type { ErrorFormatter, ErrorResponse } from './error-response.js';
import type { Logger } from './logger.js';
import type { ErrorContext } from './report-error.js';

import { describe, expect, it, vi } from 'vitest';

import { toErrorResponse } from './error-response.js';
import { NotFoundError } from './errors.js';
import { isEscalated } from './escalation.js';
import { reportError } from './report-error.js';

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

/** A logger whose every method throws. */
function throwingLogger(): Logger {
  const fail = (): never => {
    throw new Error('logger down');
  };
  return { trace: fail, debug: fail, info: fail, warn: fail, error: fail, fatal: fail, child: fail };
}

/** Lets pending promise callbacks run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

const context = { transport: 'http', entry: { method: 'GET', path: '/notes/7' }, traceId: 'trace-abcd' } as const;

const hookFailures = (calls: readonly Call[]): Call[] => calls.filter((call) => call.args[1] === 'onError failed');

describe('reportError when reporting fails', () => {
  it('answers with toErrorResponse when format throws', () => {
    const { logger } = recordingLogger();
    const error = new NotFoundError('no such note');
    const format: ErrorFormatter = () => {
      throw new Error('formatter broke');
    };

    const outcome = reportError(error, { logger, errors: { format }, context });

    expect(outcome).toStrictEqual({ kind: 'absorbed', response: toErrorResponse(error) });
  });

  it('answers when onError throws, and writes one onError failed line', () => {
    const { calls, logger } = recordingLogger();
    const hookError = new Error('hook broke');
    const onError = (): void => {
      throw hookError;
    };

    const outcome = reportError(new NotFoundError(), { logger, errors: { onError }, context });

    expect(outcome).toStrictEqual({ kind: 'absorbed', response: toErrorResponse(new NotFoundError()) });
    const failures = hookFailures(calls);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.level).toBe('warn');
    expect(failures[0]?.args[0]).toStrictEqual({ err: hookError });
  });

  it('answers when onError rejects, and writes one onError failed line', async () => {
    const { calls, logger } = recordingLogger();
    const hookError = new Error('hook rejected');
    const onError = (): Promise<void> => Promise.reject(hookError);

    const outcome = reportError(new NotFoundError(), { logger, errors: { onError }, context });
    await settle();

    expect(outcome).toStrictEqual({ kind: 'absorbed', response: toErrorResponse(new NotFoundError()) });
    const failures = hookFailures(calls);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.level).toBe('warn');
    expect(failures[0]?.args[0]).toStrictEqual({ err: hookError });
  });

  it('answers when every logger method throws', async () => {
    const logger = throwingLogger();
    const error = new TypeError('broken');
    const syncHook = (): void => {
      throw new Error('hook broke');
    };
    const asyncHook = (): Promise<void> => Promise.reject(new Error('hook rejected'));

    const absorbed = reportError(error, { logger, errors: { onError: syncHook }, context });
    const escalated = reportError(error, { logger, errors: { onError: asyncHook, throwOnError: true }, context });
    await settle();

    expect(absorbed).toStrictEqual({ kind: 'absorbed', response: toErrorResponse(error) });
    expect(escalated).toStrictEqual({ kind: 'escalated', error, response: toErrorResponse(error) });
  });

  it('answers a TypeError carrying a secret without the secret in the body', () => {
    const { logger } = recordingLogger();
    const secret = 'fake-token-abcd';

    const outcome = reportError(new TypeError(`cannot read ${secret}`), { logger, context });

    expect(outcome.response.status).toBe(500);
    expect(JSON.stringify(outcome.response)).not.toContain(secret);
  });
});

describe('reportError formatting', () => {
  const fromFormat: ErrorResponse = { status: 418, body: { code: 'FROM_FORMAT', message: 'format' } };
  const fromFallback: ErrorResponse = { status: 409, body: { code: 'FROM_FALLBACK', message: 'fallback' } };

  it('uses errors.format before formatFallback', () => {
    const { logger } = recordingLogger();

    const outcome = reportError(new Error('x'), {
      logger,
      errors: { format: () => fromFormat },
      formatFallback: () => fromFallback,
      context,
    });

    expect(outcome.response).toBe(fromFormat);
  });

  it('uses formatFallback when errors.format is absent', () => {
    const { logger } = recordingLogger();

    const outcome = reportError(new Error('x'), { logger, errors: {}, formatFallback: () => fromFallback, context });

    expect(outcome.response).toBe(fromFallback);
  });

  it('uses toErrorResponse when neither formatter is given', () => {
    const { logger } = recordingLogger();
    const error = new NotFoundError('no such note');

    const outcome = reportError(error, { logger, context });

    expect(outcome.response).toStrictEqual(toErrorResponse(error));
  });
});

describe('reportError and onError', () => {
  it.each([false, true])('calls onError once with status, code and the context (throwOnError %s)', (throwOnError) => {
    const { logger } = recordingLogger();
    const onError = vi.fn<(error: unknown, ctx: ErrorContext) => void>();
    const error = new NotFoundError('no such note');

    reportError(error, { logger, errors: { onError, throwOnError }, context });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, { ...context, status: 404, code: 'NOT_FOUND' });
  });

  it('returns while the promise onError returned is still pending', async () => {
    const { calls, logger } = recordingLogger();
    let release = (): void => {};
    let settled = false;
    const onError = async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      settled = true;
    };

    const outcome = reportError(new NotFoundError(), { logger, errors: { onError }, context });

    expect(outcome.kind).toBe('absorbed');
    expect(settled).toBe(false);
    release();
    await settle();
    expect(settled).toBe(true);
    expect(hookFailures(calls)).toHaveLength(0);
  });
});

describe('reportError logging', () => {
  it('writes one error line for an absorbed 5xx', () => {
    const { calls, logger } = recordingLogger();
    const error = new TypeError('broken');

    const outcome = reportError(error, { logger, context });

    expect(calls).toStrictEqual([{
      level: 'error',
      args: [{ err: error, status: 500, code: 'INTERNAL_ERROR' }, outcome.response.body.message],
    }]);
  });

  it('writes one warn line for an absorbed 4xx', () => {
    const { calls, logger } = recordingLogger();
    const error = new NotFoundError('no such note');

    reportError(error, { logger, context });

    expect(calls).toStrictEqual([{
      level: 'warn',
      args: [{ err: error, status: 404, code: 'NOT_FOUND' }, 'no such note'],
    }]);
  });

  it('writes one escalating as configured warn line, and no other, for an escalated error', () => {
    const { calls, logger } = recordingLogger();
    const error = new TypeError('broken');

    reportError(error, { logger, errors: { throwOnError: true }, context });

    expect(calls).toStrictEqual([{
      level: 'warn',
      args: [{ err: error, status: 500, code: 'INTERNAL_ERROR' }, 'escalating as configured'],
    }]);
  });
});

describe('reportError escalation', () => {
  it('absorbs by default and leaves the error unmarked', () => {
    const { logger } = recordingLogger();
    const error = new TypeError('broken');

    const outcome = reportError(error, { logger, context });

    expect(outcome).toStrictEqual({ kind: 'absorbed', response: toErrorResponse(error) });
    expect(isEscalated(error)).toBe(false);
  });

  it('returns an escalated TypeError as the same object, marked', () => {
    const { logger } = recordingLogger();
    const error = new TypeError('broken');

    const outcome = reportError(error, { logger, errors: { throwOnError: true }, context });

    expect(outcome.kind).toBe('escalated');
    expect(outcome.kind === 'escalated' && outcome.error).toBe(error);
    expect(isEscalated(error)).toBe(true);
  });

  it('escalates a thrown string unmarked', () => {
    const { logger } = recordingLogger();

    const outcome = reportError('boom', { logger, errors: { throwOnError: true }, context });

    expect(outcome).toStrictEqual({ kind: 'escalated', error: 'boom', response: toErrorResponse('boom') });
    expect(isEscalated('boom')).toBe(false);
  });
});
