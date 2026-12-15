import { describe, expect, it } from 'vitest';

import { GreetingSchema, ListGreetingsResponseSchema } from './greetings.js';

describe('ListGreetingsResponseSchema', () => {
  it('accepts the seeded row, and an empty list', () => {
    expect(ListGreetingsResponseSchema.parse([{ id: 1, message: 'Hello, world!' }]))
      .toEqual([{ id: 1, message: 'Hello, world!' }]);
    expect(ListGreetingsResponseSchema.parse([])).toEqual([]);
  });

  it.each([
    ['a zero id', { id: 0, message: 'hi' }],
    ['a fractional id', { id: 1.5, message: 'hi' }],
    ['an id as a string', { id: '1', message: 'hi' }],
    ['a missing message', { id: 1 }],
    ['a null message', { id: 1, message: null }],
  ])('refuses a greeting with %s', (_label, greeting) => {
    expect(GreetingSchema.safeParse(greeting).success).toBe(false);
  });

  it('drops a column the contract does not name', () => {
    expect(GreetingSchema.parse({ id: 1, message: 'hi', secret: 'fake-token-abcd' })).toEqual({ id: 1, message: 'hi' });
  });

  it('describes each field, for the API document', () => {
    expect(GreetingSchema.shape.id.description).toBe('The row id, assigned by the database.');
    expect(GreetingSchema.shape.message.description).toBe('The greeting text.');
    expect(ListGreetingsResponseSchema.description).toBe('Every greeting, by ascending id.');
  });
});
