import type { ResolvedServiceConfig, ServiceConfig } from './schema.js';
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

describe('ServiceConfigSchema health field', () => {
  it('resolves both defaults when health is omitted', () => {
    const parsed = ServiceConfigSchema.parse(base);
    expect(parsed.health).toEqual({ checkTimeoutMs: 2_000, checkCacheMs: 5_000 });
  });

  it('fills the field left out of a partial health block', () => {
    expect(ServiceConfigSchema.parse({ ...base, health: { checkTimeoutMs: 50 } }).health)
      .toEqual({ checkTimeoutMs: 50, checkCacheMs: 5_000 });
    expect(ServiceConfigSchema.parse({ ...base, health: { checkCacheMs: 0 } }).health)
      .toEqual({ checkTimeoutMs: 2_000, checkCacheMs: 0 });
  });

  it('keeps both values when set', () => {
    const parsed = ServiceConfigSchema.parse({ ...base, health: { checkTimeoutMs: 750, checkCacheMs: 1_500 } });
    expect(parsed.health).toEqual({ checkTimeoutMs: 750, checkCacheMs: 1_500 });
  });

  it('refuses a checkTimeoutMs that is 0, negative, infinite or not a number', () => {
    for (const checkTimeoutMs of [0, -1, Number.POSITIVE_INFINITY, Number.NaN, '2000']) {
      expect(ServiceConfigSchema.safeParse({ ...base, health: { checkTimeoutMs } }).success).toBe(false);
    }
  });

  it('refuses a checkCacheMs that is negative, infinite or not a number', () => {
    for (const checkCacheMs of [-1, Number.POSITIVE_INFINITY, Number.NaN, '5000']) {
      expect(ServiceConfigSchema.safeParse({ ...base, health: { checkCacheMs } }).success).toBe(false);
    }
  });

  it('refuses a health that is not an object', () => {
    expect(ServiceConfigSchema.safeParse({ ...base, health: 2_000 }).success).toBe(false);
  });

  it('types the resolved health fields as numbers, and the input fields as optional', () => {
    const parsed: ResolvedServiceConfig = ServiceConfigSchema.parse(base);
    const timeout: number = parsed.health.checkTimeoutMs;
    const cache: number = parsed.health.checkCacheMs;
    const input: ServiceConfig = { ...base, health: {} };
    expect([timeout, cache, input.health]).toEqual([2_000, 5_000, {}]);
    // @ts-expect-error checkTimeoutMs is a number
    const wrong: ServiceConfig = { ...base, health: { checkTimeoutMs: '1' } };
    expect(wrong).toBeDefined();
  });
});
