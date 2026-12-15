import type { Decorator } from '../decorators.js';
import type { LogChannel } from '../types.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../node.js';

const ENV_NAMES = ['NO_COLOR', 'LOG_FORMAT', 'LOG_LEVEL'] as const;
const originalEnv = new Map(ENV_NAMES.map(name => [name, process.env[name]]));

function setEnv(name: typeof ENV_NAMES[number], value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

function asText(chunk: string | Uint8Array): string {
  return typeof chunk === 'string'
    ? chunk
    : Buffer.from(chunk).toString();
}

/** An in-memory channel stream and the lines written to it. */
function memoryStream(): { stream: { write(line: string): unknown }, lines: string[] } {
  const lines: string[] = [];
  return { stream: { write: (line: string) => lines.push(line) }, lines };
}

function messages(lines: readonly string[]): unknown[] {
  return lines.map(line => (JSON.parse(line) as Record<string, unknown>)['msg']);
}

describe('createLogger — channels', () => {
  let stdoutChunks: string[];
  let stderrChunks: string[];

  beforeEach(() => {
    stdoutChunks = [];
    stderrChunks = [];
    setEnv('NO_COLOR', '1');
    setEnv('LOG_LEVEL', undefined);
    setEnv('LOG_FORMAT', 'json');
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(asText(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(asText(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of ENV_NAMES) setEnv(name, originalEnv.get(name));
  });

  const oneChannel: readonly LogChannel[] = [{ stream: 'stdout', format: 'json' }];

  it('refuses channels with destination by a TypeError', () => {
    expect(() => createLogger('svc', { channels: oneChannel, destination: 'stderr' }))
      .toThrow(TypeError);
    expect(() => createLogger('svc', { channels: oneChannel, destination: 'stdout' }))
      .toThrow(/pass `channels` or `destination` and `format`, not both/);
  });

  it('refuses channels with format by a TypeError', () => {
    expect(() => createLogger('svc', { channels: oneChannel, format: 'json' }))
      .toThrow(TypeError);
    expect(() => createLogger('svc', { channels: oneChannel, format: 'terminal' }))
      .toThrow(/pass `channels` or `destination` and `format`, not both/);
  });

  it('writes one stdout channel as today with neither channels nor destination', () => {
    createLogger('svc').info('hello');

    expect(stderrChunks).toEqual([]);
    expect(stdoutChunks).toHaveLength(1);
    const record = JSON.parse(stdoutChunks[0]!) as Record<string, unknown>;
    expect(record['msg']).toBe('hello');
    expect(record['service']).toBe('svc');
  });

  it('draws each record through a Decorator function given as the format', () => {
    const memory = memoryStream();
    const seen: string[] = [];
    const decorate: Decorator = (line) => {
      seen.push(line);
      const record = JSON.parse(line) as Record<string, unknown>;
      return `decorated ${String(record['msg'])}\n`;
    };
    createLogger('svc', { channels: [{ stream: memory.stream, format: decorate }] }).info('hello');

    expect(memory.lines).toEqual(['decorated hello\n']);
    expect(seen).toHaveLength(1);
    expect((JSON.parse(seen[0]!) as Record<string, unknown>)['service']).toBe('svc');
    expect(stdoutChunks).toEqual([]);
  });

  it('keeps an info record off a warn channel while a level-less channel gets it', () => {
    const warnOnly = memoryStream();
    const everything = memoryStream();
    const logger = createLogger('svc', {
      channels: [
        { stream: warnOnly.stream, format: 'json', level: 'warn' },
        { stream: everything.stream, format: 'json' },
      ],
    });
    logger.info('routine');
    logger.warn('alarming');

    expect(messages(warnOnly.lines)).toEqual(['alarming']);
    expect(messages(everything.lines)).toEqual(['routine', 'alarming']);
  });

  it('writes debug to a level-less channel of a debug logger', () => {
    const memory = memoryStream();
    const logger = createLogger('svc', {
      level: 'debug',
      channels: [{ stream: memory.stream, format: 'json' }],
    });
    logger.trace('too fine');
    logger.debug('detail');

    expect(messages(memory.lines)).toEqual(['detail']);
    expect(logger.level).toBe('debug');
  });

  it('runs the logger at the least level of its channels', () => {
    const memory = memoryStream();
    const logger = createLogger('svc', {
      level: 'warn',
      channels: [{ stream: memory.stream, format: 'json', level: 'debug' }],
    });
    logger.debug('detail');

    expect(logger.level).toBe('debug');
    expect(messages(memory.lines)).toEqual(['detail']);
  });

  it('looks a process stream up on every write', () => {
    const logger = createLogger('svc', { channels: [{ stream: 'stderr', format: 'json' }] });
    const spied = process.stderr.write;
    const swapped: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      swapped.push(asText(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      logger.info('after the swap');
    } finally {
      process.stderr.write = spied;
    }

    expect(stderrChunks).toEqual([]);
    expect(stdoutChunks).toEqual([]);
    expect(messages(swapped)).toEqual(['after the swap']);
  });

  it('draws a terminal channel and a json channel each in its own way', () => {
    const drawn = memoryStream();
    const raw = memoryStream();
    createLogger('svc', {
      channels: [
        { stream: drawn.stream, format: 'terminal' },
        { stream: raw.stream, format: 'json' },
      ],
    }).info('hello');

    expect(messages(raw.lines)).toEqual(['hello']);
    expect(drawn.lines).toHaveLength(1);
    expect(() => JSON.parse(drawn.lines[0]!)).toThrow();
    expect(drawn.lines[0]).toContain('hello');
  });
});
