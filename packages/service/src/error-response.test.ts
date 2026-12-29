import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { CircuitOpenError } from './circuit-breaker.js';
import { toErrorResponse, zodToValidationError } from './error-response.js';
import { NotFoundError, ValidationError } from './errors.js';
import { createHttpClient } from './http-client.js';

const GENERIC = { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' };

/** A ZodError from a real parse, so its issues have the shape zod gives them. */
function zodError(input: unknown): z.ZodError {
  const result = z.object({ user: z.object({ email: z.string() }), name: z.string() }).safeParse(input);
  if (result.success) throw new Error('expected the parse to fail');
  return result.error;
}

/** An error carrying an HTTP status, as body-parser and http-errors throw them. */
function httpError(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), fields);
}

/** What a caller of a client catches when the client's method throws `thrown`. */
async function thrownThroughClient(thrown: unknown): Promise<unknown> {
  const client = createHttpClient({
    async call(): Promise<never> {
      throw thrown;
    },
  }, { name: 'quotes', retry: { attempts: 1 } });
  try {
    await client.call();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to fail');
}

describe('zodToValidationError', () => {
  it('maps each issue to a field error, its path joined with dots', () => {
    const result = zodToValidationError(zodError({ user: {} }));

    expect(result).toBeInstanceOf(ValidationError);
    expect(result.details).toEqual([
      { field: 'user.email', message: expect.any(String), code: 'invalid_type' },
      { field: 'name', message: expect.any(String), code: 'invalid_type' },
    ]);
  });
});

describe('toErrorResponse', () => {
  it('answers an AppError with its own status and body', () => {
    expect(toErrorResponse(new NotFoundError('order not found', { orderId: 'o-1' }))).toStrictEqual({
      status: 404,
      body: { code: 'NOT_FOUND', message: 'order not found', details: { orderId: 'o-1' } },
    });
  });

  it('answers a ZodError with 422 and a field error per issue', () => {
    const { status, body } = toErrorResponse(zodError({ user: { email: 'a@b.c' } }));

    expect(status).toBe(422);
    expect(body).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Validation failed', details: [{ field: 'name' }] });
  });

  it('answers an open circuit with 503 and no word of the breaker', () => {
    expect(toErrorResponse(new CircuitOpenError())).toStrictEqual({
      status: 503,
      body: { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' },
    });
  });

  it('answers a 4xx error with its status, its message, and a code from the status', () => {
    const tooLarge = httpError('request entity too large', { status: 413, type: 'entity.too.large' });

    expect(toErrorResponse(tooLarge)).toStrictEqual({
      status: 413,
      body: { code: 'PAYLOAD_TOO_LARGE', message: 'request entity too large' },
    });
  });

  it('uses a 4xx error\'s own string code and details when it has them', () => {
    const taken = httpError('email taken', { statusCode: 409, code: 'EMAIL_TAKEN', details: { field: 'email' } });

    expect(toErrorResponse(taken)).toStrictEqual({
      status: 409,
      body: { code: 'EMAIL_TAKEN', message: 'email taken', details: { field: 'email' } },
    });
  });

  it.each([
    [418, 'CLIENT_ERROR', 'Request failed'],
    [404, 'NOT_FOUND', 'Not found'],
  ])('falls back to the status\'s code and message for a bare %i', (status, code, message) => {
    expect(toErrorResponse(httpError('', { status }))).toStrictEqual({ status, body: { code, message } });
  });

  it('answers a 4xx error marked expose: false with its status alone, keeping its code, message and details out', () => {
    const missing = httpError('ENOENT: no such file, stat \'/srv/app/x.txt\'', {
      status: 404,
      code: 'ENOENT',
      details: { path: '/srv/app/x.txt' },
      expose: false,
    });

    expect(toErrorResponse(missing)).toStrictEqual({ status: 404, body: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  it('keeps the message of a 4xx error marked expose: true', () => {
    const malformed = httpError('Unexpected token', { status: 400, expose: true });

    expect(toErrorResponse(malformed)).toStrictEqual({ status: 400, body: { code: 'BAD_REQUEST', message: 'Unexpected token' } });
  });

  it('answers a 5xx error with a generic body for its status, keeping its own code and message out', () => {
    const upstream = httpError('db at db-primary.internal refused', { status: 502, code: 'ECONNREFUSED', details: { host: 'db-primary.internal' } });

    expect(toErrorResponse(upstream)).toStrictEqual({ status: 502, body: { code: 'BAD_GATEWAY', message: 'Bad gateway' } });
  });

  it('answers an unknown error with the generic 500, keeping its code out', () => {
    expect(toErrorResponse(httpError('secret path /etc/x', { code: 'SOME_TYPED_FAILURE' }))).toStrictEqual({
      status: 500,
      body: GENERIC,
    });
  });

  it.each([
    ['a string', 'boom'],
    ['null', null],
    ['a status out of range', httpError('weird', { status: 200 })],
    ['a status that is not a number', httpError('weird', { status: '404' })],
  ])('answers %s with the generic 500', (_label, thrown) => {
    expect(toErrorResponse(thrown)).toStrictEqual({ status: 500, body: GENERIC });
  });

  it('answers the generic 500 when reading the error throws', () => {
    const hostile = new Error('hostile');
    Object.defineProperty(hostile, 'status', { get: () => { throw new Error('getter threw'); } });

    expect(toErrorResponse(hostile)).toStrictEqual({ status: 500, body: GENERIC });
  });

  describe('for an error a client\'s call threw', () => {
    const BAD_GATEWAY = { status: 502, body: { code: 'BAD_GATEWAY', message: 'Bad gateway' } };

    it.each([
      ['a 404', httpError('quotes upstream answered 404', { status: 404 })],
      ['a 401 with its own code and details', httpError('invalid key', { statusCode: 401, code: 'BAD_KEY', details: { key: 'k-1' } })],
      ['a 400 marked expose: true', httpError('bad query', { status: 400, expose: true })],
      ['a thrown error body', { code: 'NOT_FOUND', message: 'no such quote', statusCode: 404 }],
      ['a frozen error', Object.freeze(httpError('gone', { status: 410 }))],
      ['a body that failed its schema', zodError({ user: {} })],
    ])('answers %s with a generic 502', async (_label, thrown) => {
      expect(toErrorResponse(await thrownThroughClient(thrown))).toStrictEqual(BAD_GATEWAY);
    });

    it('keeps the status of an AppError the client throws on purpose', async () => {
      const caught = await thrownThroughClient(new NotFoundError('no such quote'));

      expect(toErrorResponse(caught)).toStrictEqual({ status: 404, body: { code: 'NOT_FOUND', message: 'no such quote' } });
    });

    it.each([
      ['a 503', httpError('down', { status: 503 }), 503, 'SERVICE_UNAVAILABLE', 'Service unavailable'],
      ['an error with no status', new Error('socket hang up'), 500, 'INTERNAL_ERROR', GENERIC.message],
      ['an open breaker', new CircuitOpenError(), 503, 'SERVICE_UNAVAILABLE', 'Service unavailable'],
    ])('answers %s as it does outside a client', async (_label, thrown, status, code, message) => {
      expect(toErrorResponse(await thrownThroughClient(thrown))).toStrictEqual({ status, body: { code, message } });
    });

    it('keeps the status of a 4xx the service throws after catching the client\'s error', async () => {
      const cause = await thrownThroughClient(httpError('quotes upstream answered 404', { status: 404 }));

      expect(toErrorResponse(httpError('no quote today', { status: 404, cause })))
        .toStrictEqual({ status: 404, body: { code: 'NOT_FOUND', message: 'no quote today' } });
    });
  });
});
