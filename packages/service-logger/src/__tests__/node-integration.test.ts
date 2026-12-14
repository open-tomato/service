import { NotFoundError, scoped } from '@open-tomato/service';
import { describe, expect, it } from 'vitest';

import { createLogger, json, terminal } from '../node.js';

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** A logger on a terminal channel and a json channel, each on its own memory stream. */
function twoChannels(): {
  log: ReturnType<typeof createLogger>
  terminalLines: string[]
  jsonLines: string[]
} {
  const terminalLines: string[] = [];
  const jsonLines: string[] = [];
  const log = createLogger('integration-test', {
    channels: [
      { stream: { write: (line: string) => terminalLines.push(line) }, format: terminal },
      { stream: { write: (line: string) => jsonLines.push(line) }, format: json },
    ],
  });
  return { log, terminalLines, jsonLines };
}

describe('createLogger — terminal and json channels together', () => {
  it('writes one record to each channel, drawn each in its own way', () => {
    const { log, terminalLines, jsonLines } = twoChannels();
    log.info({ orderId: 'fake-order-1' }, 'placed');

    expect(terminalLines).toHaveLength(1);
    expect(jsonLines).toHaveLength(1);
    expect(() => JSON.parse(terminalLines[0]!)).toThrow();
    expect(terminalLines[0]).toContain('placed');
    expect(terminalLines[0]).toContain('orderId');
    const record = JSON.parse(jsonLines[0]!) as Record<string, unknown>;
    expect(record['msg']).toBe('placed');
    expect(record['orderId']).toBe('fake-order-1');
  });

  it('prints a NotFoundError\'s text without details on terminal and carries it in json', () => {
    const { log, terminalLines, jsonLines } = twoChannels();
    log.error({ err: new NotFoundError('order not found', { orderId: 'fake-order-1' }) }, 'failed');

    const lines = terminalLines.join('').replace(ANSI, '')
      .split('\n');
    expect(lines).toContain('  NotFoundError: order not found (NOT_FOUND)');
    expect(terminalLines.join('')).not.toContain('fake-order-1');
    const err = (JSON.parse(jsonLines[0]!) as { err: Record<string, unknown> }).err;
    expect(err['text']).toBe('NotFoundError: order not found (NOT_FOUND)');
  });

  it('hides a field on both channels by a child scope\'s own rules', () => {
    const { log, terminalLines, jsonLines } = twoChannels();
    const child = scoped(log, 'charge', { filter: { rules: [{ path: 'card', action: 'remove' }] } });
    child.info({ card: '4111-fake', amount: 5 }, 'charged');

    expect(terminalLines.join('')).toContain('charged');
    expect(terminalLines.join('')).not.toContain('4111-fake');
    expect(jsonLines[0]).not.toContain('4111-fake');
    expect((JSON.parse(jsonLines[0]!) as Record<string, unknown>)['amount']).toBe(5);
  });
});
