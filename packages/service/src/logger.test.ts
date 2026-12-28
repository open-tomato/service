import type { Logger, LogSink } from './logger.js';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { restoreEnv, stubEnv } from '../tests/stub-env.js';

import {
  createConsoleLogger,
  DOMAIN_FIELD,
  ENTRY_AT_FIELD,
  inDomain,
  isTraceId,
  SCOPE_FIELD,
  scoped,
  STEP_FIELD,
  TRACE_ID_FIELD,
  TRACE_ID_PATTERN,
} from './logger.js';

/** A sink that records every call, one array per console method. */
function recordingSink() {
  const calls: Record<keyof LogSink, unknown[][]> = { debug: [], info: [], warn: [], error: [] };
  const sink: LogSink = {
    debug: (...data) => { calls.debug.push(data); },
    info: (...data) => { calls.info.push(data); },
    warn: (...data) => { calls.warn.push(data); },
    error: (...data) => { calls.error.push(data); },
  };
  return { sink, calls };
}

/** A logger whose `child` returns `child` and records the bindings it was given. */
function childStub(child: Logger) {
  const bindings: Record<string, unknown>[] = [];
  const logger = {
    child: (given: Record<string, unknown>) => {
      bindings.push(given);
      return child;
    },
  } as unknown as Logger;
  return { logger, bindings };
}

describe('createConsoleLogger', () => {
  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  it('writes the message first and the fields second, with the service and level', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('orders', { sink });

    logger.info({ orderId: 'o-1' }, 'order created');

    expect(calls.info).toEqual([['order created', { level: 'info', service: 'orders', orderId: 'o-1' }]]);
  });

  it('writes a message on its own with the service and level as fields', () => {
    const { sink, calls } = recordingSink();
    createConsoleLogger('orders', { sink }).warn('slow upstream');

    expect(calls.warn).toEqual([['slow upstream', { level: 'warn', service: 'orders' }]]);
  });

  it('writes only the fields when no message is given', () => {
    const { sink, calls } = recordingSink();
    createConsoleLogger('orders', { sink }).info({ count: 3 });

    expect(calls.info).toEqual([[{ level: 'info', service: 'orders', count: 3 }]]);
  });

  it('puts an Error passed as the object under err, so its message and stack survive', () => {
    const { sink, calls } = recordingSink();
    const failure = new Error('connection refused');

    createConsoleLogger('orders', { sink }).error(failure, 'payment call failed');

    expect(calls.error).toEqual([['payment call failed', { level: 'error', service: 'orders', err: failure }]]);
  });

  it('drops records below the level, and maps trace and fatal onto debug and error', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('orders', { sink, level: 'trace' });
    const quiet = createConsoleLogger('orders', { sink, level: 'warn' });

    logger.trace('tracing');
    logger.fatal('going down');
    quiet.info('not written');
    quiet.debug('not written');

    expect(calls.debug).toEqual([['tracing', { level: 'trace', service: 'orders' }]]);
    expect(calls.error).toEqual([['going down', { level: 'fatal', service: 'orders' }]]);
    expect(calls.info).toEqual([]);
  });

  it('writes nothing at the silent level', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('orders', { sink, level: 'silent' });

    logger.fatal('not written');
    logger.error('not written');

    expect(calls.error).toEqual([]);
  });

  it('returns a child with merged bindings and leaves the parent as it was', () => {
    const { sink, calls } = recordingSink();
    const parent = createConsoleLogger('orders', { sink, bindings: { region: 'eu' } });
    const child = parent.child({ requestId: 'r-9' });

    child.info('in the child');
    parent.info('in the parent');

    expect(calls.info).toEqual([
      ['in the child', { level: 'info', service: 'orders', region: 'eu', requestId: 'r-9' }],
      ['in the parent', { level: 'info', service: 'orders', region: 'eu' }],
    ]);
  });

  it('reads the level from LOG_LEVEL when the options give none', () => {
    stubEnv('LOG_LEVEL', 'error');
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('orders', { sink });

    logger.warn('not written');
    logger.error('written');

    expect(calls.warn).toEqual([]);
    expect(calls.error).toHaveLength(1);
  });

  it('falls back to info when LOG_LEVEL holds no known level', () => {
    stubEnv('LOG_LEVEL', 'loud');
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('orders', { sink });

    logger.debug('not written');
    logger.info('written');

    expect(calls.debug).toEqual([]);
    expect(calls.info).toHaveLength(1);
  });

  it('writes to the global console when no sink is given', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    createConsoleLogger('orders', { level: 'info' }).info('to the console');

    expect(info).toHaveBeenCalledWith('to the console', { level: 'info', service: 'orders' });
  });
});

describe('createConsoleLogger with a filter', () => {
  it('passes a live err to the sink unchanged, whatever the rules name', () => {
    const { sink, calls } = recordingSink();
    const failure = new Error('token fake-token-abcd refused');
    const logger = createConsoleLogger('orders', {
      sink,
      filter: {
        rules: [
          { path: 'err.message', action: 'redact' },
          { pattern: /fake-token-\w+/, action: 'redact' },
        ],
      },
    });

    logger.error({ err: failure }, 'charge failed');
    logger.error(failure);

    const first = calls.error[0]?.[1] as { err: Error };
    const second = calls.error[1]?.[0] as { err: Error };
    expect(first.err).toBe(failure);
    expect(second.err).toBe(failure);
    expect(failure.message).toBe('token fake-token-abcd refused');
  });

  it('does not wrap when the filter holds no rules and no allow list', () => {
    const { sink, calls } = recordingSink();

    createConsoleLogger('orders', { sink, filter: {} }).info({ password: 'fake-password' }, 'login');

    expect(calls.info).toEqual([['login', { level: 'info', service: 'orders', password: 'fake-password' }]]);
  });

  it('filters the call\'s fields, its message and the bindings', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('orders', {
      sink,
      bindings: { apiKey: 'fake-key-abcd' },
      filter: {
        rules: [
          { path: 'apiKey', action: 'redact' },
          { path: 'headers.authorization', action: 'redact' },
          { pattern: /Bearer \S+/, action: 'redact' },
        ],
      },
    });

    logger.child({ apiKey: 'fake-key-efgh' }).info(
      { headers: { authorization: 'Bearer fake-token-abcd' } },
      'sent Bearer fake-token-abcd',
    );

    logger.info('plain');

    expect(calls.info).toEqual([
      ['sent [redacted]', { level: 'info', service: 'orders', apiKey: '[redacted]', headers: { authorization: '[redacted]' } }],
      ['plain', { level: 'info', service: 'orders', apiKey: '[redacted]' }],
    ]);
  });

  it('refuses a malformed filter with a TypeError', () => {
    const filter = { rules: [{ path: '', action: 'redact' as const }] };

    expect(() => createConsoleLogger('orders', { filter })).toThrow(TypeError);
  });
});

describe('scoped', () => {
  it('returns the plain child when called with two arguments', () => {
    const child = createConsoleLogger('users', { sink: recordingSink().sink });
    const { logger, bindings } = childStub(child);

    expect(scoped(logger, 'create')).toBe(child);
    expect(bindings).toEqual([{ [SCOPE_FIELD]: 'create' }]);
  });

  it('returns the plain child when the filter holds no rules', () => {
    const child = createConsoleLogger('users', { sink: recordingSink().sink });
    const { logger } = childStub(child);

    expect(scoped(logger, 'create', { filter: {} })).toBe(child);
    expect(scoped(logger, 'create', {})).toBe(child);
  });

  it('applies the filter to what the scoped logger writes, and not to its parent', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('users', { sink });
    const log = scoped(logger, 'charge', { filter: { rules: [{ path: 'card.number', action: { mask: 4 } }] } });

    log.info({ card: { number: '4111111111111111' } }, 'charged');
    logger.info({ card: { number: '4111111111111111' } }, 'charged');

    expect(calls.info).toEqual([
      ['charged', { level: 'info', service: 'users', scope: 'charge', card: { number: '…1111' } }],
      ['charged', { level: 'info', service: 'users', card: { number: '4111111111111111' } }],
    ]);
  });

  it('does not add a scope to the logger it was given', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('users', { sink });

    scoped(logger, 'create');
    logger.info('plain');

    expect(calls.info).toEqual([['plain', { level: 'info', service: 'users' }]]);
  });

  it('writes records that carry the scope as given', () => {
    const { sink, calls } = recordingSink();

    scoped(createConsoleLogger('users', { sink }), 'create').info('user created');

    expect(calls.info).toEqual([['user created', { level: 'info', service: 'users', scope: 'create' }]]);
  });

  it('gives domain and scope as two fields after inDomain', () => {
    const { sink, calls } = recordingSink();

    scoped(inDomain(createConsoleLogger('users', { sink }), 'Users'), 'create').info('user created');

    const fields = calls.info[0]?.[1];
    expect(fields).toHaveProperty(DOMAIN_FIELD, 'Users');
    expect(fields).toHaveProperty(SCOPE_FIELD, 'create');
  });

  it('replaces the scope and keeps the domain when a scoped logger is scoped again', () => {
    const { sink, calls } = recordingSink();
    const outer = scoped(inDomain(createConsoleLogger('users', { sink }), 'Users'), 'create');

    scoped(outer, 'notify').info('mail sent');

    expect(calls.info).toEqual([
      ['mail sent', { level: 'info', service: 'users', domain: 'Users', scope: 'notify' }],
    ]);
  });

  it('writes a call\'s step on that record only, and none on the next', () => {
    const { sink, calls } = recordingSink();
    const log = scoped(inDomain(createConsoleLogger('users', { sink }), 'Users'), 'create');

    log.info({ [STEP_FIELD]: 'insert' }, 'user created');
    log.info('done');

    expect(calls.info[0]?.[1]).toHaveProperty(STEP_FIELD, 'insert');
    expect(calls.info[1]?.[1]).toEqual({ level: 'info', service: 'users', domain: 'Users', scope: 'create' });
    expect(calls.info[1]?.[1]).not.toHaveProperty(STEP_FIELD);
  });

  it('gives a child the traceId, domain and scope and no fields of earlier calls', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('users', { sink });
    logger.info({ userId: 'u-1' }, 'earlier');

    const child = scoped(inDomain(logger.child({ [TRACE_ID_FIELD]: 't-1' }), 'Users'), 'create');
    child.info('later');

    expect(calls.info[1]).toEqual([
      'later', { level: 'info', service: 'users', traceId: 't-1', domain: 'Users', scope: 'create' },
    ]);
    expect(calls.info[1]?.[1]).not.toHaveProperty('userId');
  });

  it('names the breadcrumb fields traceId and scope', () => {
    expect(TRACE_ID_FIELD).toBe('traceId');
    expect(SCOPE_FIELD).toBe('scope');
  });
});

describe('inDomain', () => {
  it('returns the plain child when called with two arguments', () => {
    const child = createConsoleLogger('users', { sink: recordingSink().sink });
    const { logger, bindings } = childStub(child);

    expect(inDomain(logger, 'Users')).toBe(child);
    expect(bindings).toEqual([{ [DOMAIN_FIELD]: 'Users' }]);
  });

  it('returns the plain child when the filter holds no rules', () => {
    const child = createConsoleLogger('users', { sink: recordingSink().sink });
    const { logger } = childStub(child);

    expect(inDomain(logger, 'Users', { filter: {} })).toBe(child);
  });

  it('stacks its filter on the parent scope\'s, so an allow list cannot undo a rule', () => {
    const { sink, calls } = recordingSink();
    const parent = scoped(createConsoleLogger('users', { sink }), 'charge', {
      filter: { rules: [{ path: 'headers.authorization', action: 'redact' }] },
    });

    inDomain(parent, 'Billing', { filter: { allow: ['headers'] } })
      .info({ headers: { authorization: 'Bearer fake-token-abcd' }, extra: 1 }, 'charged');

    expect(calls.info).toEqual([[
      'charged',
      { level: 'info', service: 'users', scope: 'charge', domain: 'Billing', headers: { authorization: '[redacted]' } },
    ]]);
  });

  it('does not add a domain to the logger it was given', () => {
    const { sink, calls } = recordingSink();
    const logger = createConsoleLogger('users', { sink });

    inDomain(logger, 'Users');
    logger.info('plain');

    expect(calls.info).toEqual([['plain', { level: 'info', service: 'users' }]]);
  });

  it('writes records that carry the domain', () => {
    const { sink, calls } = recordingSink();

    inDomain(createConsoleLogger('users', { sink }), 'Users').info({ step: 'insert' }, 'user created');

    expect(calls.info).toEqual([
      ['user created', { level: 'info', service: 'users', domain: 'Users', step: 'insert' }],
    ]);
  });

  it('replaces only the domain when called on a domain logger', () => {
    const { sink, calls } = recordingSink();
    const traced = createConsoleLogger('users', { sink }).child({ [TRACE_ID_FIELD]: 't-1' });
    const outer = scoped(inDomain(traced, 'Users'), 'create');

    inDomain(outer, 'Mailer').info('mail sent');

    expect(calls.info).toEqual([
      ['mail sent', { level: 'info', service: 'users', traceId: 't-1', domain: 'Mailer', scope: 'create' }],
    ]);
  });

  it('names the domain and step fields domain and step', () => {
    expect(DOMAIN_FIELD).toBe('domain');
    expect(STEP_FIELD).toBe('step');
  });

  it('names the entry time field entryAt', () => {
    expect(ENTRY_AT_FIELD).toBe('entryAt');
  });
});

/** A logger whose `child` returns `inner`, a logger with a settable `level`, as pino's is. */
function levelledStub(level: string) {
  const inner = { level } as unknown as Logger & { level: string };
  return { logger: childStub(inner).logger, inner };
}

describe.each([
  ['scoped', scoped, 'charge'],
  ['inDomain', inDomain, 'Users'],
] as const)('the level of a logger from %s with a filter', (_name, bind, name) => {
  const filter = { rules: [{ path: 'headers.authorization', action: 'redact' }] } as const;

  /** The filtered logger over `logger`, typed with the `level` the core's `Logger` leaves out. */
  function filteredOver(logger: Logger) {
    return bind(logger, name, { filter }) as Logger & { level?: string };
  }

  it('reads the inner logger\'s level', () => {
    const { logger, inner } = levelledStub('warn');
    const log = filteredOver(logger);

    expect(log).not.toBe(inner);
    expect(log.level).toBe('warn');
  });

  it('follows a later change of the inner logger\'s level', () => {
    const { logger, inner } = levelledStub('warn');
    const log = filteredOver(logger);

    inner.level = 'debug';

    expect(log.level).toBe('debug');
  });

  it('writes a set level through to the inner logger', () => {
    const { logger, inner } = levelledStub('warn');
    const log = filteredOver(logger);

    log.level = 'error';

    expect(inner.level).toBe('error');
    expect(log.level).toBe('error');
  });
});

describe('isTraceId', () => {
  it('holds the documented pattern', () => {
    expect(TRACE_ID_PATTERN.source).toBe('^[A-Za-z0-9._:-]{1,64}$');
  });

  it('refuses an empty string, 65 characters, a space, an ESC character and a non-string', () => {
    expect(isTraceId('')).toBe(false);
    expect(isTraceId('a'.repeat(65))).toBe(false);
    expect(isTraceId('a b')).toBe(false);
    expect(isTraceId('a\u001Bb')).toBe(false);
    expect(isTraceId(42)).toBe(false);
    expect(isTraceId(undefined)).toBe(false);
  });

  it('accepts a UUID, a 55-character traceparent and a 64-character id', () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    expect(traceparent).toHaveLength(55);
    expect(isTraceId('3f2b8c1e-9d4a-4b7e-8f6a-1c2d3e4f5a6b')).toBe(true);
    expect(isTraceId(traceparent)).toBe(true);
    expect(isTraceId('a'.repeat(64))).toBe(true);
  });
});
