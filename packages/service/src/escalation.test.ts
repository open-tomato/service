import { describe, expect, it, vi } from 'vitest';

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

/** One loaded copy of the core, as a bundler such as Next.js makes one per entry. */
type CoreCopy = typeof import('./escalation.js') & Pick<typeof import('./errors.js'), 'NotFoundError'>;

/** Loads the core's modules afresh, sharing none with an earlier copy. */
async function loadCopy(): Promise<CoreCopy> {
  vi.resetModules();
  const { NotFoundError } = await import('./errors.js');
  return { ...await import('./escalation.js'), NotFoundError };
}

describe('across two module copies of the core', () => {
  it('reads an error as escalated when another copy marked it', async () => {
    const marker = await loadCopy();
    const reader = await loadCopy();
    const error = new TypeError('bad input');

    marker.markEscalated(error);

    expect(marker.isEscalated).not.toBe(reader.isEscalated);
    expect(reader.isEscalated(error)).toBe(true);
    expect(reader.isEscalated(new TypeError('bad input'))).toBe(false);
  });

  it('reads escalated on an AppError when another copy marked it', async () => {
    const marker = await loadCopy();
    const maker = await loadCopy();
    const error = new maker.NotFoundError('no such quote');

    marker.markEscalated(error);

    expect(error.escalated).toBe(true);
  });
});
