import type { ErrorHandlerOptions } from './error-handler.js';
import type { ResolvedServiceConfig } from './schema.js';
import type { ErrorContext, ErrorFormatter, Logger, ServiceIdentity } from '@open-tomato/service';
import type { ErrorRequestHandler, Request, Response } from 'express';

import { Writable } from 'node:stream';

import { ENTRY_AT_FIELD, isEscalated, NotFoundError, TRACE_ID_FIELD } from '@open-tomato/service';
import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createErrorHandler } from './error-handler.js';
import { applyMiddleware } from './middleware.js';

/** A logger whose calls a test can read. */
function spyLogger(): Logger & {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
} {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never;
}

/** A logger that throws on every call. */
function throwingLogger(): Logger {
  const fail = (): never => {
    throw new Error('logger down');
  };
  return { debug: fail, info: fail, warn: fail, error: fail, child: fail } as unknown as Logger;
}

/** An app whose one route throws `error`, with the handler under test last. */
function appThrowing(
  error: unknown,
  logger: Logger = spyLogger(),
  formatOrOptions?: ErrorFormatter | ErrorHandlerOptions,
): express.Application {
  const app = express();
  app.use(express.json());
  app.all('/orders', () => {
    throw error;
  });
  app.use(createErrorHandler(logger, formatOrOptions));
  return app;
}

/** A formatter answering a fixed body with `code`. */
function formatterAnswering(code: string): ErrorFormatter {
  return () => ({ status: 418, body: { code, message: `answered by ${code}` } });
}

/** A real pino logger writing into memory, with the records it wrote. */
function capturePino(): { logger: Logger; records: () => Record<string, unknown>[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  const logger = pino({ level: 'debug', base: { service: 'error-handler-test' } }, stream) as unknown as Logger;
  return { logger, records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe('createErrorHandler', () => {
  it('reports an error once and hands it to Express when the response has started, sending no body', () => {
    const logger = spyLogger();
    const onError = vi.fn();
    const next = vi.fn();
    const status = vi.fn();
    const json = vi.fn();
    const req = { method: 'GET', path: '/orders' } as Request;
    const res = { headersSent: true, status, json } as unknown as Response;
    const failure = new Error('late');

    createErrorHandler(logger, { errors: { onError } })(failure, req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]?.[0]).toBe(failure);
    expect(status).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      { err: failure, status: 500, code: 'INTERNAL_ERROR' },
      'An unexpected error occurred',
    );
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(isEscalated(failure)).toBe(false);
  });

  it('marks an error escalated after the response has started, with one line', () => {
    const logger = spyLogger();
    const next = vi.fn();
    const req = { method: 'GET', path: '/orders' } as Request;
    const res = { headersSent: true } as Response;
    const failure = new Error('late');

    createErrorHandler(logger, { errors: { throwOnError: true } })(failure, req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]?.[0]).toBe(failure);
    expect(isEscalated(failure)).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: failure, status: 500, code: 'INTERNAL_ERROR' },
      'escalating as configured',
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('writes through the service logger on a bare app with no pino-http', async () => {
    const logger = spyLogger();
    const notFound = new NotFoundError('order not found');
    const app = express();
    app.get('/orders', (req) => {
      expect((req as { log?: unknown }).log).toBeUndefined();
      throw notFound;
    });
    app.use(createErrorHandler(logger));

    const res = await request(app).get('/orders');

    expect(res.status).toBe(404);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith({ err: notFound, status: 404, code: 'NOT_FOUND' }, 'order not found');
  });

  it('writes through req.log under applyMiddleware, between the entry and closing records', async () => {
    const { logger, records } = capturePino();
    const app = express();
    applyMiddleware(app, { serviceId: 'error-handler-test' } as ResolvedServiceConfig, logger);
    app.get('/orders/:id', () => {
      throw new NotFoundError('order not found');
    });
    app.use(createErrorHandler(logger));

    const res = await request(app).get('/orders/o-1');

    expect(res.status).toBe(404);
    const all = records();
    const errIndexes = all.flatMap((r, i) => ('err' in r
      ? [i]
      : []));
    expect(errIndexes).toHaveLength(1);
    const errIndex = errIndexes[0] ?? -1;
    const errRecord = all[errIndex] ?? {};
    const traceId = errRecord[TRACE_ID_FIELD];
    expect(typeof traceId).toBe('string');
    expect(res.headers['x-request-id']).toBe(traceId);
    expect(typeof errRecord[ENTRY_AT_FIELD]).toBe('number');
    expect(errRecord['msg']).toBe('order not found');
    const ofTrace = all.filter((r) => r[TRACE_ID_FIELD] === traceId);
    const entryIndex = all.findIndex((r) => r[TRACE_ID_FIELD] === traceId && r['msg'] === 'GET /orders/o-1 received');
    const closingIndex = all.findIndex((r) => r[TRACE_ID_FIELD] === traceId && r['msg'] === 'request completed');
    expect(ofTrace).toHaveLength(3);
    expect(entryIndex).toBeGreaterThanOrEqual(0);
    expect(entryIndex).toBeLessThan(errIndex);
    expect(errIndex).toBeLessThan(closingIndex);
  });

  it('still answers when the logger throws', async () => {
    const notFound = await request(appThrowing(new NotFoundError('order not found'), throwingLogger())).get('/orders');
    const unexpected = await request(appThrowing(new Error('boom'), throwingLogger())).get('/orders');

    expect(notFound.status).toBe(404);
    expect(notFound.body).toStrictEqual({ code: 'NOT_FOUND', message: 'order not found' });
    expect(unexpected.status).toBe(500);
  });

  it('falls back to the default rule when the formatter throws', async () => {
    const format: ErrorFormatter = () => {
      throw new Error('formatter broke');
    };

    const res = await request(appThrowing(new NotFoundError('order not found'), spyLogger(), format)).get('/orders');

    expect(res.status).toBe(404);
    expect(res.body).toStrictEqual({ code: 'NOT_FOUND', message: 'order not found' });
  });

  it('answers an unexpected error with the generic 500 and logs it under err', async () => {
    const logger = spyLogger();
    const failure = Object.assign(new Error('connection to db.example.com:5432 failed'), { code: 'ECONNREFUSED' });

    const res = await request(appThrowing(failure, logger)).get('/orders');

    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      { err: failure, status: 500, code: 'INTERNAL_ERROR' },
      'An unexpected error occurred',
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('answers an AppError with its status and body, logged as a warning under err', async () => {
    const logger = spyLogger();
    const notFound = new NotFoundError('order not found', { orderId: 'o-1' });

    const res = await request(appThrowing(notFound, logger)).get('/orders');

    expect(res.status).toBe(404);
    expect(res.body).toStrictEqual({ code: 'NOT_FOUND', message: 'order not found', details: { orderId: 'o-1' } });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith({ err: notFound, status: 404, code: 'NOT_FOUND' }, 'order not found');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('answers a ZodError with 422 and its field errors', async () => {
    const parsed = z.object({ email: z.string() }).safeParse({});

    const res = await request(appThrowing(parsed.error)).get('/orders');

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR', details: [{ field: 'email', code: 'invalid_type' }] });
  });

  it('answers a malformed JSON body with body-parser\'s 400', async () => {
    const res = await request(appThrowing(new Error('unreached')))
      .post('/orders')
      .set('content-type', 'application/json')
      .send('{"broken');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST', message: expect.any(String) });
  });

  it('answers with the body of a formatter given as the second argument', async () => {
    const res = await request(appThrowing(new Error('boom'), spyLogger(), formatterAnswering('FUNCTION_FORM'))).get('/orders');

    expect(res.status).toBe(418);
    expect(res.body).toStrictEqual({ code: 'FUNCTION_FORM', message: 'answered by FUNCTION_FORM' });
  });

  it('answers with formatError\'s body when the object form sets only it', async () => {
    const options: ErrorHandlerOptions = { formatError: formatterAnswering('ALIAS') };

    const res = await request(appThrowing(new Error('boom'), spyLogger(), options)).get('/orders');

    expect(res.body).toStrictEqual({ code: 'ALIAS', message: 'answered by ALIAS' });
  });

  it('answers with errors.format\'s body when the object form sets both it and formatError', async () => {
    const options: ErrorHandlerOptions = {
      formatError: formatterAnswering('ALIAS'),
      errors: { format: formatterAnswering('ERRORS_FORMAT') },
    };

    const res = await request(appThrowing(new Error('boom'), spyLogger(), options)).get('/orders');

    expect(res.status).toBe(418);
    expect(res.body).toStrictEqual({ code: 'ERRORS_FORMAT', message: 'answered by ERRORS_FORMAT' });
  });

  it('calls onError once with the HTTP context, the trace id and the identity', async () => {
    const onError = vi.fn<(error: unknown, ctx: ErrorContext) => void>();
    const identity: ServiceIdentity = { version: '1.2.3', instanceId: 'instance-abcd' };
    const notFound = new NotFoundError('order not found');
    const app = express();
    app.use((req, _res, next) => {
      (req as { id?: unknown }).id = 'trace-abcd';
      next();
    });
    app.post('/orders', () => {
      throw notFound;
    });
    app.use(createErrorHandler(spyLogger(), { errors: { onError }, identity }));

    const res = await request(app).post('/orders');

    expect(res.status).toBe(404);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(notFound, {
      transport: 'http',
      entry: { method: 'POST', path: '/orders' },
      traceId: 'trace-abcd',
      identity,
      status: 404,
      code: 'NOT_FOUND',
    });
  });

  it('hands the same error to the next error middleware when throwOnError is true', async () => {
    const logger = spyLogger();
    const failure = new TypeError('cannot read the order');
    const received: unknown[] = [];
    // Four parameters, so Express mounts it as error middleware.
    const hostHandler: ErrorRequestHandler = (err, _req, res, next) => {
      received.push(err);
      if (res.headersSent) {
        next(err);
        return;
      }
      res.status(599).json({ host: true });
    };
    const app = express();
    app.get('/orders', () => {
      throw failure;
    });
    app.use(createErrorHandler(logger, { errors: { throwOnError: true } }));
    app.use(hostHandler);

    const res = await request(app).get('/orders');

    expect(res.status).toBe(599);
    expect(res.body).toStrictEqual({ host: true });
    expect(received).toHaveLength(1);
    expect(received[0]).toBe(failure);
    expect(isEscalated(failure)).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: failure, status: 500, code: 'INTERNAL_ERROR' },
      'escalating as configured',
    );
    expect(logger.error).not.toHaveBeenCalled();
  });
});
