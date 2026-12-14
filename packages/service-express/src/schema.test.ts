import type { IdentityDetector } from '@open-tomato/service';

import { describe, expect, it } from 'vitest';

import { ServiceConfigSchema } from './schema.js';

const base = { serviceId: 'svc', register: () => {} };

describe('ServiceConfigSchema identity fields', () => {
  it('keeps version and identity through parsing', () => {
    const detector: IdentityDetector = () => ({ revision: 'abc' });
    const identity = { revision: 'r1', environment: 'staging', detectors: [detector] };
    const parsed = ServiceConfigSchema.parse({ ...base, version: '2.3.0', identity });
    expect(parsed.version).toBe('2.3.0');
    expect(parsed.identity).toEqual(identity);
    expect(parsed.identity?.detectors?.[0]).toBe(detector);
  });

  it('leaves both undefined when omitted', () => {
    const parsed = ServiceConfigSchema.parse(base);
    expect(parsed.version).toBeUndefined();
    expect(parsed.identity).toBeUndefined();
  });

  it('rejects a non-string version and a non-object identity', () => {
    expect(ServiceConfigSchema.safeParse({ ...base, version: 2 }).success).toBe(false);
    expect(ServiceConfigSchema.safeParse({ ...base, identity: 'x' }).success).toBe(false);
  });
});
