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

describe('ServiceConfigSchema errors field', () => {
  it('refuses a non-function errors.onError', () => {
    expect(ServiceConfigSchema.safeParse({ ...base, errors: { onError: 'x' } }).success).toBe(false);
  });

  it('refuses a non-boolean errors.throwOnError', () => {
    expect(ServiceConfigSchema.safeParse({ ...base, errors: { throwOnError: 'yes' } }).success).toBe(false);
  });

  it('keeps errors.onError as the same function', () => {
    const onError = (): void => {};
    const parsed = ServiceConfigSchema.parse({ ...base, errors: { onError } });
    expect(parsed.errors?.onError).toBe(onError);
  });
});

describe('ServiceConfigSchema requestLog field', () => {
  it('refuses a requestLog.headers.allow that is not an array of strings', () => {
    expect(ServiceConfigSchema.safeParse({ ...base, requestLog: { headers: { allow: 'user-agent' } } }).success).toBe(false);
    expect(ServiceConfigSchema.safeParse({ ...base, requestLog: { headers: { allow: [1] } } }).success).toBe(false);
  });

  it('keeps allow, deny and prefixes, lowercased', () => {
    const parsed = ServiceConfigSchema.parse({
      ...base,
      requestLog: { headers: { allow: ['Authorization'], deny: ['X-Internal'], prefixes: ['X-Orders-'] } },
    });
    expect(parsed.requestLog).toEqual({
      headers: { allow: ['authorization'], deny: ['x-internal'], prefixes: ['x-orders-'] },
    });
  });
});
