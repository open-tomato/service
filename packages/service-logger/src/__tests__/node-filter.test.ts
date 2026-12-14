import type { LogFilter } from '@open-tomato/service';

import { scoped, UnauthorizedError } from '@open-tomato/service';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../node.js';

type Record_ = Record<string, unknown>;

/** A logger on one in-memory JSON channel, and the records written to it. */
function memoryLogger(filter?: LogFilter): {
  log: ReturnType<typeof createLogger>
  records: () => Record_[]
} {
  const lines: string[] = [];
  const log = createLogger('filter-test', {
    level: 'info',
    filter,
    channels: [{ stream: { write: (line: string) => lines.push(line) }, format: 'json' }],
  });
  return { log, records: () => lines.map(line => JSON.parse(line) as Record_) };
}

const BEARER: LogFilter = { rules: [{ pattern: /Bearer \S+/, action: 'redact' }] };

/** Whether `log` is a pino logger itself rather than a wrapper around one. */
function isPino(log: object): boolean {
  return pino.symbols.streamSym in log;
}

describe('createLogger — no filter', () => {
  it('returns pino\'s own logger without a filter', () => {
    expect(isPino(memoryLogger(BEARER).log)).toBe(false);
    expect(isPino(memoryLogger().log)).toBe(true);
  });

  it('returns pino\'s own logger for a filter holding nothing', () => {
    expect(isPino(memoryLogger({ rules: [] }).log)).toBe(true);
    expect(isPino(memoryLogger({}).log)).toBe(true);
  });

  it('leaves err unfiltered without a filter', () => {
    const { log, records } = memoryLogger();
    log.error({ err: new Error('auth failed: Bearer abc') }, 'failed');
    expect((records()[0]!['err'] as Record_)['message']).toBe('auth failed: Bearer abc');
  });

  it('throws a TypeError for a malformed filter', () => {
    expect(() => memoryLogger({ rules: [{ path: '', action: 'redact' }] })).toThrow(TypeError);
  });
});

describe('createLogger — root filter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('redacts a pattern in err.message, err.stack and err.text', () => {
    const { log, records } = memoryLogger(BEARER);
    log.error({ err: new Error('auth failed: Bearer abc') }, 'failed');
    const err = records()[0]!['err'] as Record_;
    for (const key of ['message', 'stack', 'text']) {
      const value = err[key];
      expect(typeof value).toBe('string');
      expect(value).toContain('[redacted]');
      expect(value).not.toContain('abc');
    }
  });

  it('applies a path rule on err.details.token', () => {
    const { log, records } = memoryLogger({ rules: [{ path: 'err.details.token', action: 'redact' }] });
    log.error({ err: new UnauthorizedError('denied', { token: 'fake-token-abcd', user: 'u-1' }) }, 'failed');
    const details = (records()[0]!['err'] as Record_)['details'];
    expect(details).toEqual({ token: '[redacted]', user: 'u-1' });
  });

  it('applies the root rules on err but not its allow list', () => {
    const { log, records } = memoryLogger({ allow: ['orderId'], rules: BEARER.rules });
    log.error({ err: new Error('Bearer abc'), extra: 1, orderId: 'o-1' }, 'failed');
    const record = records()[0]!;
    expect(record['extra']).toBeUndefined();
    expect(record['orderId']).toBe('o-1');
    expect((record['err'] as Record_)['type']).toBe('Error');
    expect((record['err'] as Record_)['message']).toBe('[redacted]');
  });

  it('applies a field rule on a call and leaves the caller\'s object unchanged', () => {
    const { log, records } = memoryLogger({ rules: [{ path: 'card', action: { mask: 4 } }] });
    const fields = { card: '4111111111111111', orderId: 'o-1' };
    log.info(fields, 'charged');
    const record = records()[0]!;
    expect(record['card']).toBe('…1111');
    expect(record['orderId']).toBe('o-1');
    expect(fields.card).toBe('4111111111111111');
  });

  it('applies the root rules to a child\'s bindings and calls', () => {
    const { log, records } = memoryLogger(BEARER);
    log.child({ auth: 'Bearer abc' }).info({ note: 'Bearer abc' }, 'sent Bearer abc');
    const record = records()[0]!;
    expect(record['auth']).toBe('[redacted]');
    expect(record['note']).toBe('[redacted]');
    expect(record['msg']).toBe('sent [redacted]');
  });

  it('keeps a scope\'s own rules off err', () => {
    const { log, records } = memoryLogger(BEARER);
    scoped(log, 'charge', { filter: { rules: [{ pattern: /secret/, action: 'redact' }] } })
      .error({ err: new Error('secret Bearer abc'), note: 'secret' }, 'failed');
    const record = records()[0]!;
    expect(record['note']).toBe('[redacted]');
    expect((record['err'] as Record_)['message']).toBe('secret [redacted]');
  });

  it('keeps level readable and settable on the wrapped logger and its child', () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const log = createLogger('filter-test', { level: 'warn', format: 'json', filter: BEARER });
    const records = () => lines;
    expect(log.level).toBe('warn');
    log.info('dropped');
    expect(records()).toHaveLength(0);
    log.level = 'info';
    expect(log.level).toBe('info');
    log.info('kept');
    expect(records()).toHaveLength(1);
    const child = log.child({ step: 'a' });
    expect(child.level).toBe('info');
    child.level = 'error';
    expect(child.level).toBe('error');
    expect(log.level).toBe('info');
  });
});
