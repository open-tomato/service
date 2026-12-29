import type { MCPContext } from './types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ErrorFormatter, ErrorsConfig, IdentityConfig, TypedClient } from '@open-tomato/service';
import type { LoggerOptions } from '@open-tomato/service-logger';
import type { IncomingMessage } from 'node:http';

import { ErrorsConfigSchema } from '@open-tomato/service';
import { z } from 'zod';

/** Milliseconds each readiness check gets by default; the core runner's default. */
const DEFAULT_CHECK_TIMEOUT_MS = 2_000;
/** Milliseconds a readiness run is shared by default; the core runner's default. */
const DEFAULT_CHECK_CACHE_MS = 5_000;

/** Why `createMCP` refuses `errors.throwOnError: true`. */
export const THROW_ON_ERROR_REFUSAL = 'throwOnError is not available in createMCP: the SDK is the only caller of a tool, so an escalated error would reach no team code, and onError already reports every error';

/**
 * The `errors` part of `MCPConfig`: the core's `ErrorsConfigSchema` with
 * `throwOnError` narrowed to absent or `false`. `true` is refused with
 * {@link THROW_ON_ERROR_REFUSAL}; any other non-`false` value with
 * `errors.throwOnError must be false`.
 */
export const MCPErrorsConfigSchema: z.ZodObject<{
  onError: z.ZodOptional<z.ZodCustom<NonNullable<ErrorsConfig['onError']>, NonNullable<ErrorsConfig['onError']>>>;
  format: z.ZodOptional<z.ZodCustom<ErrorFormatter, ErrorFormatter>>;
  throwOnError: z.ZodOptional<z.ZodLiteral<false>>;
}, z.core.$strip> = ErrorsConfigSchema.extend({
  throwOnError: z.literal(false, {
    error: (issue) => (
      issue.input === true
        ? THROW_ON_ERROR_REFUSAL
        : 'errors.throwOnError must be false'
    ),
  }).optional(),
});

/**
 * Zod schema for validating and defaulting `MCPConfig` input.
 *
 * Fields:
 * - `serviceId` — required non-empty string; used as logger scope and service label
 * - `clients` — array of `TypedClient<unknown>` instances; defaults to `[]`
 * - `setup` — required callback that registers tools/resources/prompts against the `McpServer`
 * - `port` — optional port for the HTTP transport; left unset so `resolvePortConfig` can read `PORT`, then `8080`
 * - `strictPort` — optional; left unset so `resolvePortConfig` can read `PORT_STRICT`, then `false`
 * - `version` — the fallback version `resolveIdentity` takes when no identity source answers one; defaults to `'unknown'`
 * - `identity` — optional `IdentityConfig` (hand-set fields and detectors) passed to the core's `resolveIdentity`
 * - `features` — flags or settings shown in the startup banner; defaults to `{}`
 * - `health.port` — optional port for the health server; left unset so `resolvePortConfig` can read `HEALTH_PORT`, then `3001`
 * - `health.strictPort` — optional; left unset so `resolvePortConfig` can read `HEALTH_PORT_STRICT`, then `false`
 * - `health.path` — URL path for the health check route; defaults to `'/health'`
 * - `health.checkTimeoutMs` — milliseconds each client check gets on `${health.path}/ready`; above 0, defaults to `2000`
 * - `health.checkCacheMs` — milliseconds a ready run is shared with later polls; 0 or more, defaults to `5000`
 * - `logger` — optional `LoggerOptions` forwarded to `@open-tomato/service-logger`; sensible defaults applied when omitted
 * - `errors` — optional {@link MCPErrorsConfigSchema}: `onError` and `format` as functions, `throwOnError` absent or `false`
 * - `authorize` — optional check asked on every HTTP request; anything but a function is refused with
 *   `authorize must be a function`, and it is left absent when not given
 */
export const MCPConfigSchema: z.ZodObject<{
  serviceId: z.ZodString;
  clients: z.ZodDefault<z.ZodArray<z.ZodCustom<TypedClient<unknown>, TypedClient<unknown>>>>;
  setup: z.ZodCustom<
    (server: McpServer, ctx: MCPContext) => void | Promise<void>,
    (server: McpServer, ctx: MCPContext) => void | Promise<void>
  >;
  port: z.ZodOptional<z.ZodNumber>;
  strictPort: z.ZodOptional<z.ZodBoolean>;
  version: z.ZodDefault<z.ZodString>;
  identity: z.ZodOptional<z.ZodCustom<IdentityConfig, IdentityConfig>>;
  features: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>>>;
  health: z.ZodPrefault<z.ZodObject<{
    port: z.ZodOptional<z.ZodNumber>;
    strictPort: z.ZodOptional<z.ZodBoolean>;
    path: z.ZodDefault<z.ZodString>;
    checkTimeoutMs: z.ZodDefault<z.ZodNumber>;
    checkCacheMs: z.ZodDefault<z.ZodNumber>;
  }, z.core.$strip>>;
  logger: z.ZodOptional<z.ZodCustom<LoggerOptions, LoggerOptions>>;
  errors: z.ZodOptional<typeof MCPErrorsConfigSchema>;
  authorize: z.ZodOptional<z.ZodCustom<
    (req: IncomingMessage) => boolean | Promise<boolean>,
    (req: IncomingMessage) => boolean | Promise<boolean>
  >>;
}, z.core.$strip> = z.object({
  serviceId: z.string().min(1),
  clients: z.array(z.custom<TypedClient<unknown>>()).default([]),
  setup: z.custom<(server: McpServer, ctx: MCPContext) => void | Promise<void>>(
    (val) => typeof val === 'function',
  ),
  port: z.number().int()
    .optional(),
  strictPort: z.boolean().optional(),
  version: z.string().min(1)
    .default('unknown'),
  identity: z.custom<IdentityConfig>(
    (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
    { error: 'identity must be an object' },
  ).optional(),
  features: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default(() => ({})),
  health: z.object({
    port: z.number().int()
      .optional(),
    strictPort: z.boolean().optional(),
    path: z.string().default('/health'),
    checkTimeoutMs: z.number().gt(0)
      .default(DEFAULT_CHECK_TIMEOUT_MS),
    checkCacheMs: z.number().min(0)
      .default(DEFAULT_CHECK_CACHE_MS),
  }).prefault({}),
  logger: z.custom<LoggerOptions>().optional(),
  errors: MCPErrorsConfigSchema.optional(),
  authorize: z.custom<(req: IncomingMessage) => boolean | Promise<boolean>>(
    (value) => typeof value === 'function',
    { error: 'authorize must be a function' },
  ).optional(),
});
