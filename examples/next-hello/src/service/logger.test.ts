import type { LogStream } from './logger.js';

import { describe, expect, it } from 'vitest';

import { SERVICE_ID } from '../config.js';

import { createServiceLogger, formatFor, requestLogger, workflowLogger } from './logger.js';

interface CapturedStream extends LogStream {
  readonly lines: string[];
}

function captureStream(isTTY?: boolean): CapturedStream {
  const lines: string[] = [];
  return {
    lines,
    ...(isTTY === undefined
      ? {}
      : { isTTY }),
    write(line: string) {
      lines.push(line);
    },
  };
}

function records(stream: CapturedStream): Record<string, unknown>[] {
  return stream.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('formatFor', () => {
  it('writes JSON on a pipe and a drawn line at a terminal', () => {
    expect(formatFor(captureStream())).toBe('json');
    expect(formatFor(captureStream(false))).toBe('json');
    expect(formatFor(captureStream(true))).toBe('terminal');
  });
});

describe('createServiceLogger', () => {
  it('writes one JSON record per call on a pipe, named after the service', () => {
    const stream = captureStream();
    createServiceLogger({ stream, level: 'info' }).info({ step: 'boot' }, 'hello');

    const [record] = records(stream);
    expect(stream.lines).toHaveLength(1);
    expect(record).toMatchObject({ service: SERVICE_ID, step: 'boot', msg: 'hello' });
  });

  it('draws a non-JSON line at a terminal, the control for the pipe case', () => {
    const stream = captureStream(true);
    createServiceLogger({ stream, level: 'info' }).info('hello');

    expect(stream.lines).toHaveLength(1);
    expect(() => JSON.parse(stream.lines[0] ?? '')).toThrow();
  });

  it('drops records below the level', () => {
    const stream = captureStream();
    createServiceLogger({ stream, level: 'warn' }).info('quiet');

    expect(stream.lines).toHaveLength(0);
  });
});

describe('breadcrumbs', () => {
  it('carries domain, scope and step on a workflow logger', () => {
    const stream = captureStream();
    const log = workflowLogger(createServiceLogger({ stream, level: 'info' }), 'Greetings', 'list');
    log.info({ step: 'select' }, 'read');

    expect(records(stream)[0]).toMatchObject({ domain: 'Greetings', scope: 'list', step: 'select' });
  });

  it('carries traceId on a request logger and keeps the workflow fields', () => {
    const stream = captureStream();
    const base = workflowLogger(createServiceLogger({ stream, level: 'info' }), 'Greetings', 'list');
    requestLogger(base, 'fake-trace-abcd').info('served');

    expect(records(stream)[0]).toMatchObject({
      traceId: 'fake-trace-abcd',
      domain: 'Greetings',
      scope: 'list',
    });
  });
});
