import type { HealthCheck } from './health-check.js';
import type { HealthEntry, HealthReport } from './health.js';
import type { Logger } from './logger.js';
import type { Dependency, DependencyStatus } from './types.js';

import { createHealthCheck, DEFAULT_CHECK_CACHE_MS, DEFAULT_CHECK_TIMEOUT_MS } from './health-check.js';
import { aggregateHealth } from './health.js';
import { createConsoleLogger } from './logger.js';

/** Per-dependency stop timeout by default: the Express adapter's drain default. */
const DEFAULT_STOP_TIMEOUT_MS = 10_000;

/**
 * Where a runtime is in its lifecycle.
 *
 * - `"idle"` — never started, or the last start failed and was rolled back
 * - `"starting"` — starting its dependencies, then its clients
 * - `"running"` — every dependency and client started
 * - `"stopping"` — stopping them, in reverse
 * - `"stopped"` — stopped; {@link Runtime.ensureStarted} starts it again
 */
export type RuntimeState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped';

/** A record of dependencies or clients, keyed by how the service reaches them. */
export type DependencyRecord = Readonly<Record<string, Dependency>>;

/** How {@link Runtime.checkHealth} runs the checks. */
export interface RuntimeHealthOptions {
  /**
   * Milliseconds each check, and a start retried by the poll, gets before
   * it counts as failed; finite and above 0. Default 2 000.
   */
  readonly checkTimeoutMs?: number;
  /**
   * Milliseconds a poll's checks are shared with later polls, and the
   * least time between two start retries; finite, 0 or more. Default 5 000.
   */
  readonly checkCacheMs?: number;
}

/** Options for {@link createRuntime}. */
export interface RuntimeOptions<D extends DependencyRecord, C extends DependencyRecord> {
  /** The service's identifier; non-empty. Names the default logger. */
  readonly serviceId: string;
  /** Dependencies, started in key order before the clients. */
  readonly dependencies?: D;
  /** Clients, such as those from `createHttpClient`, started after the dependencies. */
  readonly clients?: C;
  /** Where the runtime logs; defaults to `createConsoleLogger(serviceId)`. */
  readonly logger?: Logger;
  /**
   * Milliseconds each dependency's `stop()` gets before it is reported as
   * timed out, and how long a stop waits for a start in progress; default 10 000.
   */
  readonly stopTimeoutMs?: number;
  /** The checks' timeout and cache window; see {@link RuntimeHealthOptions}. */
  readonly health?: RuntimeHealthOptions;
}

/** What {@link Runtime.stop} did, by dependency name, in stop order. */
export interface StopResult {
  /** Stopped within the timeout. */
  readonly stopped: readonly string[];
  /** Their `stop()` rejected. */
  readonly failed: readonly string[];
  /**
   * Their `stop()` outlasted the timeout, and may still settle later; or
   * the `start()` this stop waited for did, and is closed if it succeeds.
   */
  readonly timedOut: readonly string[];
}

/** A service's dependencies and clients, started and stopped as one. */
export interface Runtime<D extends DependencyRecord, C extends DependencyRecord> {
  /** The service's identifier. */
  readonly serviceId: string;
  /** The dependencies, by key, with their own types. */
  readonly deps: D;
  /** The clients, by key, with their own types. */
  readonly clients: C;
  /** The logger the runtime writes through. */
  readonly logger: Logger;
  /** The current lifecycle state. */
  readonly state: RuntimeState;
  /**
   * Starts every dependency, then every client, in key order, once: calls
   * made while a start is in progress share it, and a call once running
   * resolves at once. When one fails, those already started are stopped in
   * reverse, the call rejects with that error, and the next call tries again.
   * A dependency that a control restart brought up meanwhile counts as started.
   *
   * @throws The failing dependency's error; or an `Error` while stopping,
   *   when a stop gives up on this start, or while the `start()` an earlier
   *   stop gave up on has not settled and been closed.
   */
  ensureStarted(): Promise<void>;
  /**
   * Stops the clients, then the dependencies, in reverse start order. Waits
   * for a start in progress first, but gives up on it after
   * `stopTimeoutMs`; does nothing when never started or already stopped.
   * After a failed start it ends the health poll's retries,
   * until the next `ensureStarted()`, and stops a dependency restarted
   * since. Never rejects: a failed or slow stop is reported, and the rest
   * still stop.
   */
  stop(): Promise<StopResult>;
  /**
   * The health report over each dependency's and client's own status; see
   * `aggregateHealth`. Runs no check, so a check's verdict never reaches it.
   * A client counts towards `ready` only when its `required` is `true`.
   */
  health(): HealthReport;
  /**
   * The readiness report: while running, runs every check (shared with
   * concurrent calls and cached for `checkCacheMs`) and answers with a
   * failing entry read as `error`. While `idle` after a failed start,
   * retries `ensureStarted()` at most once per cache window first. After a
   * failed start it is not ready until a start succeeds, and an entry whose
   * start is being retried reads `error`. In every other state it answers
   * {@link Runtime.health}. Never rejects.
   */
  checkHealth(): Promise<HealthReport>;
}

type StopOutcome =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'timedOut' }
  | { readonly kind: 'failed'; readonly error: unknown };

/** A start that a stop gave up on: what had started by then, and the entry whose `start()` still hangs. */
interface AbandonedStart {
  readonly started: readonly Dependency[];
  readonly hanging: Dependency;
  /** The hanging `start()` itself. */
  readonly work: Promise<void>;
}

type StartOutcome =
  | { readonly kind: 'started' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | ({ readonly kind: 'abandoned' } & AbandonedStart);

/** What {@link startAll} needs from the runtime. */
interface StartAllOptions {
  /** Whether an entry already runs, and so counts as started without a `start()`. */
  readonly isStarted: (entry: Dependency) => boolean;
  /** Resolves when a stop gives up on this start. */
  readonly givenUp: Promise<void>;
  /** Milliseconds each `stop()` of a rollback gets. */
  readonly stopTimeoutMs: number;
  readonly logger: Logger;
}

const NOT_STOPPED: StopResult = { stopped: [], failed: [], timedOut: [] };

const STARTED_STATES: ReadonlySet<RuntimeState> = new Set(['running', 'stopping', 'stopped']);

const STOPPING_STATES: ReadonlySet<RuntimeState> = new Set(['stopping', 'stopped']);

/** The statuses in which a dependency holds what its `start()` opened. */
const OPEN_STATUSES: ReadonlySet<DependencyStatus> = new Set(['running', 'degraded', 'paused']);

const RETRY_TIMED_OUT = Symbol('start retry timed out');

/**
 * Settles with `work` or, after `timeoutMs`, with {@link RETRY_TIMED_OUT};
 * `work` keeps running either way.
 */
async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T | typeof RETRY_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof RETRY_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(RETRY_TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `entry.stop()` against a timer, so one hung dependency cannot hold
 * up the rest.
 */
async function stopWithin(entry: Dependency, timeoutMs: number): Promise<StopOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<StopOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timedOut' }), timeoutMs);
  });
  const stopping = entry.stop().then(
    (): StopOutcome => ({ kind: 'stopped' }),
    (error: unknown): StopOutcome => ({ kind: 'failed', error }),
  );
  try {
    return await Promise.race([stopping, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Stops `entries` one at a time, in the order given, and reports each outcome. */
async function stopEach(entries: readonly Dependency[], timeoutMs: number, logger: Logger): Promise<StopResult> {
  const stopped: string[] = [];
  const failed: string[] = [];
  const timedOut: string[] = [];

  for (const entry of entries) {
    const outcome = await stopWithin(entry, timeoutMs);
    if (outcome.kind === 'stopped') {
      stopped.push(entry.name);
      logger.info({ dependency: entry.name }, 'dependency stopped');
    } else if (outcome.kind === 'timedOut') {
      timedOut.push(entry.name);
      logger.warn({ dependency: entry.name, timeoutMs }, 'dependency stop timed out');
    } else {
      failed.push(entry.name);
      logger.error({ dependency: entry.name, err: outcome.error }, 'dependency stop failed');
    }
  }

  return { stopped, failed, timedOut };
}

/**
 * Starts `entries` in order and answers how that went; never rejects. When
 * one fails, stops those already started, in reverse; the failed one keeps
 * its own `error` status. When a stop gives up while one hangs, answers at
 * once and leaves stopping the others to that stop.
 */
async function startAll(entries: readonly Dependency[], { isStarted, givenUp, stopTimeoutMs, logger }: StartAllOptions): Promise<StartOutcome> {
  const started: Dependency[] = [];

  for (const entry of entries) {
    if (isStarted(entry)) {
      started.push(entry);
      logger.info({ dependency: entry.name }, 'dependency already running');
      continue;
    }
    try {
      const work = entry.start();
      const isAbandoned = await Promise.race([work.then(() => false), givenUp.then(() => true)]);
      if (isAbandoned) return { kind: 'abandoned', started, hanging: entry, work };
    } catch (error) {
      logger.error({ dependency: entry.name, err: error }, 'dependency failed to start; rolling back');
      await stopEach([...started].reverse(), stopTimeoutMs, logger);
      return { kind: 'failed', error };
    }
    started.push(entry);
    logger.info({ dependency: entry.name }, 'dependency started');
  }
  return { kind: 'started' };
}

/** A key JavaScript treats as an array index, and so orders before every other key. */
const INTEGER_LIKE_KEY = /^(0|[1-9][0-9]*)$/;

/**
 * The refusal of an integer-like key in a dependency or client record, or `undefined` when it
 * has none. JavaScript orders such keys before every other key, so the start order would not be
 * the order they were written in.
 *
 * @param field - The record's name, as the message gives it: `"dependencies"` or `"clients"`.
 * @param record - The record whose keys are checked.
 * @returns The message naming the first integer-like key, or `undefined`.
 */
export function integerLikeKeyError(field: 'dependencies' | 'clients', record: object): string | undefined {
  const key = Object.keys(record).find((candidate) => INTEGER_LIKE_KEY.test(candidate));
  if (key === undefined) return undefined;
  return `${field} key "${key}" is integer-like, and JavaScript would start it before every other key; use a key that is not a whole number`;
}

/** The checks' timing, resolved from {@link RuntimeHealthOptions}. */
interface HealthTiming {
  readonly timeoutMs: number;
  readonly cacheMs: number;
}

/** Throws when `health` would make the checks misbehave later. */
function validateHealth({ timeoutMs, cacheMs }: HealthTiming): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('createRuntime: health.checkTimeoutMs must be a finite number above 0');
  }
  if (!Number.isFinite(cacheMs) || cacheMs < 0) {
    throw new TypeError('createRuntime: health.checkCacheMs must be a finite number, 0 or more');
  }
}

/** Checks the options that would make a runtime misbehave later. */
function validate(serviceId: string, records: { dependencies: object; clients: object }, entries: readonly Dependency[], stopTimeoutMs: number, timing: HealthTiming): void {
  if (typeof serviceId !== 'string' || serviceId.trim() === '') {
    throw new TypeError('createRuntime: serviceId must be a non-empty string');
  }
  if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs < 0) {
    throw new TypeError('createRuntime: stopTimeoutMs must be a finite number, 0 or more');
  }
  validateHealth(timing);
  for (const field of ['dependencies', 'clients'] as const) {
    const message = integerLikeKeyError(field, records[field]);
    if (message !== undefined) throw new TypeError(`createRuntime: ${message}`);
  }
  const names = new Set<string>();
  for (const { name } of entries) {
    if (names.has(name)) {
      throw new TypeError(`createRuntime: duplicate dependency or client name "${name}"`);
    }
    names.add(name);
  }
}

/**
 * Creates the runtime that starts and stops a service's dependencies and
 * clients as one: the lifecycle every adapter shares.
 *
 * Dependencies start in key order, then clients; they stop in reverse. A
 * service reaches each by its key (`runtime.deps.db`), and health reports
 * and logs use each one's own `name`, which must be unique across both
 * records. Pass dependencies that are not started yet.
 *
 * `checkHealth()` runs the dependencies' and clients' `check`s through one
 * `createHealthCheck` runner, with clients counted only when `required` is
 * `true`; `health()` stays synchronous and runs none.
 *
 * @param options - The service id, its dependencies and clients, a logger,
 *   the per-dependency stop timeout, and the checks' timeout and cache window.
 * @returns The runtime, in state `"idle"`.
 * @throws {TypeError} When `serviceId` is blank, `stopTimeoutMs` is negative
 *   or not finite, `health.checkTimeoutMs` is not finite or not above 0,
 *   `health.checkCacheMs` is not finite or below 0, a dependency or client
 *   key is integer-like (`"1"`), which
 *   JavaScript would start before every other key, or two dependencies or
 *   clients share a name.
 *
 * @example
 * ```ts
 * const runtime = createRuntime({
 *   serviceId: 'orders',
 *   dependencies: { db: createDependency({ name: 'db', client: pool, onStart: () => pool.connect() }) },
 *   clients: { inventory: createHttpClient(new InventoryApi(), { name: 'inventory' }) },
 * });
 *
 * await runtime.ensureStarted();
 * const rows = await runtime.deps.db.client.query('select 1');
 * const { ready } = await runtime.checkHealth();
 * ```
 */
export function createRuntime<
  D extends DependencyRecord = Record<never, never>,
  C extends DependencyRecord = Record<never, never>,
>(options: RuntimeOptions<D, C>): Runtime<D, C> {
  const deps = Object.freeze({ ...options.dependencies }) as D;
  const clients = Object.freeze({ ...options.clients }) as C;
  const entries: readonly Dependency[] = [...Object.values(deps), ...Object.values(clients)];
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const timing: HealthTiming = {
    timeoutMs: options.health?.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    cacheMs: options.health?.checkCacheMs ?? DEFAULT_CHECK_CACHE_MS,
  };
  validate(options.serviceId, { dependencies: deps, clients }, entries, stopTimeoutMs, timing);
  const logger = options.logger ?? createConsoleLogger(options.serviceId);
  const runner: HealthCheck = createHealthCheck([
    ...Object.values(deps).map((target) => ({ kind: 'dependency' as const, target })),
    ...Object.values(clients).map((target) => ({ kind: 'client' as const, target })),
  ], { timeoutMs: timing.timeoutMs, cacheMs: timing.cacheMs, logger });

  // A client reads `running` before any start, so that status says nothing about whether it was started.
  const runningBeforeStart: ReadonlySet<Dependency> = new Set(entries.filter(({ status }) => status === 'running'));

  let state: RuntimeState = 'idle';
  let starting: Promise<void> | null = null;
  let stopping: Promise<StopResult> | null = null;
  let polling: Promise<HealthReport> | null = null;
  let startFailed = false;
  let lastStartRetryAt: number | undefined;
  let giveUpOnStart: () => void = () => undefined;
  let abandoned: AbandonedStart | null = null;
  /** The entry whose `start()` a stop gave up on, until it settles and what it opened is closed. */
  let unsettled: Dependency | null = null;

  /** Whether `entry` was started outside the runtime, as by a control restart after a failed start. */
  function isStarted(entry: Dependency): boolean {
    return entry.status === 'running' && !runningBeforeStart.has(entry);
  }

  /** Whether `entry` was started outside the runtime and still holds what it opened, paused or not. */
  function isLeftOpen(entry: Dependency): boolean {
    return OPEN_STATUSES.has(entry.status) && !runningBeforeStart.has(entry) && entry !== unsettled;
  }

  /** Waits for a `start()` that a stop gave up on, and closes what it opened. */
  async function closeWhenSettled({ hanging, work }: AbandonedStart): Promise<void> {
    unsettled = hanging;
    try {
      await work;
      await stopEach([hanging], stopTimeoutMs, logger);
    } catch (err) {
      logger.warn({ dependency: hanging.name, err }, 'dependency failed to start after a stop gave up on it');
    } finally {
      unsettled = null;
    }
  }

  async function begin(): Promise<void> {
    state = 'starting';
    const givenUp = new Promise<void>((resolve) => { giveUpOnStart = resolve; });
    const outcome = await startAll(entries, { isStarted, givenUp, stopTimeoutMs, logger });
    startFailed = outcome.kind !== 'started';
    if (outcome.kind === 'started') {
      state = 'running';
      return;
    }
    if (outcome.kind === 'failed') {
      state = 'idle';
      throw outcome.error;
    }
    // Straight to `stopping`, so no call starts the runtime before the stop goes on.
    state = 'stopping';
    abandoned = outcome;
    void closeWhenSettled(outcome);
    throw new Error(`createRuntime: "${options.serviceId}" was stopped while "${outcome.hanging.name}" was starting`);
  }

  function ensureStarted(): Promise<void> {
    if (state === 'running') return Promise.resolve();
    if (state === 'stopping') {
      return Promise.reject(new Error(`createRuntime: "${options.serviceId}" is stopping`));
    }
    if (unsettled) {
      return Promise.reject(new Error(`createRuntime: "${options.serviceId}" cannot start until the last start of "${unsettled.name}" has settled`));
    }
    starting ??= begin().finally(() => { starting = null; });
    return starting;
  }

  /** Each entry's own status, with a client's unset `required` read as `false`. */
  function ownEntries(): HealthEntry[] {
    return [
      ...Object.values(deps),
      ...Object.values(clients).map(({ name, status, required }) => ({ name, status, required: required ?? false })),
    ];
  }

  function report(found: Iterable<HealthEntry>): HealthReport {
    return aggregateHealth(found, { started: STARTED_STATES.has(state), stopping: STOPPING_STATES.has(state) });
  }

  /**
   * The readiness report outside `running`, where no check runs. After a
   * failed start the service is not ready until a start succeeds, whichever
   * entry failed, and an entry whose start is being retried reads `error`.
   */
  function reportNotRunning(): HealthReport {
    const own = ownEntries();
    if (!startFailed) return report(own);
    const found = own.map(({ name, status, required }): HealthEntry => ({
      name,
      status: status === 'starting'
        ? 'error'
        : status,
      required,
    }));
    return { ...report(found), ready: false };
  }

  /** Whether a poll now may retry the failed start: `idle` after one, and the window since the last retry over. */
  function mayRetryStart(): boolean {
    if (state !== 'idle' || !startFailed) return false;
    return lastStartRetryAt === undefined || Date.now() - lastStartRetryAt >= timing.cacheMs;
  }

  /** Retries the failed start, waiting at most one check timeout; a slower start keeps going. */
  async function retryStart(): Promise<void> {
    lastStartRetryAt = Date.now();
    const outcome = await within(ensureStarted().then(() => true, () => false), timing.timeoutMs);
    if (outcome === true) {
      logger.info({ serviceId: options.serviceId }, 'runtime started by health check');
    } else {
      logger.debug({ serviceId: options.serviceId, timedOut: outcome === RETRY_TIMED_OUT }, 'runtime start retry by health check failed');
    }
  }

  async function poll(): Promise<HealthReport> {
    if (mayRetryStart()) await retryStart();
    if (state !== 'running') return reportNotRunning();
    return report(await runner.run());
  }

  /** Waits for the start in progress, and gives up on it after one stop timeout. */
  async function settleStart(inProgress: Promise<void>): Promise<AbandonedStart | null> {
    const timer = setTimeout(() => giveUpOnStart(), stopTimeoutMs);
    await inProgress.catch(() => undefined);
    clearTimeout(timer);
    const given = abandoned;
    abandoned = null;
    if (given) logger.warn({ dependency: given.hanging.name, timeoutMs: stopTimeoutMs }, 'dependency start outlasted the stop timeout');
    return given;
  }

  async function halt(): Promise<StopResult> {
    const given = starting
      ? await settleStart(starting)
      : null;
    const isRunning = state === 'running';
    // After a failed start, only `stopped` keeps a later poll from retrying it.
    const isAwaitingRetry = state === 'idle' && startFailed;
    if (!isRunning && !isAwaitingRetry && !given) return NOT_STOPPED;
    state = 'stopping';
    const toStop = isRunning
      ? [...entries]
      : entries.filter((entry) => given?.started.includes(entry) === true || isLeftOpen(entry));
    const result = await stopEach(toStop.reverse(), stopTimeoutMs, logger);
    state = 'stopped';
    return given
      ? { ...result, timedOut: [given.hanging.name, ...result.timedOut] }
      : result;
  }

  return {
    serviceId: options.serviceId,
    deps,
    clients,
    logger,
    get state(): RuntimeState {
      return state;
    },
    ensureStarted,
    stop(): Promise<StopResult> {
      stopping ??= halt().finally(() => { stopping = null; });
      return stopping;
    },
    health(): HealthReport {
      return report(ownEntries());
    },
    checkHealth(): Promise<HealthReport> {
      polling ??= poll().finally(() => { polling = null; });
      return polling;
    },
  };
}
