import type { ErrorFormatter } from './error-response.js';
import type { IdentityConfig, IdentityDetector } from './identity.js';
import type { ErrorsConfig } from './report-error.js';
import type { RequestLogConfig } from './request-log.js';
import type { DependencyRecord } from './runtime.js';
import type { Dependency } from './types.js';

import { z } from 'zod';

import { RequestLogConfigSchema } from './request-log.js';
import { integerLikeKeyError } from './runtime.js';

/** Whether `value` has the `Dependency` surface the runtime calls. */
function isDependency(value: unknown): value is Dependency {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate['name'] === 'string'
    && typeof candidate['status'] === 'string'
    && typeof candidate['start'] === 'function'
    && typeof candidate['stop'] === 'function';
}

/** Whether `value` is a plain record whose every value is a `Dependency`. */
function isDependencyRecord(value: unknown): value is DependencyRecord {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.values(value).every(isDependency);
}

/**
 * A record of dependencies or clients, defaulting to an empty one. An integer-like key is
 * refused, since JavaScript would start it before every other key.
 */
function dependencyRecord(field: 'dependencies' | 'clients') {
  return z.custom<DependencyRecord>(isDependencyRecord, {
    error: `${field} must be a record of Dependency objects by key; 1.x arrays are no longer accepted`,
  }).superRefine((record, context) => {
    const message = integerLikeKeyError(field, record);
    if (message !== undefined) context.addIssue({ code: 'custom', message });
  })
    .default(() => ({}));
}

/**
 * The `identity` part of the config: optional fields set by hand, and the detectors to run. Each
 * detector is checked only for being a function; `resolveIdentity` runs it.
 */
const IdentityConfigSchema: z.ZodType<IdentityConfig, IdentityConfig> = z.object({
  version: z.string().optional(),
  revision: z.string().optional(),
  deployId: z.string().optional(),
  instanceId: z.string().optional(),
  environment: z.string().optional(),
  detectors: z.array(z.custom<IdentityDetector>(
    (value) => typeof value === 'function',
    { error: 'identity.detectors must hold only detector functions' },
  )).readonly()
    .optional(),
});

/**
 * The `errors` part of the config, as `reportError` takes it. `onError` and
 * `format` are checked only for being functions and come back as the same
 * functions; `throwOnError` must be a boolean. Unknown keys are stripped.
 */
export const ErrorsConfigSchema: z.ZodObject<{
  onError: z.ZodOptional<z.ZodCustom<NonNullable<ErrorsConfig['onError']>, NonNullable<ErrorsConfig['onError']>>>;
  format: z.ZodOptional<z.ZodCustom<ErrorFormatter, ErrorFormatter>>;
  throwOnError: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strip> = z.object({
  onError: z.custom<NonNullable<ErrorsConfig['onError']>>(
    (value) => typeof value === 'function',
    { error: 'errors.onError must be a function' },
  ).optional(),
  format: z.custom<ErrorFormatter>(
    (value) => typeof value === 'function',
    { error: 'errors.format must be a function' },
  ).optional(),
  throwOnError: z.boolean().optional(),
});

/**
 * The control plane's settings: whether it answers at all, and the shared
 * secret a caller sends. The secret must be non-empty while it is enabled.
 */
export const ControlConfigSchema: z.ZodObject<{
  enabled: z.ZodBoolean;
  secret: z.ZodString;
}, z.core.$strip> = z.object({
  enabled: z.boolean(),
  secret: z.string(),
}).refine(
  (value) => !value.enabled || value.secret.length > 0,
  { error: 'control.secret must be a non-empty string when the control plane is enabled', path: ['secret'] },
);

/** The control plane's settings, as {@link ControlConfigSchema} gives them. */
export type ControlConfig = z.output<typeof ControlConfigSchema>;

/**
 * The config every adapter shares, for each to `.extend()` with its own
 * fields.
 *
 * - `serviceId` — required, non-blank
 * - `version` — the service's version, reported by the control status;
 *   defaults to `"unknown"`
 * - `dependencies`, `clients` — records of `Dependency` objects by key, as
 *   `createRuntime` takes them; default to empty. A 1.x array is rejected, and
 *   so is an integer-like key (`"1"`), which JavaScript would start first.
 * - `control` — optional {@link ControlConfigSchema}
 * - `stopTimeoutMs` — optional, 0 or more; `createRuntime` defaults it
 * - `identity` — optional `IdentityConfig` for `resolveIdentity`: fields set by hand and the
 *   detectors to run; a detector that is not a function is rejected
 * - `requestLog` — optional `RequestLogConfig` for `requestHeaderFilter`: the headers a request's
 *   log line keeps; header names are lowercased at parse
 * - `errors` — optional {@link ErrorsConfigSchema}: the `onError` hook, the
 *   `format` formatter and `throwOnError`, as `reportError` takes them
 *
 * @example
 * ```ts
 * const ServiceConfigSchema = BaseServiceConfigSchema.extend({ port: z.number().default(3000) });
 * ```
 */
export const BaseServiceConfigSchema: z.ZodObject<{
  serviceId: z.ZodString;
  version: z.ZodDefault<z.ZodString>;
  dependencies: z.ZodDefault<z.ZodCustom<DependencyRecord, DependencyRecord>>;
  clients: z.ZodDefault<z.ZodCustom<DependencyRecord, DependencyRecord>>;
  control: z.ZodOptional<typeof ControlConfigSchema>;
  stopTimeoutMs: z.ZodOptional<z.ZodNumber>;
  identity: z.ZodOptional<z.ZodType<IdentityConfig, IdentityConfig>>;
  requestLog: z.ZodOptional<z.ZodType<RequestLogConfig, RequestLogConfig>>;
  errors: z.ZodOptional<typeof ErrorsConfigSchema>;
}, z.core.$strip> = z.object({
  serviceId: z.string().refine((value) => value.trim() !== '', { error: 'serviceId must be a non-empty string' }),
  version: z.string().min(1)
    .default('unknown'),
  dependencies: dependencyRecord('dependencies'),
  clients: dependencyRecord('clients'),
  control: ControlConfigSchema.optional(),
  stopTimeoutMs: z.number().nonnegative()
    .optional(),
  identity: IdentityConfigSchema.optional(),
  requestLog: RequestLogConfigSchema.optional(),
  errors: ErrorsConfigSchema.optional(),
});

/** The base config as a caller writes it, defaults optional. */
export type BaseServiceConfig = z.input<typeof BaseServiceConfigSchema>;

/** The base config after parsing, defaults filled in. */
export type ResolvedBaseServiceConfig = z.output<typeof BaseServiceConfigSchema>;
