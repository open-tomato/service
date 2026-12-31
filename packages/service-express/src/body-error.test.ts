import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { withoutRequestBody } from './body-error.js';

const RAW = '{"password":hunter2}';

/** An error with the fields body-parser sets on it. */
function bodyError<E extends Error>(error: E, type: string, body: unknown = RAW): E & { body: unknown } {
  return Object.assign(error, { body, type, status: 400, statusCode: 400, expose: true });
}

describe('withoutRequestBody', () => {
  it('replaces a parse failure and leaves the original as it was', () => {
    const original = bodyError(new SyntaxError(`"${RAW}" is not valid JSON`), 'entity.parse.failed');

    const safe = withoutRequestBody(original) as Error;

    expect(safe).toBeInstanceOf(SyntaxError);
    expect(safe).toMatchObject({
      message: 'The request body could not be parsed',
      type: 'entity.parse.failed',
      status: 400,
      statusCode: 400,
      expose: true,
    });
    expect(safe).not.toHaveProperty('body');
    expect(safe.cause).toBeUndefined();
    expect(safe.stack).not.toContain('hunter2');
    expect(original.body).toBe(RAW);
    expect(original.message).toContain(RAW);
  });

  it('drops the text of a SyntaxError a verify function let through', () => {
    const original = bodyError(new SyntaxError(`"${RAW}" is not valid JSON`), 'entity.verify.failed', Buffer.from(RAW));

    const safe = withoutRequestBody(original) as Error;

    expect(safe).toMatchObject({ message: 'The request body could not be parsed', type: 'entity.verify.failed' });
    expect(safe).not.toHaveProperty('body');
    expect(safe.stack).not.toContain('hunter2');
  });

  it('copies any other error carrying the body, with its class, message, stack and fields', () => {
    const original = bodyError(new RangeError('too many parameters'), 'parameters.too.many');

    const safe = withoutRequestBody(original) as Error;

    expect(safe).not.toBe(original);
    expect(safe).toBeInstanceOf(RangeError);
    expect(safe).toMatchObject({ message: 'too many parameters', type: 'parameters.too.many', status: 400 });
    expect(safe.stack).toBe(original.stack);
    expect(Object.keys(safe)).toEqual(['type', 'status', 'statusCode', 'expose']);
    expect(original.body).toBe(RAW);
  });

  it('drops the errors behind the one a verify function throws, since they can quote the body', () => {
    const quoting = new SyntaxError(`"${RAW}" is not valid JSON`);
    const original = bodyError(
      new AggregateError([quoting], 'bad signature', { cause: quoting }),
      'entity.verify.failed',
    );

    const safe = withoutRequestBody(original) as Error;

    expect(safe).toBeInstanceOf(AggregateError);
    expect(safe.message).toBe('bad signature');
    expect(safe).not.toHaveProperty('cause');
    expect(safe).not.toHaveProperty('errors');
  });

  it('keeps a symbol property on the copy', () => {
    const mark = Symbol('mark');
    const original = Object.assign(bodyError(new Error('refused'), 'entity.verify.failed'), { [mark]: 'kept' });

    expect((withoutRequestBody(original) as typeof original)[mark]).toBe('kept');
  });

  it('knows an error of another realm by its fields', () => {
    const foreign = bodyError(
      runInNewContext('new SyntaxError(text)', { text: `"${RAW}" is not valid JSON` }) as Error,
      'entity.parse.failed',
    );
    expect(foreign).not.toBeInstanceOf(Error);

    const safe = withoutRequestBody(foreign) as Error;

    expect(safe.message).toBe('The request body could not be parsed');
    expect(safe).not.toHaveProperty('body');
  });

  it.each([
    ['an error with no body', Object.assign(new Error('too large'), { type: 'entity.too.large', status: 413 })],
    ['an error with a body and no parser type', Object.assign(new Error('refused'), { body: RAW, status: 400 })],
    ['an error with a body and no status', Object.assign(new Error('refused'), { body: RAW, type: 'refused' })],
    ['an app\'s own error with a body, a type and a status', Object.assign(
      new Error('card refused'),
      { body: { decline: 'x' }, type: 'card_error', status: 402 },
    )],
    ['an object with no message', { body: RAW, type: 'entity.parse.failed', status: 400 }],
    ['a string', 'boom'],
    ['null', null],
  ])('returns %s as the same value', (_label, value) => {
    expect(withoutRequestBody(value)).toBe(value);
  });
});
