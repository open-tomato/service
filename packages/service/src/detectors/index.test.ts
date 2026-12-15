import { describe, expect, it } from 'vitest';

import { gitDetector } from './git.js';
import { kubernetes } from './kubernetes.js';
import { vercel } from './vercel.js';

import * as detectors from './index.js';

describe('detectors entry', () => {
  it('exports the three shipped detectors and nothing else', () => {
    expect(Object.keys(detectors).sort()).toEqual(['gitDetector', 'kubernetes', 'vercel']);
    expect(detectors.gitDetector).toBe(gitDetector);
    expect(detectors.kubernetes).toBe(kubernetes);
    expect(detectors.vercel).toBe(vercel);
  });
});
