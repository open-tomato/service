/** Service identity: which code a service runs and which process it is, resolved once at start-up. */
import type { Logger } from './logger.js';

import { readEnv } from './env.js';

/** Every field an identity source can answer, each as a string. */
export interface IdentityFields {
  /** The service version, such as `2.3.0`. */
  readonly version: string;
  /** The commit the service runs, such as a git SHA. */
  readonly revision: string;
  /** The deploy that started the service. */
  readonly deployId: string;
  /** The process, container or pod the service runs as. */
  readonly instanceId: string;
  /** The environment, such as `production` or `staging`. */
  readonly environment: string;
}

/**
 * Who a service is, as {@link resolveIdentity} answers it. It is frozen.
 *
 * `version` and `instanceId` are always set; the rest are set only when a source answered them.
 */
export interface ServiceIdentity {
  /** The service version; `unknown` when no source and no fallback answered. */
  readonly version: string;
  /** The commit the service runs. */
  readonly revision?: string;
  /** The deploy that started the service. */
  readonly deployId?: string;
  /** The instance the service runs as; a new random id on every start when no source answered. */
  readonly instanceId: string;
  /** The environment the service runs in. */
  readonly environment?: string;
}

/**
 * A source of identity fields: it reads what it needs through `env` and answers some fields, or
 * `undefined` when it does not apply. It may be async.
 *
 * @param env - The environment reader {@link resolveIdentity} was given.
 * @returns The fields it found, or `undefined`.
 */
export type IdentityDetector = (env: (name: string) => string | undefined) =>
  | Partial<IdentityFields>
  | undefined
  | Promise<Partial<IdentityFields> | undefined>;

/**
 * The `identity` part of a service's config: fields set by hand, which win over every other
 * source, and the detectors to run, in the order their answers are merged.
 */
export interface IdentityConfig extends Partial<IdentityFields> {
  /** The detectors to run; an earlier one's answer wins over a later one's. */
  readonly detectors?: readonly IdentityDetector[];
}

/** What {@link resolveIdentity} needs. */
export interface ResolveIdentityOptions {
  /** The `identity` part of the config. */
  readonly config?: IdentityConfig;
  /** The version taken when no source answers one, such as the config's top-level `version`. */
  readonly fallbackVersion?: string;
  /** Where the `warn` line of a skipped detector goes. */
  readonly logger: Logger;
  /** Reads an environment variable, and is the reader each detector gets. Defaults to `readEnv`. */
  readonly env?: (name: string) => string | undefined;
  /** Makes the fallback `instanceId`. Defaults to `crypto.randomUUID`. */
  readonly randomId?: () => string;
  /** How long each detector may take, in milliseconds. Defaults to 2000. */
  readonly detectorTimeoutMs?: number;
}

/** The fields of an identity, in the order they are resolved and written. */
const FIELDS: readonly (keyof IdentityFields)[] = ['version', 'revision', 'deployId', 'instanceId', 'environment'];

/** The stack's own variables for each field, read before the detectors, first one first. */
const FIELD_VARIABLES: Readonly<Record<keyof IdentityFields, readonly string[]>> = {
  version: ['SERVICE_VERSION'],
  revision: ['SERVICE_REVISION'],
  deployId: ['DEPLOY_ID'],
  instanceId: ['INSTANCE_ID'],
  environment: ['SERVICE_ENV'],
};

/**
 * The variables for each field read after the detectors, first one first: `NODE_ENV` for
 * `environment`, which a platform such as Vercel sets to `production` even for a preview.
 */
const LATE_VARIABLES: Readonly<Record<keyof IdentityFields, readonly string[]>> = {
  version: [],
  revision: [],
  deployId: [],
  instanceId: [],
  environment: ['NODE_ENV'],
};

/** The version kept when nothing answers one. */
const UNKNOWN_VERSION = 'unknown';

/** How long a detector may take by default, in milliseconds. */
const DEFAULT_DETECTOR_TIMEOUT_MS = 2000;

type DetectorOutcome =
  | { readonly kind: 'answered'; readonly value: unknown }
  | { readonly kind: 'timedOut' }
  | { readonly kind: 'failed'; readonly error: unknown };

/** The trimmed value when it is a string that is not empty after trimming, else `undefined`. */
function answer(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === ''
    ? undefined
    : trimmed;
}

/** The name a `warn` line gives a detector: its function name, else `detector <index>`. */
function detectorName(detector: IdentityDetector, index: number): string {
  return detector.name === ''
    ? `detector ${index}`
    : detector.name;
}

/** Runs `detector` against a timer, so one that never answers cannot hold up the start. */
async function runWithin(
  detector: IdentityDetector,
  env: (name: string) => string | undefined,
  timeoutMs: number,
): Promise<DetectorOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DetectorOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timedOut' }), timeoutMs);
  });
  const running = new Promise<unknown>((resolve) => {
    resolve(detector(env));
  }).then(
    (value): DetectorOutcome => ({ kind: 'answered', value }),
    (error: unknown): DetectorOutcome => ({ kind: 'failed', error }),
  );
  try {
    return await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The fields of a detector's answer that are answers; anything that is not an object answers none. */
function answeredFields(value: unknown): Partial<Record<keyof IdentityFields, string>> {
  if (typeof value !== 'object' || value === null) return {};
  const record = value as Partial<Record<keyof IdentityFields, unknown>>;
  const fields: Partial<Record<keyof IdentityFields, string>> = {};
  for (const field of FIELDS) {
    const kept = answer(record[field]);
    if (kept !== undefined) fields[field] = kept;
  }
  return fields;
}

/**
 * Starts every detector at once, each against its own limit, and answers their fields in list
 * order. A detector that throws, rejects or runs out of time is skipped with one `warn` line.
 */
async function runDetectors(
  detectors: readonly IdentityDetector[],
  env: (name: string) => string | undefined,
  timeoutMs: number,
  logger: Logger,
): Promise<readonly Partial<Record<keyof IdentityFields, string>>[]> {
  return Promise.all(detectors.map(async (detector, index) => {
    const outcome = await runWithin(detector, env, timeoutMs);
    if (outcome.kind === 'answered') return answeredFields(outcome.value);
    const name = detectorName(detector, index);
    if (outcome.kind === 'timedOut') {
      logger.warn({ detector: name, timeoutMs }, `identity detector ${name} timed out; skipped`);
    } else {
      logger.warn({ detector: name, err: outcome.error }, `identity detector ${name} failed; skipped`);
    }
    return {};
  }));
}

/**
 * Resolves the service's identity, once, at start-up.
 *
 * Per field, the first answer wins: `config`, then the stack's variable (`SERVICE_VERSION`,
 * `SERVICE_REVISION`, `DEPLOY_ID`, `INSTANCE_ID`, `SERVICE_ENV`), then the detectors in list
 * order, then `NODE_ENV` for `environment` only, then the fallback: `fallbackVersion` or
 * `unknown` for `version`, `randomId()` for `instanceId`. A value answers only when it is a string
 * that is not empty after trimming, and it is kept trimmed. Every detector starts at once and has
 * its own limit; one that throws, rejects or runs out of time is skipped with one `warn` line
 * naming it, its function name or else `detector <index>`, counted from 0.
 *
 * @param options - The config, the fallback version, the logger and the test seams.
 * @returns The identity, frozen.
 * @throws {RangeError} If `detectorTimeoutMs` is not a positive finite number.
 *
 * @example
 * ```ts
 * import { createConsoleLogger, resolveIdentity } from '@open-tomato/service';
 *
 * const identity = await resolveIdentity({
 *   config: { detectors: [async () => ({ deployId: 'deploy-42' })] },
 *   fallbackVersion: '2.3.0',
 *   logger: createConsoleLogger('orders'),
 * });
 * identity.instanceId; // a UUID, unless INSTANCE_ID is set
 * ```
 */
export async function resolveIdentity(options: ResolveIdentityOptions): Promise<ServiceIdentity> {
  const env = options.env ?? readEnv;
  const timeoutMs = options.detectorTimeoutMs ?? DEFAULT_DETECTOR_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`detectorTimeoutMs must be a positive finite number, got ${timeoutMs}`);
  }
  const config = options.config ?? {};
  const detected = await runDetectors(config.detectors ?? [], env, timeoutMs, options.logger);

  const randomId = options.randomId ?? (() => crypto.randomUUID());
  const fallback: Readonly<Partial<Record<keyof IdentityFields, () => string>>> = {
    version: () => answer(options.fallbackVersion) ?? UNKNOWN_VERSION,
    instanceId: randomId,
  };

  const resolved: Partial<Record<keyof IdentityFields, string>> = {};
  for (const field of FIELDS) {
    const early = FIELD_VARIABLES[field].map((name) => answer(env(name)));
    const late = LATE_VARIABLES[field].map((name) => answer(env(name)));
    const candidates = [answer(config[field]), ...early, ...detected.map((fields) => fields[field]), ...late];
    const kept = candidates.find((candidate) => candidate !== undefined) ?? fallback[field]?.();
    if (kept !== undefined) resolved[field] = kept;
  }
  return Object.freeze(resolved as ServiceIdentity);
}
