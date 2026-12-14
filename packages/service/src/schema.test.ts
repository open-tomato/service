import type { ErrorFormatter } from './error-response.js';
import type { IdentityConfig, IdentityDetector } from './identity.js';
import type { ErrorsConfig } from './report-error.js';
import type { DependencyRecord } from './runtime.js';
import type { BaseServiceConfig, ResolvedBaseServiceConfig } from './schema.js';

import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import { createDependency } from './dependency.js';
import { toErrorResponse } from './error-response.js';
import { BaseServiceConfigSchema } from './schema.js';

/** The issue messages of a failed parse, by dotted path. */
function issues(input: unknown): Record<string, string> {
  const result = BaseServiceConfigSchema.safeParse(input);
  if (result.success) return {};
  return Object.fromEntries(result.error.issues.map((issue) => [issue.path.join('.'), issue.message]));
}

describe('BaseServiceConfigSchema', () => {
  it('fills the defaults for a bare serviceId', () => {
    expect(BaseServiceConfigSchema.parse({ serviceId: 'orders' })).toEqual({
      serviceId: 'orders',
      version: 'unknown',
      dependencies: {},
      clients: {},
    });
  });

  it('keeps the records, version, control and stop timeout it is given', () => {
    const db = createDependency({ name: 'db' });
    const input = {
      serviceId: 'orders',
      version: '2.0.0',
      dependencies: { db },
      clients: {},
      control: { enabled: true, secret: 'configured-secret' },
      stopTimeoutMs: 500,
    };

    const parsed = BaseServiceConfigSchema.parse(input);

    expect(parsed).toEqual(input);
    expect(parsed.dependencies['db']).toBe(db);
  });

  it.each(['', '   '])('rejects the blank serviceId %j', (serviceId) => {
    expect(issues({ serviceId })).toHaveProperty('serviceId');
  });

  it('rejects an empty version', () => {
    expect(issues({ serviceId: 'orders', version: '' })).toHaveProperty('version');
  });

  it('rejects a 1.x dependencies array, saying records replaced it', () => {
    expect(issues({ serviceId: 'orders', dependencies: [createDependency({ name: 'db' })] })).toEqual({
      dependencies: 'dependencies must be a record of Dependency objects by key; 1.x arrays are no longer accepted',
    });
  });

  it('rejects a record holding something other than a Dependency', () => {
    expect(issues({ serviceId: 'orders', clients: { inventory: { name: 'inventory' } } })).toEqual({
      clients: 'clients must be a record of Dependency objects by key; 1.x arrays are no longer accepted',
    });
  });

  it.each(['dependencies', 'clients'])('rejects the integer-like key 1 in %s, naming it', (field) => {
    const record = { db: createDependency({ name: 'db' }), 1: createDependency({ name: 'cache' }) };

    expect(issues({ serviceId: 'orders', [field]: record })).toEqual({
      [field]: `${field} key "1" is integer-like, and JavaScript would start it before every other key; use a key that is not a whole number`,
    });
  });

  it.each(['01', '1.5', '-1', 'db1'])('accepts the key %j, which JavaScript keeps in written order', (key) => {
    const record = { db: createDependency({ name: 'db' }), [key]: createDependency({ name: 'cache' }) };

    expect(BaseServiceConfigSchema.safeParse({ serviceId: 'orders', dependencies: record }).success).toBe(true);
  });

  it('rejects an enabled control plane with an empty secret', () => {
    expect(issues({ serviceId: 'orders', control: { enabled: true, secret: '' } })).toEqual({
      'control.secret': 'control.secret must be a non-empty string when the control plane is enabled',
    });
  });

  it('accepts a disabled control plane with an empty secret', () => {
    expect(issues({ serviceId: 'orders', control: { enabled: false, secret: '' } })).toEqual({});
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects the stop timeout %d', (stopTimeoutMs) => {
    expect(issues({ serviceId: 'orders', stopTimeoutMs })).toHaveProperty('stopTimeoutMs');
  });

  it('extends into an adapter schema', () => {
    const AdapterSchema = BaseServiceConfigSchema.extend({ port: z.number().default(3000) });

    expect(AdapterSchema.parse({ serviceId: 'orders' })).toMatchObject({ serviceId: 'orders', port: 3000, version: 'unknown' });
  });

  it('keeps the identity fields and the detectors themselves, in order', () => {
    const vercel: IdentityDetector = () => ({ revision: 'abc123' });
    const custom: IdentityDetector = async () => ({ deployId: 'deploy-7' });
    const identity = { version: '2.3.0', environment: 'staging', detectors: [vercel, custom] };

    const parsed = BaseServiceConfigSchema.parse({ serviceId: 'orders', identity });

    expect(parsed.identity).toEqual(identity);
    expect(parsed.identity?.detectors?.[0]).toBe(vercel);
    expect(parsed.identity?.detectors?.[1]).toBe(custom);
  });

  it('leaves requestLog out when it is not given', () => {
    expect(BaseServiceConfigSchema.parse({ serviceId: 'orders' })).not.toHaveProperty('requestLog');
  });

  it('keeps requestLog, its header names lowercased', () => {
    const parsed = BaseServiceConfigSchema.parse({
      serviceId: 'orders',
      requestLog: { headers: { allow: ['User-Agent'] } },
    });

    expect(parsed.requestLog).toEqual({ headers: { allow: ['user-agent'] } });
  });

  it('leaves identity out when it is not given', () => {
    expect(BaseServiceConfigSchema.parse({ serviceId: 'orders' })).not.toHaveProperty('identity');
  });

  it.each([['a string', 'vercel'], ['an object', { revision: 'abc123' }], ['null', null]])(
    'rejects a detector that is %s, naming its index',
    (_label, detector) => {
      expect(issues({ serviceId: 'orders', identity: { detectors: [() => undefined, detector] } })).toEqual({
        'identity.detectors.1': 'identity.detectors must hold only detector functions',
      });
    },
  );

  it('rejects an identity field that is not a string', () => {
    expect(issues({ serviceId: 'orders', identity: { revision: 42 } })).toHaveProperty(['identity.revision']);
  });

  it('rejects an errors.onError that is not a function', () => {
    expect(issues({ serviceId: 'orders', errors: { onError: 'log it' } })).toEqual({
      'errors.onError': 'errors.onError must be a function',
    });
  });

  it('rejects an errors.format that is not a function', () => {
    expect(issues({ serviceId: 'orders', errors: { format: { status: 500 } } })).toEqual({
      'errors.format': 'errors.format must be a function',
    });
  });

  it('rejects an errors.throwOnError that is not a boolean', () => {
    expect(issues({ serviceId: 'orders', errors: { throwOnError: 'yes' } })).toHaveProperty(['errors.throwOnError']);
  });

  it('leaves errors out when it is not given', () => {
    expect(BaseServiceConfigSchema.parse({ serviceId: 'orders' })).not.toHaveProperty('errors');
  });

  it('keeps errors, reading the same onError and format functions back', () => {
    const onError: NonNullable<ErrorsConfig['onError']> = () => undefined;
    const format: ErrorFormatter = (error) => toErrorResponse(error);

    const parsed = BaseServiceConfigSchema.parse({
      serviceId: 'orders',
      errors: { onError, format, throwOnError: true },
    });

    expect(parsed.errors).toEqual({ onError, format, throwOnError: true });
    expect(parsed.errors?.onError).toBe(onError);
    expect(parsed.errors?.format).toBe(format);
  });

  it('types errors as assignable to ErrorsConfig', () => {
    expectTypeOf<NonNullable<ResolvedBaseServiceConfig['errors']>>().toExtend<ErrorsConfig>();
    expectTypeOf<NonNullable<BaseServiceConfig['errors']>>().toExtend<ErrorsConfig>();
  });

  it('types identity as an optional IdentityConfig on input and output', () => {
    expectTypeOf<BaseServiceConfig['identity']>().toEqualTypeOf<IdentityConfig | undefined>();
    expectTypeOf<ResolvedBaseServiceConfig['identity']>().toEqualTypeOf<IdentityConfig | undefined>();
  });

  it('types the records as DependencyRecord, optional on input and filled on output', () => {
    expectTypeOf<ResolvedBaseServiceConfig['dependencies']>().toEqualTypeOf<DependencyRecord>();
    expectTypeOf<BaseServiceConfig['clients']>().toEqualTypeOf<DependencyRecord | undefined>();
  });
});
