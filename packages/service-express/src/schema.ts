import type { ControlConfig } from './control/types.js';
import type { ServiceContext } from './types.js';
import type { Dependency, ErrorFormatter, IdentityConfig, ServicePlugin } from '@open-tomato/service';
import type { Application } from 'express';

import { ErrorsConfigSchema, RequestLogConfigSchema } from '@open-tomato/service';
import { z } from 'zod';

/** Milliseconds each readiness check gets by default; the core runner's default. */
const DEFAULT_CHECK_TIMEOUT_MS = 2_000;
/** Milliseconds a readiness run is shared by default; the core runner's default. */
const DEFAULT_CHECK_CACHE_MS = 5_000;

/**
 * Zod schema for the configuration accepted by `createService`.
 *
 * All fields with `.default()` are optional at call-time and will be
 * populated with the stated default when omitted.
 */
export const ServiceConfigSchema: z.ZodObject<{
  serviceId: z.ZodString;
  version: z.ZodOptional<z.ZodString>;
  identity: z.ZodOptional<z.ZodCustom<IdentityConfig, IdentityConfig>>;
  register: z.ZodCustom<
    (app: Application, ctx: ServiceContext) => void | Promise<void>,
    (app: Application, ctx: ServiceContext) => void | Promise<void>
  >;
  port: z.ZodOptional<z.ZodNumber>;
  strictPort: z.ZodOptional<z.ZodBoolean>;
  features: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>>>;
  auth: z.ZodOptional<z.ZodObject<{
    introspectUrl: z.ZodString;
    introspectSecret: z.ZodString;
  }, z.core.$strip>>;
  cors: z.ZodOptional<z.ZodObject<{
    origins: z.ZodArray<z.ZodString>;
  }, z.core.$strip>>;
  rateLimit: z.ZodOptional<z.ZodObject<{
    max: z.ZodNumber;
    windowMs: z.ZodNumber;
  }, z.core.$strip>>;
  body: z.ZodOptional<z.ZodObject<{
    limit: z.ZodString;
  }, z.core.$strip>>;
  shutdown: z.ZodOptional<z.ZodObject<{
    drainTimeout: z.ZodNumber;
  }, z.core.$strip>>;
  dependencies: z.ZodDefault<z.ZodCustom<Dependency[], Dependency[]>>;
  clients: z.ZodDefault<z.ZodCustom<Dependency[], Dependency[]>>;
  plugins: z.ZodDefault<z.ZodCustom<
    ServicePlugin<{ app: Application } & ServiceContext>[],
    ServicePlugin<{ app: Application } & ServiceContext>[]
  >>;
  errors: z.ZodOptional<typeof ErrorsConfigSchema>;
  formatError: z.ZodOptional<z.ZodCustom<ErrorFormatter, ErrorFormatter>>;
  control: z.ZodOptional<z.ZodType<ControlConfig>>;
  requestLog: z.ZodOptional<typeof RequestLogConfigSchema>;
  health: z.ZodDefault<z.ZodObject<{
    checkTimeoutMs: z.ZodDefault<z.ZodNumber>;
    checkCacheMs: z.ZodDefault<z.ZodNumber>;
  }, z.core.$strip>>;
}, z.core.$strip> = z.object({
  /** Unique identifier for this service — used in logs and health endpoints. */
  serviceId: z.string(),
  /**
   * The service version, taken for the identity's `version` when no identity
   * source answers one. When omitted, the `package.json` version is read.
   */
  version: z.string().optional(),
  /**
   * Identity fields set by hand and the detectors to run, passed to the
   * core's `resolveIdentity`. See {@link IdentityConfig}.
   */
  identity: z.custom<IdentityConfig>(
    (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
    { error: 'identity must be an object' },
  ).optional(),
  /**
   * Route/middleware registration callback.
   * Receives the Express app and a fully-constructed {@link ServiceContext}.
   * May return a `Promise` — `createService` will await it.
   */
  register: z.custom<(app: Application, ctx: ServiceContext) => void | Promise<void>>(),

  /**
   * TCP port the HTTP server listens on. When omitted, the `PORT`
   * environment variable is read, then 3000; see `resolvePortConfig`.
   */
  port: z.number().optional(),
  /**
   * When `true`, a taken port rejects with `PortInUseError` instead of
   * falling back to a later port. When omitted, the `PORT_STRICT`
   * environment variable is read, then `false`; see `resolvePortConfig`.
   */
  strictPort: z.boolean().optional(),
  /**
   * Feature flags or settings reported in the startup banner, as a record
   * of string, number or boolean values.
   * @default {}
   */
  features: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default(() => ({})),
  /**
   * Session introspection configuration.
   * When provided, `requireAuth` and `optionalAuth` validate sessions against
   * `introspectUrl`, authenticating each introspect call with
   * `introspectSecret`. When omitted, both middleware are no-ops.
   *
   * `introspectSecret` is required *within* this optional block: a config
   * that sets `introspectUrl` but forgets the secret would otherwise boot
   * successfully and then silently 401 every authenticated request forever
   * — this schema rejects that config at boot instead. The secret is a
   * shared credential between this service and the auth service's
   * `/introspect` endpoint, not an end-user token. It comes from the
   * consumer's own environment (e.g. an env var) and must NEVER be
   * hardcoded or committed to `service.config.yaml`.
   *
   * The 32-byte floor mirrors the bar the auth service holds this exact
   * secret to via `requireStrongSecret` (see
   * `services/auth/src/config/secret-env.ts`, `MIN_SECRET_BYTES`) — without
   * it, `.min(1)` let a consumer satisfy the schema with a literal like
   * `"x"`, which made the JSDoc warning above purely advisory. Confirmed
   * against the auth service's own dev default
   * (`DEV_INTROSPECT_SECRET`, 45 bytes) so local development keeps working.
   */
  auth: z.object({ introspectUrl: z.string(), introspectSecret: z.string().min(32) }).optional(),
  /**
   * CORS configuration.
   * When provided, the CORS middleware allows the listed origins.
   * When omitted, cross-origin requests are denied (`origin: false`).
   */
  cors: z.object({ origins: z.array(z.string()) }).optional(),
  /**
   * Rate-limiting configuration applied globally via `express-rate-limit`.
   * When omitted, defaults to 100 requests per 60 s window.
   */
  rateLimit: z.object({ max: z.number(), windowMs: z.number() }).optional(),
  /**
   * Request-body parser configuration.
   * When omitted, defaults to `'1mb'` limit.
   */
  body: z.object({ limit: z.string() }).optional(),
  /**
   * Graceful-shutdown configuration.
   * When omitted, a 10 s drain timeout is used.
   */
  shutdown: z.object({ drainTimeout: z.number() }).optional(),
  /**
   * Managed dependencies started before `register` is called and stopped
   * (in reverse order) when `stop()` is invoked.
   * @default []
   */
  dependencies: z.custom<Dependency[]>().default(() => []),
  /**
   * HTTP clients managed alongside regular dependencies.
   * Accessible via `ServiceContext.clients.get(client)`.
   * @default []
   */
  clients: z.custom<Dependency[]>().default(() => []),
  /**
   * Service plugins applied in array order after middleware and built-in
   * routes but before `register`.
   *
   * Each plugin's `register` method receives `{ app, ...ctx }` — the Express
   * application merged with the full {@link ServiceContext} — so plugins can
   * mount routes and access `ctx.logger`, `ctx.deps`, etc.
   * @default []
   */
  plugins: z.custom<ServicePlugin<{ app: Application } & ServiceContext>[]>().default(() => []),
  /**
   * How errors are reported: the `onError` hook, the `format` formatter and
   * `throwOnError`, validated by the core's `ErrorsConfigSchema`.
   */
  errors: ErrorsConfigSchema.optional(),
  /**
   * Turns anything a route throws into the status and body the error
   * handler answers with. When omitted, the core's `toErrorResponse` is
   * used, which answers `{ code, message, details? }`.
   *
   * The alias of `errors.format`, which wins when both are set; this field
   * goes in the next major.
   */
  formatError: z.custom<ErrorFormatter>((value) => typeof value === 'function', {
    error: 'formatError must be a function',
  }).optional(),
  /**
   * Operator control-plane configuration.
   * When enabled, mounts `/_control/*` routes protected by `secret`.
   * See {@link ControlConfig} for field descriptions.
   */
  control: z.object({ enabled: z.boolean(), secret: z.string() })
    .refine(
      (val) => !val.enabled || val.secret.length > 0,
      { message: 'control.secret must be a non-empty string when the control plane is enabled', path: ['secret'] },
    )
    .optional() as z.ZodOptional<z.ZodType<ControlConfig>>,
  /**
   * Which request headers the entry log line keeps: `allow`, `deny` and
   * `prefixes`, validated by the core's `RequestLogConfigSchema`, which
   * lowercases every name.
   */
  requestLog: RequestLogConfigSchema.optional(),
  /**
   * How the readiness checks run. `checkTimeoutMs` is the milliseconds each
   * check gets before it counts as failed, finite and above 0;
   * `checkCacheMs` is the milliseconds one run's result is shared with
   * later polls, finite and 0 or more. Either field, or the whole block,
   * may be omitted.
   * @default { checkTimeoutMs: 2000, checkCacheMs: 5000 }
   */
  health: z.object({
    checkTimeoutMs: z.number().gt(0)
      .default(DEFAULT_CHECK_TIMEOUT_MS),
    checkCacheMs: z.number().min(0)
      .default(DEFAULT_CHECK_CACHE_MS),
  }).default(() => ({ checkTimeoutMs: DEFAULT_CHECK_TIMEOUT_MS, checkCacheMs: DEFAULT_CHECK_CACHE_MS })),
});

/** Raw (call-time) input shape — all defaulted fields are optional. */
export type ServiceConfig = z.input<typeof ServiceConfigSchema>;
/** Resolved (post-parse) shape — all defaulted fields are present. */
export type ResolvedServiceConfig = z.output<typeof ServiceConfigSchema>;
