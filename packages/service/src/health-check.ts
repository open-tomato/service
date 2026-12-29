import type { HealthEntry } from './health.js';
import type { Logger } from './logger.js';
import type { Dependency, DependencyStatus } from './types.js';

import { createConsoleLogger } from './logger.js';

/** Milliseconds each entry's check gets by default before it counts as failed. */
export const DEFAULT_CHECK_TIMEOUT_MS = 2_000;

/** Milliseconds a run's result is shared by default before the next call runs again. */
export const DEFAULT_CHECK_CACHE_MS = 5_000;

/**
 * What a health runner entry is, which decides when it is checked, whether
 * its start is retried, and whether an unset `required` counts.
 *
 * - `"dependency"` — a database, cache or queue: checked while `running`,
 *   its start retried while in `error`, required unless `required` is `false`
 * - `"client"` — a peer's HTTP client: checked in every status but
 *   `stopped`, never restarted, required only when `required` is `true`
 */
export type HealthCheckKind = 'dependency' | 'client';

/** One entry the runner checks: a dependency or a client, and which of the two it is. */
export interface HealthCheckEntry {
  /** Whether `target` is a dependency or a client. */
  readonly kind: HealthCheckKind;
  /** The dependency or client itself; its `check`, when present, is what runs. */
  readonly target: Dependency;
}

/** Options for {@link createHealthCheck}. */
export interface HealthCheckOptions {
  /**
   * Milliseconds each entry gets, for a retried start and its check
   * together, before its signal aborts and the check counts as failed;
   * finite and above 0. Default 2 000.
   */
  readonly timeoutMs?: number;
  /** Milliseconds a run's result is shared with later calls; finite, 0 or more. Default 5 000. */
  readonly cacheMs?: number;
  /** Where a failing mark's changes are logged; defaults to `createConsoleLogger('health-check')`. */
  readonly logger?: Logger;
}

/** A health runner, from {@link createHealthCheck}. */
export interface HealthCheck {
  /**
   * Checks every entry in parallel, unless a run is in flight, whose result
   * the call shares, or one finished less than `cacheMs` ago, whose marks
   * the call reuses. Never rejects.
   *
   * @returns Each entry's name, its status with a failing mark, or a start
   *   retry still running, read as `error`, and its `required` filled in by
   *   kind, in entry order: the input `aggregateHealth` takes.
   */
  run(): Promise<readonly HealthEntry[]>;
}

/** How one entry's check settled. */
type Verdict =
  | { readonly passed: true }
  | { readonly passed: false; readonly error: unknown };

const TIMED_OUT = Symbol('timed out');

/** Whether an entry of `kind` is checked, and its failing mark read, while in `status`. */
function isCheckable(kind: HealthCheckKind, status: DependencyStatus): boolean {
  return kind === 'dependency'
    ? status === 'running'
    : status !== 'stopped';
}

/** Whether an entry of `kind` counts towards readiness, with `required` unset read by kind. */
function isRequired(entry: HealthCheckEntry): boolean {
  return entry.target.required ?? entry.kind === 'dependency';
}

/** Throws when an option would make the runner misbehave later. */
function validate(entries: readonly HealthCheckEntry[], timeoutMs: number, cacheMs: number): void {
  if (!Array.isArray(entries)) {
    throw new TypeError('createHealthCheck: entries must be an array');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('createHealthCheck: timeoutMs must be a finite number above 0');
  }
  if (!Number.isFinite(cacheMs) || cacheMs < 0) {
    throw new TypeError('createHealthCheck: cacheMs must be a finite number, 0 or more');
  }
}

/** Runs `check`, turning a synchronous throw into a rejection. */
async function settle(check: (signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<Verdict> {
  try {
    await check(signal);
    return { passed: true };
  } catch (error) {
    return { passed: false, error };
  }
}

/**
 * Creates a health runner over a service's dependencies and clients: it
 * runs their checks on demand, holds each verdict as a failing mark, and
 * retries the start of a dependency that is in `error`. It uses no
 * interval timer: a check runs only when {@link HealthCheck.run} is called.
 *
 * Call `run()` only while the service runs. Before the first start, and
 * while it stops, answer from each entry's own status instead.
 *
 * @param entries - The dependencies and clients, each with its kind.
 * @param options - The per-entry timeout, the cache window and the logger.
 * @returns The runner.
 * @throws {TypeError} When `entries` is not an array, `timeoutMs` is not
 *   finite or not above 0, or `cacheMs` is not finite or below 0.
 *
 * @example
 * ```ts
 * const runner = createHealthCheck(
 *   [{ kind: 'dependency', target: db }, { kind: 'client', target: auth }],
 *   { timeoutMs: 2_000, cacheMs: 5_000, logger },
 * );
 * const report = aggregateHealth(await runner.run(), { started: true });
 * ```
 */
export function createHealthCheck(entries: readonly HealthCheckEntry[], options: HealthCheckOptions = {}): HealthCheck {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const cacheMs = options.cacheMs ?? DEFAULT_CHECK_CACHE_MS;
  validate(entries, timeoutMs, cacheMs);
  const logger = options.logger ?? createConsoleLogger('health-check');
  const all = [...entries];

  const failing = new Set<HealthCheckEntry>();
  /** The entries whose start this runner is retrying: their last start failed. */
  const retrying = new Set<HealthCheckEntry>();
  let inFlight: Promise<readonly HealthEntry[]> | null = null;
  let lastRunAt: number | undefined;

  function view(): readonly HealthEntry[] {
    return all.map((entry) => {
      const { name, status } = entry.target;
      const marked = failing.has(entry) && isCheckable(entry.kind, status);
      const stillFailed = retrying.has(entry) && status === 'starting';
      return {
        name,
        status: marked || stillFailed
          ? 'error'
          : status,
        required: isRequired(entry),
      };
    });
  }

  function record(entry: HealthCheckEntry, verdict: Verdict): void {
    const dependency = entry.target.name;
    const wasFailing = failing.has(entry);
    if (!verdict.passed && !wasFailing) {
      failing.add(entry);
      logger.warn({ dependency, err: verdict.error }, 'dependency check failed');
    } else if (verdict.passed && wasFailing) {
      failing.delete(entry);
      logger.info({ dependency }, 'dependency check recovered');
    }
  }

  /** Retries a dependency's start; resolves whether it started. A rejection is logged at debug. */
  async function restart(entry: HealthCheckEntry): Promise<boolean> {
    const { target } = entry;
    retrying.add(entry);
    try {
      await target.start();
      logger.info({ dependency: target.name }, 'dependency restarted by health check');
      return true;
    } catch (err) {
      logger.debug({ dependency: target.name, err }, 'dependency restart by health check failed');
      return false;
    } finally {
      retrying.delete(entry);
    }
  }

  /** Restarts the entry when it is a dependency in `error`, then checks it, all within one timeout. */
  async function visit(entry: HealthCheckEntry): Promise<void> {
    const { kind, target } = entry;
    // Another start brought it back, so a retry of the runner's that still hangs no longer speaks for it.
    if (target.status === 'running') retrying.delete(entry);
    const controller = new AbortController();
    const timeoutError = new Error(`health check timed out after ${timeoutMs} ms`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(timeoutError);
        resolve(TIMED_OUT);
      }, timeoutMs);
    });

    try {
      if (kind === 'dependency' && target.status === 'error') {
        const started = await Promise.race([restart(entry), timedOut]);
        if (started !== true) return;
      }
      const { check } = target;
      if (check === undefined || !isCheckable(kind, target.status)) return;

      const verdict = await Promise.race([settle(check.bind(target), controller.signal), timedOut]);
      record(entry, verdict === TIMED_OUT
        ? { passed: false, error: timeoutError }
        : verdict);
    } finally {
      clearTimeout(timer);
    }
  }

  async function execute(): Promise<readonly HealthEntry[]> {
    await Promise.all(all.map(visit));
    lastRunAt = Date.now();
    return view();
  }

  return {
    run(): Promise<readonly HealthEntry[]> {
      if (inFlight) return inFlight;
      if (lastRunAt !== undefined && Date.now() - lastRunAt < cacheMs) {
        return Promise.resolve(view());
      }
      inFlight = execute().finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}
