import type { Dependency, DependencyStatus, HttpClientOpts, TypedClient } from './types.js';

import { CircuitBreaker } from './circuit-breaker.js';
import { withRetry } from './retry.js';
import { markUpstream } from './upstream.js';

/**
 * The client name from `opts`, checked at run time as well: a JavaScript
 * caller, or one moving from 1.x where the options were optional, can pass
 * none, and an unnamed client would be indistinguishable in health reports.
 *
 * @throws {TypeError} When `opts` or `opts.name` is missing, or the name is
 *   blank.
 */
function requireName(opts: HttpClientOpts | undefined): string {
  const name: unknown = opts?.name;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('createHttpClient: opts.name must be a non-empty string');
  }
  return name;
}

/**
 * The `check` and `required` members of the client's `Dependency` surface.
 * Both keys are always present, holding `undefined` when `opts` sets none:
 * the Proxy serves any key found here, so neither name ever reaches a member
 * of the wrapped client. `check` is served as given, outside the retry and
 * the circuit breaker, so it runs in every breaker state. An assignment to
 * `required` on the client never changes what it reads.
 */
function dependencyOptions(opts: HttpClientOpts): Pick<Dependency, 'check' | 'required'> {
  const { check, required } = opts;
  return {
    check: check === undefined
      ? undefined
      : (signal: AbortSignal): Promise<void> => check(signal),
    required,
  };
}

/**
 * Wraps an HTTP client (or any SDK instance) of type `T` in a `Proxy` that
 * transparently applies retry logic and circuit-breaker protection to every
 * method call, and exposes the standard {@link Dependency} lifecycle surface
 * (`status`, `start`, `stop`) so the client can be managed alongside other
 * dependencies uniformly.
 *
 * ### Resilience order
 *
 * For each intercepted method call the execution order is:
 * ```
 * CircuitBreaker.call → withRetry → underlying client method
 * ```
 * Retries are exhausted **before** the circuit breaker records a failure.
 * If the circuit is already open, {@link CircuitOpenError} is thrown
 * immediately without spending any retry budget.
 *
 * ### Safe defaults
 *
 * When `opts` fields are omitted:
 * - `retry`: 3 attempts, exponential backoff, no jitter
 * - `circuitBreaker`: threshold 5 consecutive failures, 30 s open timeout
 *
 * ### What a failed call throws
 *
 * A call rejects with the client's own error, unchanged, and marks it as an
 * upstream's. `toErrorResponse` then answers a 4xx it carries with a generic
 * 502, since that status is the peer's answer to this service. An `AppError`
 * the client throws keeps its own status.
 *
 * ### DependencyStatus mapping
 *
 * | CircuitState | DependencyStatus |
 * |--------------|-----------------|
 * | closed       | running         |
 * | open         | error           |
 * | half-open    | degraded        |
 *
 * Calling `stop()` overrides the status to `"stopped"` regardless of circuit
 * state. Calling `start()` clears the stopped flag and returns the status
 * to circuit-breaker control.
 *
 * @typeParam T - The type of the underlying HTTP client or SDK instance whose
 *   methods are being proxied. Must be an object type.
 *
 * @param client - The underlying client instance to wrap.
 * @param opts - The client's name, plus optional retry and circuit-breaker
 *   configuration.
 * @returns A `Proxy`-wrapped `TypedClient<T>` combining the client's own
 *   method surface with the {@link Dependency} lifecycle interface.
 * @throws {TypeError} When `opts.name` is missing or blank.
 *
 * @example
 * ```ts
 * const apiClient = createHttpClient(new MyApiSdk(), {
 *   name: 'my-api',
 *   retry: { attempts: 5, backoff: 'exponential', jitter: true },
 *   circuitBreaker: { threshold: 3, timeout: 10_000 },
 * });
 *
 * await apiClient.start();
 * console.log(apiClient.status); // "running"
 *
 * // Retry + circuit-breaker applied automatically:
 * const result = await apiClient.someMethod();
 *
 * await apiClient.stop();
 * console.log(apiClient.status); // "stopped"
 * ```
 */
export function createHttpClient<T extends object>(
  client: T,
  opts: HttpClientOpts,
): TypedClient<T> {
  const name = requireName(opts);
  const breaker = new CircuitBreaker(opts.circuitBreaker);
  let stopped = false;

  /**
   * The Dependency lifecycle surface exposed on every `TypedClient<T>`.
   *
   * `status` is a getter that delegates to the circuit breaker unless the
   * client has been explicitly stopped via `stop()`.
   */
  const dependency: Dependency = {
    name,

    get status(): DependencyStatus {
      if (stopped) return 'stopped';
      return breaker.status;
    },

    async start(): Promise<void> {
      stopped = false;
    },

    async stop(): Promise<void> {
      stopped = true;
    },

    ...dependencyOptions(opts),
  };

  return new Proxy(client, {
    /**
     * Intercepts property access on the wrapped client.
     *
     * - Properties that exist on the `Dependency` surface (`name`, `status`,
     *   `start`, `stop`, `check` and `required`) are served from the internal
     *   `dependency` object so the lifecycle contract is always available
     *   regardless of whether the underlying client defines the same
     *   properties. `check` and `required` read `undefined` when `opts` sets
     *   none, even over a client that has its own.
     * - Non-function properties on the underlying client are forwarded as-is.
     * - Function properties are wrapped so each invocation passes through
     *   `CircuitBreaker.call → withRetry` before reaching the real method,
     *   and what it finally throws is marked as an upstream's error.
     */
    get(target, prop, receiver) {
      if (prop in dependency) {
        const val = (dependency as unknown as Record<string | symbol, unknown>)[prop as string];
        return typeof val === 'function'
          ? (val as (...args: unknown[]) => unknown).bind(dependency)
          : val;
      }

      const value = Reflect.get(target, prop, receiver);

      if (typeof value !== 'function') {
        return value;
      }

      return async function (...args: unknown[]): Promise<unknown> {
        try {
          return await breaker.call(() => withRetry(
            () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args),
            opts?.retry,
          ));
        } catch (error) {
          markUpstream(error);
          throw error;
        }
      };
    },
  }) as TypedClient<T>;
}
