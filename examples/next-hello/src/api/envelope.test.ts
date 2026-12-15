import type { ErrorContext, ServiceIdentity } from '@open-tomato/service';

import { InternalError, isEscalated, NotFoundError } from '@open-tomato/service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createServiceLogger } from '../service/logger.js';

import { answerError, GENERIC_ERROR_NAME, ok } from './envelope.js';

/** The identity the faked holder answers. */
const IDENTITY: ServiceIdentity = { version: '1.2.3', instanceId: 'instance-a' };

/** Every log line the faked holder's logger wrote, parsed. */
const seen = vi.hoisted(() => ({ lines: [] as Record<string, unknown>[] }));

vi.mock('../service/runtime.js', () => ({
  getRuntime: () => ({
    logger: createServiceLogger({
      stream: { write: (line: string) => seen.lines.push(JSON.parse(line) as Record<string, unknown>) },
    }),
  }),
  getIdentity: async () => IDENTITY,
}));

/** A request to `GET /api/greetings`, with the trace id `trace-abcd`. */
function request(): Request {
  return new Request('https://app.example.com/api/greetings?lang=en', {
    headers: { 'x-request-id': 'trace-abcd' },
  });
}

beforeEach(() => {
  seen.lines.length = 0;
});

describe('ok', () => {
  it('answers 200 with the success envelope', async () => {
    const response = ok({ greeting: 'hello' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: { greeting: 'hello' } });
  });
});

describe('answerError', () => {
  it('answers an absorbed 4xx with its status, its core class name and its message', async () => {
    const response = await answerError(new NotFoundError('no greeting for lang'), request());

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      success: false,
      error: { name: 'NotFoundError', message: 'no greeting for lang' },
    });
    expect(seen.lines).toHaveLength(1);
    expect(seen.lines[0]).toMatchObject({ level: 40, traceId: 'trace-abcd', status: 404, code: 'NOT_FOUND' });
  });

  it('answers a 5xx from a non-core error with the generic name and the generic message', async () => {
    const response = await answerError(new Error('connect refused at db.example.com'), request());
    const body = await response.json() as { error: { name: string; message: string } };

    expect(response.status).toBe(500);
    expect(body.error.name).toBe(GENERIC_ERROR_NAME);
    expect(body.error.message).toBe('An unexpected error occurred');
    expect(JSON.stringify(body)).not.toContain('db.example.com');
    expect(seen.lines).toHaveLength(1);
    expect(seen.lines[0]).toMatchObject({ level: 50, status: 500, code: 'INTERNAL_ERROR' });
  });

  it('names a core 5xx class but keeps the formatted message', async () => {
    const response = await answerError(new InternalError('pool exhausted'), request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      success: false,
      error: { name: 'InternalError', message: 'pool exhausted' },
    });
  });

  it('calls onError once with the identity, the entry and the trace id', async () => {
    const onError = vi.fn<(error: unknown, ctx: ErrorContext) => void>();
    const error = new NotFoundError();

    await answerError(error, request(), { errors: { onError } });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, {
      transport: 'http',
      entry: { method: 'GET', path: '/api/greetings' },
      traceId: 'trace-abcd',
      identity: IDENTITY,
      status: 404,
      code: 'NOT_FOUND',
    });
  });

  it('rethrows an escalated error as the same object', async () => {
    const error = new NotFoundError();

    await expect(answerError(error, request(), { errors: { throwOnError: true } })).rejects.toBe(error);
    expect(isEscalated(error)).toBe(true);
    expect(seen.lines).toHaveLength(1);
    expect(seen.lines[0]).toMatchObject({ msg: 'escalating as configured' });
  });

  it('makes a trace id up when the request carries none it accepts', async () => {
    const onError = vi.fn<(error: unknown, ctx: ErrorContext) => void>();
    const bare = new Request('https://app.example.com/api/quotes', { headers: { 'x-request-id': 'a b' } });

    await answerError(new NotFoundError(), bare, { errors: { onError } });

    expect(onError.mock.calls[0]?.[1].traceId).toMatch(/^[0-9a-f-]{36}$/);
  });
});
