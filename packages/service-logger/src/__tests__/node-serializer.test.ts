import { NotFoundError } from '@open-tomato/service';
import { describe, expect, it } from 'vitest';

import { createLogger } from '../node.js';

type Link = Record<string, unknown>;

/** A logger on one in-memory JSON channel, and the records written to it. */
function memoryLogger(): { log: ReturnType<typeof createLogger>, records: () => Link[] } {
  const lines: string[] = [];
  const log = createLogger('serializer-test', {
    channels: [{ stream: { write: (line: string) => lines.push(line) }, format: 'json' }],
  });
  return { log, records: () => lines.map(line => JSON.parse(line) as Link) };
}

/** The `err` of the only record a logger wrote after logging `err`. */
function loggedErr(err: unknown): Link {
  const { log, records } = memoryLogger();
  log.error({ err }, 'failed');
  const written = records();
  expect(written).toHaveLength(1);
  return written[0]!['err'] as Link;
}

describe('createLogger — err text', () => {
  it('falls back to <name>: <message> when toString() throws', () => {
    const error = new Error('disk full');
    error.toString = () => {
      throw new Error('no text');
    };
    expect(loggedErr(error)['text']).toBe('Error: disk full');
  });

  it('falls back to <name>: <message> when toString() returns a non-string', () => {
    const error = new TypeError('bad input');
    (error as unknown as { toString: () => unknown }).toString = () => 42;
    expect(loggedErr(error)['text']).toBe('TypeError: bad input');
  });

  it('cuts a 5000-character toString() to 1000 characters', () => {
    const error = new Error('long');
    error.toString = () => 'x'.repeat(5000);
    expect(loggedErr(error)['text']).toBe('x'.repeat(1000));
  });

  it('gives a thrown string its text from String', () => {
    const err = loggedErr('boom');
    expect(err['text']).toBe('boom');
    expect(err['message']).toBe('boom');
  });

  it('does not write text onto a logged object pino does not serialize', () => {
    const value = { code: 7 };
    const err = loggedErr(value);
    expect(err['code']).toBe(7);
    expect(typeof err['text']).toBe('string');
    expect(value).toEqual({ code: 7 });
  });

  it('sets text on both links of a two-link cause chain', () => {
    const root = new RangeError('too far');
    const error = new Error('lookup failed', { cause: root });
    const err = loggedErr(error);
    const cause = err['cause'] as Link;
    expect(err['text']).toBe('Error: lookup failed');
    expect(cause['type']).toBe('RangeError');
    expect(cause['text']).toBe('RangeError: too far');
  });

  it('keeps a NotFoundError\'s details out of its text', () => {
    const err = loggedErr(new NotFoundError('order not found', { orderId: 'fake-order-1' }));
    expect(err['text']).toBe('NotFoundError: order not found (NOT_FOUND)');
    expect(err['details']).toEqual({ orderId: 'fake-order-1' });
  });
});
