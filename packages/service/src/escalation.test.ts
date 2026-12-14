import { describe, expect, it } from 'vitest';

import { isEscalated, markEscalated } from './escalation.js';

describe('markEscalated and isEscalated', () => {
  it('leaves a thrown string unmarked', () => {
    markEscalated('boom');

    expect(isEscalated('boom')).toBe(false);
  });

  it('leaves a thrown number unmarked', () => {
    markEscalated(42);

    expect(isEscalated(42)).toBe(false);
  });

  it('reads an unmarked object as not escalated', () => {
    expect(isEscalated({ message: 'unmarked' })).toBe(false);
    expect(isEscalated(null)).toBe(false);
    expect(isEscalated(undefined)).toBe(false);
  });

  it('marks a frozen object', () => {
    const frozen = Object.freeze({ message: 'frozen' });

    markEscalated(frozen);

    expect(isEscalated(frozen)).toBe(true);
  });

  it('marks a function', () => {
    const thrown = (): void => {};

    markEscalated(thrown);

    expect(isEscalated(thrown)).toBe(true);
  });

  it('keeps a marked TypeError the same object, with no own property added', () => {
    const error = new TypeError('bad input');
    const before = Reflect.ownKeys(error);
    const same = error;

    markEscalated(error);

    expect(isEscalated(error)).toBe(true);
    expect(error).toBe(same);
    expect(Reflect.ownKeys(error)).toStrictEqual(before);
  });
});
