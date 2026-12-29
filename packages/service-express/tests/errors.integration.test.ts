/**
 * Integration tests of the `errors` option through `createService`: the whole path from a throwing
 * route to the response, the `onError` hook, the records written and the host app's error middleware.
 */
import type { ServiceHandle } from '../src/types.js';
import type { ErrorContext } from '@open-tomato/service';
import type { ErrorRequestHandler } from 'express';

import { createHttpClient, isEscalated, NotFoundError } from '@open-tomato/service';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createService } from '../src/create-service.js';

import { restoreEnv, stubEnv } from './stub-env.js';
import { waitFor } from './wait-for.js';

process.env.NODE_ENV = 'test';

const TRACE_ID = 'errors-trace-1';
const SECRET = 'hunter2-db-password';
const ESCALATING = 'escalating as configured';
const CLOSING = 'request completed';
/** The closing record's message when the connection closed before the response ended. */
const CLOSING_CUT = 'request aborted';

type Entry = { [key: string]: unknown; msg?: string; level?: number; err?: unknown };

describe('createService — errors option (integration)', () => {
  let handle: ServiceHandle | undefined;
  let records: Entry[];

  beforeEach(() => {
    stubEnv('LOG_FORMAT', 'json');
    records = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      for (const line of String(chunk).split('\n')) {
        if (line.length === 0) continue;
        try {
          records.push(JSON.parse(line) as Entry);
        } catch {
          // not a record
        }
      }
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

  /** The records written for one request: those since `records` was cleared, once its closing one is in. */
  async function requestRecords(closing = CLOSING): Promise<Entry[]> {
    await waitFor(() => {
      expect(records.some((record) => record.msg === closing)).toBe(true);
    });
    return [...records];
  }

  describe('without throwOnError', () => {
    it('absorbs a thrown error even when onError throws', async () => {
      const onError = vi.fn(() => {
        throw new Error('hook broke');
      });
      handle = await createService({
        serviceId: 'errors-test',
        errors: { onError },
        register(app) {
          app.get('/missing', () => {
            throw new NotFoundError('no such order');
          });
        },
      });

      const res = await request(handle.app).get('/missing');

      expect(res.status).toBe(404);
      expect(onError).toHaveBeenCalledOnce();
    });

    it('does not leak the message of a TypeError, and one record of the request carries err', async () => {
      handle = await createService({
        serviceId: 'errors-test',
        register(app) {
          app.get('/boom', () => {
            throw new TypeError(`cannot read ${SECRET}`);
          });
        },
      });
      records.length = 0;

      const res = await request(handle.app).get('/boom');
      const written = await requestRecords();

      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
      const withErr = written.filter((record) => 'err' in record);
      expect(withErr).toHaveLength(1);
      expect(withErr[0]?.level).toBe(50);
      expect(written.filter((record) => record.msg === CLOSING)).toHaveLength(1);
      expect(written.find((record) => record.msg === CLOSING)).not.toHaveProperty('err');
    });

    it('answers a peer\'s 404 with a generic 502, and reports the client\'s error once at error level', async () => {
      const calls: { error: unknown; ctx: ErrorContext }[] = [];
      const refused = Object.assign(new Error(`inventory answered 404 for ${SECRET}`), { status: 404 });
      const inventory = createHttpClient({
        async stock(): Promise<number> {
          throw refused;
        },
      }, { name: 'inventory', retry: { attempts: 1 } });
      handle = await createService({
        serviceId: 'errors-test',
        errors: {
          onError: (error, ctx) => {
            calls.push({ error, ctx });
          },
        },
        register(app) {
          app.get('/stock', async (_req, res) => {
            res.json({ count: await inventory.stock() });
          });
        },
      });
      records.length = 0;

      const res = await request(handle.app).get('/stock');
      const written = await requestRecords();

      expect(res.status).toBe(502);
      expect(res.body).toEqual({ code: 'BAD_GATEWAY', message: 'Bad gateway' });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.error).toBe(refused);
      expect(calls[0]?.ctx).toMatchObject({ status: 502, code: 'BAD_GATEWAY' });
      const withErr = written.filter((record) => 'err' in record);
      expect(withErr).toHaveLength(1);
      expect(withErr[0]?.level).toBe(50);
    });

    it('keeps the file path out of the 404 of a file Express cannot find', async () => {
      handle = await createService({
        serviceId: 'errors-test',
        register(app) {
          app.get('/file', (_req, res) => {
            res.sendFile(`/${SECRET}/missing.txt`);
          });
        },
      });

      const res = await request(handle.app).get('/file');

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: 'NOT_FOUND', message: 'Not found' });
    });

    it.each([
      ['a body that is not JSON', 'post', '/echo', 400],
      ['a path that does not decode', 'get', '/items/%E0%A4%A', 400],
    ] as const)('still answers %s with its own 4xx', async (_label, method, path, status) => {
      handle = await createService({
        serviceId: 'errors-test',
        register(app) {
          app.use(express.json());
          app.post('/echo', (_req, res) => {
            res.end();
          });
          app.get('/items/:id', (_req, res) => {
            res.end();
          });
        },
      });

      const pending = request(handle.app)[method](path);
      const res = method === 'post'
        ? await pending.set('content-type', 'application/json').send('{bad')
        : await pending;

      expect(res.status).toBe(status);
      expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('answers a NotFoundError with 404, tells onError once and writes one warn line carrying err', async () => {
      const calls: { error: unknown; ctx: ErrorContext }[] = [];
      handle = await createService({
        serviceId: 'errors-test',
        errors: {
          onError: (error, ctx) => {
            calls.push({ error, ctx });
          },
        },
        register(app) {
          app.get('/missing', () => {
            throw new NotFoundError('no such order');
          });
        },
      });
      records.length = 0;

      const res = await request(handle.app).get('/missing')
        .set('x-request-id', TRACE_ID);
      const written = await requestRecords();

      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOT_FOUND');
      expect(calls).toHaveLength(1);
      const { ctx, error } = calls[0]!;
      expect(error).toBeInstanceOf(NotFoundError);
      expect(ctx.status).toBe(404);
      expect(ctx.code).toBe('NOT_FOUND');
      expect(ctx.transport).toBe('http');
      expect(ctx.entry).toEqual({ method: 'GET', path: '/missing' });
      expect(ctx.traceId).toBe(TRACE_ID);
      expect(ctx.identity).toBe(handle.identity);
      const withErr = written.filter((record) => 'err' in record);
      expect(withErr).toHaveLength(1);
      expect(withErr[0]?.level).toBe(40);
    });

    it('reports an error thrown after the response has started once, and the response ends', async () => {
      const calls: { error: unknown; ctx: ErrorContext }[] = [];
      const late = new TypeError(`cannot read ${SECRET}`);
      const closed = vi.fn();
      handle = await createService({
        serviceId: 'errors-test',
        errors: {
          onError: (error, ctx) => {
            calls.push({ error, ctx });
          },
        },
        register(app) {
          app.get('/stream', (_req, res) => {
            res.once('close', closed);
            res.write('partial');
            throw late;
          });
        },
      });
      records.length = 0;

      // Express closes the connection, so the client sees no complete response.
      await expect(Promise.resolve(request(handle.app).get('/stream')
        .set('x-request-id', TRACE_ID))).rejects.toMatchObject({ code: 'ECONNRESET' });
      const written = await requestRecords(CLOSING_CUT);

      expect(closed).toHaveBeenCalledOnce();
      const withErr = written.filter((record) => 'err' in record);
      expect(withErr).toHaveLength(1);
      expect(withErr[0]).toMatchObject({
        level: 50,
        service: 'errors-test',
        traceId: TRACE_ID,
        status: 500,
        code: 'INTERNAL_ERROR',
        err: { type: 'TypeError', message: late.message },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.error).toBe(late);
      expect(calls[0]?.ctx).toMatchObject({ entry: { method: 'GET', path: '/stream' }, traceId: TRACE_ID, status: 500 });
      expect(written.filter((record) => record.msg === CLOSING_CUT)).toHaveLength(1);
    });

    it('writes the one line for an error after the response has started with no onError set', async () => {
      handle = await createService({
        serviceId: 'errors-test',
        register(app) {
          app.get('/stream', (_req, res) => {
            res.write('partial');
            throw new NotFoundError('no such order');
          });
        },
      });
      records.length = 0;

      await expect(Promise.resolve(request(handle.app).get('/stream'))).rejects.toMatchObject({ code: 'ECONNRESET' });
      const written = await requestRecords(CLOSING_CUT);

      const withErr = written.filter((record) => 'err' in record);
      expect(withErr).toHaveLength(1);
      expect(withErr[0]).toMatchObject({ level: 40, status: 404, code: 'NOT_FOUND' });
    });

    it('answers with errors.format’s body when formatError is set too', async () => {
      handle = await createService({
        serviceId: 'errors-test',
        formatError: () => ({ status: 418, body: { code: 'ALIAS', message: 'from formatError' } }),
        errors: {
          format: () => ({ status: 409, body: { code: 'FORMAT', message: 'from errors.format' } }),
        },
        register(app) {
          app.get('/missing', () => {
            throw new NotFoundError('no such order');
          });
        },
      });

      const res = await request(handle.app).get('/missing');

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ code: 'FORMAT', message: 'from errors.format' });
    });
  });

  describe('with throwOnError: true', () => {
    /** Mounts the service's app in a host app whose error middleware keeps what it receives. */
    function hostOf(service: ServiceHandle, received: unknown[]): express.Express {
      const host = express();
      host.use(service.app);
      const middleware: ErrorRequestHandler = (err, _req, res, next) => {
        if (res.headersSent) {
          next(err);
          return;
        }
        received.push(err);
        res.status(502).json({ host: true });
      };
      host.use(middleware);
      return host;
    }

    it('hands the host the same NotFoundError and TypeError, marked escalated, with one line each', async () => {
      const notFound = new NotFoundError('no such order');
      const typeError = new TypeError(`cannot read ${SECRET}`);
      handle = await createService({
        serviceId: 'errors-test',
        errors: { throwOnError: true },
        register(app) {
          app.get('/missing', () => {
            throw notFound;
          });
          app.get('/boom', () => {
            throw typeError;
          });
        },
      });
      const received: unknown[] = [];
      const host = hostOf(handle, received);
      records.length = 0;

      const first = await request(host).get('/missing');
      const second = await request(host).get('/boom');
      await waitFor(() => {
        expect(records.filter((record) => record.msg === CLOSING)).toHaveLength(2);
      });

      expect(first.status).toBe(502);
      expect(second.status).toBe(502);
      expect(received).toHaveLength(2);
      expect(received[0]).toBe(notFound);
      expect(isEscalated(received[0])).toBe(true);
      expect(received[1]).toBe(typeError);
      expect(received[1]).toBeInstanceOf(TypeError);
      expect(isEscalated(received[1])).toBe(true);
      const withErr = records.filter((record) => 'err' in record);
      expect(withErr).toHaveLength(2);
      expect(withErr.every((record) => record.msg === ESCALATING)).toBe(true);
    });
  });
});
