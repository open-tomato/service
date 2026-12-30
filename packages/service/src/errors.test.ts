import { afterEach, describe, expect, it } from 'vitest';

import { restoreEnv, stubEnv } from '../tests/stub-env.js';

import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from './errors.js';
import { markEscalated } from './escalation.js';

describe('AppError', () => {
  it('is an Error named after its class', () => {
    const err = new AppError({ message: 'oops', statusCode: 500, code: 'TEST' });

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('AppError');
  });

  it('keeps the status, code, message and cause it is given', () => {
    const cause = new Error('root cause');
    const err = new AppError({ message: 'bad', statusCode: 400, code: 'BAD', cause });

    expect(err).toMatchObject({ statusCode: 400, code: 'BAD', message: 'bad' });
    expect(err.cause).toBe(cause);
  });

  it('serialises to code and message, with details only when there are some', () => {
    const plain = new AppError({ message: 'oops', statusCode: 500, code: 'TEST' }).toJSON();
    const detailed = new AppError({ message: 'bad', statusCode: 400, code: 'BAD', details: { field: 'email' } }).toJSON();

    expect(plain).toStrictEqual({ code: 'TEST', message: 'oops' });
    expect(detailed).toStrictEqual({ code: 'BAD', message: 'bad', details: { field: 'email' } });
  });

  it('prints no part of its details in toString', () => {
    const err = new NotFoundError('order not found', { orderId: 'order-4711', secret: 'fake-token-abcd' });
    const text = String(err);

    expect(text).not.toContain('order-4711');
    expect(text).not.toContain('fake-token-abcd');
    expect(text).not.toContain('orderId');
    expect(text).toBe('NotFoundError: order not found (NOT_FOUND)');
  });

  it('names a subclass after itself, whichever class it extends', () => {
    class QuotaError extends AppError {}
    class OrderNotFoundError extends NotFoundError {}

    expect(new QuotaError({ message: 'quota used up', statusCode: 429, code: 'QUOTA' }).name).toBe('QuotaError');
    expect(new OrderNotFoundError().name).toBe('OrderNotFoundError');
  });

  it('names a subclass without a name of its own after the class it extends', () => {
    const [Nameless] = [class extends NotFoundError {}];
    const [Deeper] = [class extends Nameless {}];

    expect(Nameless.name).toBe('');
    expect(new Nameless().name).toBe('NotFoundError');
    expect(String(new Deeper('order not found'))).toBe('NotFoundError: order not found (NOT_FOUND)');
  });

  it('names a subclass by the name it writes out, on the class or on the error', () => {
    const [OnClass] = [class extends AppError {
      static override readonly name: string = 'QuotaError';
    }];
    const [OnError] = [class extends AppError {
      override readonly name = 'QuotaError';
    }];
    const options = { message: 'quota used up', statusCode: 429, code: 'QUOTA' };

    expect(new OnClass(options).name).toBe('QuotaError');
    expect(new OnError(options).name).toBe('QuotaError');
  });

  it('lets a subclass override toString again', () => {
    class QuietError extends AppError {
      override toString(): string {
        return `quiet ${this.code}`;
      }
    }
    const err = new QuietError({ message: 'hush', statusCode: 500, code: 'QUIET' });

    expect(`${err}`).toBe('quiet QUIET');
  });
});

describe('the error classes', () => {
  it.each([
    [NotFoundError, 404, 'NOT_FOUND', 'Not found'],
    [UnauthorizedError, 401, 'UNAUTHORIZED', 'Unauthorized'],
    [ForbiddenError, 403, 'FORBIDDEN', 'Forbidden'],
    [ValidationError, 422, 'VALIDATION_ERROR', 'Validation failed'],
    [ConflictError, 409, 'CONFLICT', 'Conflict'],
    [BadRequestError, 400, 'BAD_REQUEST', 'Bad request'],
    [InternalError, 500, 'INTERNAL_ERROR', 'Internal error'],
  ])('%o answers %i %s with a default message', (ErrorClass, statusCode, code, message) => {
    const err = new ErrorClass();

    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ statusCode, code, message, name: ErrorClass.name });
  });

  it('takes a message, details and a cause', () => {
    const cause = new Error('lookup failed');
    const err = new NotFoundError('order not found', { orderId: 'o-1' }, { cause });

    expect(err.toJSON()).toStrictEqual({ code: 'NOT_FOUND', message: 'order not found', details: { orderId: 'o-1' } });
    expect(err.cause).toBe(cause);
  });

  it('types ValidationError details as field errors', () => {
    const fields = [{ field: 'email', message: 'Must be valid', code: 'invalid_format' }];

    expect(new ValidationError('Validation failed', fields).toJSON().details).toEqual(fields);
  });
});

describe('InternalError details', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('keeps its details outside production', () => {
    stubEnv('NODE_ENV', 'development');

    expect(new InternalError('boom', { trace: 'x' }).details).toEqual({ trace: 'x' });
  });

  it('drops its details in production, read when the error is made', () => {
    stubEnv('NODE_ENV', 'production');

    expect(new InternalError('boom', { trace: 'secret' }).toJSON()).toStrictEqual({ code: 'INTERNAL_ERROR', message: 'boom' });
  });
});

describe('AppError escalated', () => {
  it('reads false on an unmarked error', () => {
    expect(new NotFoundError('order not found').escalated).toBe(false);
  });

  it('is written by neither JSON.stringify nor toJSON', () => {
    const err = new NotFoundError('order not found');
    markEscalated(err);

    expect(Object.hasOwn(err, 'escalated')).toBe(false);
    expect(JSON.parse(JSON.stringify(err))).not.toHaveProperty('escalated');
    expect(err.toJSON()).not.toHaveProperty('escalated');
  });

  it('reads true on a marked error', () => {
    const err = new NotFoundError('order not found');
    markEscalated(err);

    expect(err.escalated).toBe(true);
  });
});
