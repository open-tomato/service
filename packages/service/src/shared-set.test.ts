import { describe, expect, it, vi } from 'vitest';

import { sharedWeakSet } from './shared-set.js';

describe('sharedWeakSet', () => {
  it('gives one set per key', () => {
    const set = sharedWeakSet('open-tomato.service.test-a');

    expect(sharedWeakSet('open-tomato.service.test-a')).toBe(set);
    expect(sharedWeakSet('open-tomato.service.test-b')).not.toBe(set);
  });

  it('gives another copy of the module the same set', async () => {
    vi.resetModules();
    const copy = await import('./shared-set.js');

    expect(copy.sharedWeakSet).not.toBe(sharedWeakSet);
    expect(copy.sharedWeakSet('open-tomato.service.test-a')).toBe(sharedWeakSet('open-tomato.service.test-a'));
  });
});
