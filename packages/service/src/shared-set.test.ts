import { describe, expect, it, vi } from 'vitest';

import { sharedWeakMap, sharedWeakSet } from './shared-set.js';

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

describe('sharedWeakMap', () => {
  it('gives one map per key', () => {
    const map = sharedWeakMap<object, string>('open-tomato.service.test-c');

    expect(sharedWeakMap<object, string>('open-tomato.service.test-c')).toBe(map);
    expect(sharedWeakMap<object, string>('open-tomato.service.test-d')).not.toBe(map);
  });

  it('gives another copy of the module the same map', async () => {
    vi.resetModules();
    const copy = await import('./shared-set.js');
    const key = {};

    sharedWeakMap<object, string>('open-tomato.service.test-c').set(key, 'kept');

    expect(copy.sharedWeakMap).not.toBe(sharedWeakMap);
    expect(copy.sharedWeakMap<object, string>('open-tomato.service.test-c').get(key)).toBe('kept');
  });
});
