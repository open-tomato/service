/** What a request's log line keeps of its headers. */

import { z } from 'zod';

import { REDACTED } from './log-filter.js';

/** The headers kept when no `allow` list is given. */
export const DEFAULT_REQUEST_HEADER_ALLOW: readonly string[] = Object.freeze([
  'user-agent',
  'content-type',
  'content-length',
  'accept',
]);

/**
 * The credential headers always hidden, whatever the lists say: each one present is kept as a key
 * with the value {@link REDACTED}.
 */
export const CREDENTIAL_HEADERS: readonly string[] = Object.freeze([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);

/**
 * The `requestLog` part of the config. Header names are lowercased at parse.
 *
 * - `headers.allow`: the headers kept by name; defaults to {@link DEFAULT_REQUEST_HEADER_ALLOW}
 * - `headers.deny`: the headers dropped by name; wins over `allow` and `prefixes`
 * - `headers.prefixes`: a header whose name starts with one of these is kept
 */
export interface RequestLogConfig {
  headers?: {
    allow?: string[];
    deny?: string[];
    prefixes?: string[];
  };
}

/** A list of header names, lowercased. */
const headerNames = z.array(z.string().transform((name) => name.toLowerCase())).optional();

/** Parses a {@link RequestLogConfig}, lowercasing every header name it carries. */
export const RequestLogConfigSchema: z.ZodType<RequestLogConfig, RequestLogConfig> = z.object({
  headers: z.object({
    allow: headerNames,
    deny: headerNames,
    prefixes: headerNames,
  }).optional(),
});

/**
 * Builds the function that picks what a request's log line keeps of its headers.
 *
 * A credential header in {@link CREDENTIAL_HEADERS} is kept with the value {@link REDACTED}. Any
 * other header is dropped when `deny` names it, kept when `allow` names it or its name starts with
 * one of `prefixes`, and dropped otherwise. Names are matched without regard to case and come out
 * lowercased. The returned function never changes its input.
 *
 * @param config - the parsed `requestLog` config; with none, only the default allow list applies
 * @returns a function from a header record to the record a log line carries
 *
 * @example
 * ```ts
 * const filter = requestHeaderFilter({ headers: { prefixes: ['x-tenant-'] } });
 * filter({ 'User-Agent': 'curl/8', Authorization: 'Bearer fake-token-abcd', 'X-Tenant-Id': 'acme' });
 * // { 'user-agent': 'curl/8', authorization: '[redacted]', 'x-tenant-id': 'acme' }
 * ```
 */
export function requestHeaderFilter(
  config?: RequestLogConfig,
): (headers: Readonly<Record<string, unknown>>) => Record<string, unknown> {
  const lower = (names: readonly string[] | undefined) => names?.map((name) => name.toLowerCase());
  const allow = new Set(lower(config?.headers?.allow) ?? DEFAULT_REQUEST_HEADER_ALLOW);
  const deny = new Set(lower(config?.headers?.deny) ?? []);
  const prefixes = lower(config?.headers?.prefixes) ?? [];
  const credentials = new Set(CREDENTIAL_HEADERS);

  return (headers) => {
    const kept: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      if (credentials.has(key)) {
        kept[key] = REDACTED;
      } else if (deny.has(key)) {
        continue;
      } else if (allow.has(key) || prefixes.some((prefix) => key.startsWith(prefix))) {
        kept[key] = value;
      }
    }
    return kept;
  };
}
