import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TIMED_OUT, within } from './within.js';

describe('within', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('answers with what the work resolves to, and leaves no timer behind', async () => {
    await expect(within(Promise.resolve('done'), 1_000)).resolves.toBe('done');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with the work\'s own error, and leaves no timer behind', async () => {
    await expect(within(Promise.reject(new Error('failed')), 1_000)).rejects.toThrow('failed');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers TIMED_OUT once the time is over, though the work goes on', async () => {
    const waiting = within(new Promise<never>(() => undefined), 1_000);

    await vi.advanceTimersByTimeAsync(1_000);

    await expect(waiting).resolves.toBe(TIMED_OUT);
  });
});
