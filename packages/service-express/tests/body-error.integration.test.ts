/**
 * Integration tests, through `createService`, of a request whose body cannot be read: the failure is
 * logged, reported and answered, and nothing the caller sent in the body goes with it.
 */
import type { ServiceConfig } from '../src/schema.js';
import type { ServiceHandle } from '../src/types.js';
import type { ErrorContext } from '@open-tomato/service';
import type { ErrorRequestHandler } from 'express';

import { isEscalated, UnauthorizedError } from '@open-tomato/service';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createService } from '../src/create-service.js';

import { restoreEnv, stubEnv } from './stub-env.js';
import { waitFor } from './wait-for.js';

process.env.NODE_ENV = 'test';

/** Short enough for a parser to quote it whole in its message. */
const SECRET = 'hunter2';
const PARSE_MESSAGE = 'The request body could not be parsed';
const CLOSING = 'request completed';
const JSON_TYPE = 'application/json';
const FORM_TYPE = 'application/x-www-form-urlencoded';
/** One more parameter than the URL-encoded parser accepts by default. */
const TOO_MANY = 1001;

type Entry = { [key: string]: unknown; msg?: string; level?: number; err?: Record<string, unknown> };

describe('createService — a request body that cannot be read (integration)', () => {
  let handle: ServiceHandle | undefined;
  let output: string;

  beforeEach(() => {
    stubEnv('LOG_FORMAT', 'json');
    output = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      output += String(chunk);
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(async () => {
    if (handle) {
      await handle.stop();
      handle = undefined;
    }
    vi.restoreAllMocks();
    restoreEnv();
  });

  /** The records carrying `err`, once the request's closing record is in. */
  async function errRecords(): Promise<Entry[]> {
    await waitFor(() => {
      expect(output).toContain(CLOSING);
    });
    return output.split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Entry)
      .filter((record) => 'err' in record);
  }

  /** Starts a service with a login route that must never be reached. */
  async function startLogin(options: Pick<ServiceConfig, 'errors'> = {}): Promise<ServiceHandle> {
    handle = await createService({
      serviceId: 'body-error-test',
      ...options,
      register(app) {
        app.post('/login', (_req, res) => {
          res.json({ reached: true });
        });
      },
    });
    return handle;
  }

  it.each([
    ['a trailing comma', `{"password":"${SECRET}",}`],
    ['an unquoted value, which the parser quotes in its message', `{"password":${SECRET}}`],
    ['a body that is no object', SECRET],
  ])('logs and answers 400 for JSON with %s, without the body', async (_label, body) => {
    const { app } = await startLogin();

    const res = await request(app).post('/login')
      .set('content-type', JSON_TYPE)
      .send(body);
    const withErr = await errRecords();

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'BAD_REQUEST', message: PARSE_MESSAGE });
    expect(withErr).toHaveLength(1);
    expect(withErr[0]).toMatchObject({
      level: 40,
      msg: PARSE_MESSAGE,
      status: 400,
      code: 'BAD_REQUEST',
      err: { type: 'SyntaxError', message: PARSE_MESSAGE },
    });
    expect(output).not.toContain(SECRET);
  });

  it('logs and answers a form with too many parameters, without the body', async () => {
    const { app } = await startLogin();
    const padding = Array.from({ length: TOO_MANY }, (_unused, index) => `k${index}=v`).join('&');

    const res = await request(app).post('/login')
      .set('content-type', FORM_TYPE)
      .send(`password=${SECRET}&${padding}`);
    const withErr = await errRecords();

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ message: 'too many parameters' });
    expect(withErr).toHaveLength(1);
    expect(withErr[0]).toMatchObject({ level: 40, status: 413, err: { type: 'PayloadTooLargeError' } });
    expect(output).not.toContain(SECRET);
  });

  it('tells onError what failed, without the body', async () => {
    const calls: { error: unknown; ctx: ErrorContext }[] = [];
    const { app } = await startLogin({
      errors: {
        onError: (error, ctx) => {
          calls.push({ error, ctx });
        },
      },
    });

    await request(app).post('/login')
      .set('content-type', JSON_TYPE)
      .send(`{"password":${SECRET}}`);

    expect(calls).toHaveLength(1);
    const { error, ctx } = calls[0]!;
    expect(error).toBeInstanceOf(SyntaxError);
    expect(error).toMatchObject({ type: 'entity.parse.failed', status: 400, statusCode: 400, expose: true });
    expect(error).not.toHaveProperty('body');
    expect((error as Error).stack).not.toContain(SECRET);
    expect(ctx).toMatchObject({ status: 400, code: 'BAD_REQUEST', entry: { method: 'POST', path: '/login' } });
  });

  it('escalates the error to the host without the body', async () => {
    const service = await startLogin({ errors: { throwOnError: true } });
    const received: unknown[] = [];
    const hostHandler: ErrorRequestHandler = (err, _req, res, next) => {
      received.push(err);
      if (res.headersSent) {
        next(err);
        return;
      }
      res.status(400).end();
    };
    const host = express().use(service.app)
      .use(hostHandler);

    await request(host).post('/login')
      .set('content-type', JSON_TYPE)
      .send(`{"password":${SECRET}}`);
    await errRecords();

    expect(received).toHaveLength(1);
    expect(isEscalated(received[0])).toBe(true);
    expect(received[0]).toMatchObject({ type: 'entity.parse.failed', message: PARSE_MESSAGE });
    expect(received[0]).not.toHaveProperty('body');
    expect(output).not.toContain(SECRET);
  });

  it('keeps the class, message and status of an error a verify function throws, without the body', async () => {
    const calls: unknown[] = [];
    handle = await createService({
      serviceId: 'body-error-test',
      errors: {
        onError: (error) => {
          calls.push(error);
        },
      },
      register(app) {
        app.use('/hooks', express.raw({
          type: 'text/plain',
          verify: () => {
            throw new UnauthorizedError('bad signature');
          },
        }));
      },
    });

    const res = await request(handle.app).post('/hooks')
      .set('content-type', 'text/plain')
      .send(SECRET);
    const withErr = await errRecords();

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ code: 'UNAUTHORIZED', message: 'bad signature' });
    expect(calls[0]).toBeInstanceOf(UnauthorizedError);
    expect(calls[0]).not.toHaveProperty('body');
    expect(withErr[0]?.err).toMatchObject({ message: 'bad signature' });
    expect(withErr[0]?.err?.['stack']).toContain('UnauthorizedError: bad signature');
    expect(withErr[0]?.err).not.toHaveProperty('body');
  });
});
