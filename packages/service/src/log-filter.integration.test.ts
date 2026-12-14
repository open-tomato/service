import type { LogSink } from './logger.js';

import { describe, expect, it } from 'vitest';

import { createConsoleLogger, inDomain, scoped, TRACE_ID_FIELD } from './logger.js';

/** A sink that records every `info` call. */
function recordingSink() {
  const info: unknown[][] = [];
  const noop = () => undefined;
  const sink: LogSink = { debug: noop, info: (...data) => { info.push(data); }, warn: noop, error: noop };
  return { sink, info };
}

const redactAuthorization = { rules: [{ path: 'headers.authorization', action: 'redact' as const }] };

describe('log filter through createConsoleLogger', () => {
  it('writes the traceId untouched when an allow list omits it', () => {
    const { sink, info } = recordingSink();
    const root = createConsoleLogger('svc', { sink }).child({ [TRACE_ID_FIELD]: 't-1' });

    scoped(root, 'charge', { filter: { allow: ['headers'] } }).info({ headers: { a: 1 }, extra: 2 }, 'go');

    expect(info).toEqual([['go', { level: 'info', service: 'svc', traceId: 't-1', scope: 'charge', headers: { a: 1 } }]]);
  });

  it('hides a Bearer token in the message with a pattern', () => {
    const { sink, info } = recordingSink();
    const log = scoped(createConsoleLogger('svc', { sink }), 'charge', {
      filter: { rules: [{ pattern: /Bearer \S+/, action: 'redact' }] },
    });

    log.info('sent Bearer abc to upstream');

    expect(info[0]?.[0]).toBe('sent [redacted] to upstream');
  });

  it('writes an ellipsis and the last four digits for a mask rule', () => {
    const { sink, info } = recordingSink();
    const log = scoped(createConsoleLogger('svc', { sink }), 'charge', {
      filter: { rules: [{ path: 'card.number', action: { mask: 4 } }] },
    });

    log.info({ card: { number: '4111111111111111' } }, 'charged');

    expect(info[0]?.[1]).toMatchObject({ card: { number: '…1111' } });
  });

  it('writes [redacted] for the path rule, and keeps it in a child with an allow list', () => {
    const { sink, info } = recordingSink();
    const log = scoped(createConsoleLogger('svc', { sink }), 'charge', { filter: redactAuthorization });
    const child = inDomain(log, 'Billing', { filter: { allow: ['headers'] } });

    log.info({ headers: { authorization: 'Bearer abc' } });
    child.info({ headers: { authorization: 'Bearer abc' } });

    expect(info[0]?.[0]).toMatchObject({ headers: { authorization: '[redacted]' } });
    expect(info[1]?.[0]).toMatchObject({ headers: { authorization: '[redacted]' }, domain: 'Billing' });
  });
});
