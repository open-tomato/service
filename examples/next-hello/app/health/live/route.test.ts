import { describe, expect, it, vi } from 'vitest';

import { dynamic, GET } from './route';

/** Counts each read of the holder: the live route must make none. */
const holder = vi.hoisted(() => ({
  getRuntime: vi.fn(() => {
    throw new Error('the live route read the runtime');
  }),
}));

vi.mock('../../../src/service/runtime', () => holder);

describe('GET /health/live', () => {
  it('answers 200 { live: true }, uncached, without reading the runtime', async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ live: true });
    expect(holder.getRuntime).not.toHaveBeenCalled();
  });

  it('opts out of static rendering, so the answer always comes from the process', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
