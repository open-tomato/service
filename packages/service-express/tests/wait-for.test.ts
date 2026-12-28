import { describe, expect, it } from 'vitest';

import { waitFor } from './wait-for.js';

describe('waitFor', () => {
  it('resolves once an assertion that threw at first passes', async () => {
    let ready = false;
    let attempts = 0;
    setTimeout(() => {
      ready = true;
    }, 100);

    await waitFor(() => {
      attempts += 1;
      expect(ready).toBe(true);
    });

    expect(ready).toBe(true);
    expect(attempts).toBeGreaterThan(1);
  });

  it('rethrows the last error of an assertion that never passes, at the deadline', async () => {
    const thrown: Error[] = [];
    const started = performance.now();

    const caught: unknown = await waitFor(() => {
      const error = new Error(`attempt ${thrown.length + 1}`);
      thrown.push(error);
      throw error;
    }).catch((error: unknown) => error);

    expect(performance.now() - started).toBeGreaterThanOrEqual(1000);
    expect(thrown.length).toBeGreaterThan(1);
    expect(caught).toBe(thrown.at(-1));
  });
});
