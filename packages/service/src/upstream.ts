import { AppError } from './errors.js';

/**
 * The key the set lives under on `globalThis`. A bundler can load the core
 * more than once in a process, as Next.js does for `instrumentation.ts` and
 * the routes, so the copy that made a client and the copy that answers its
 * error find one set here. `Symbol.for` gives every copy the same key.
 */
const UPSTREAM_KEY = Symbol.for('open-tomato.service.upstream-errors');

/** `globalThis`, as the holder of the set. */
const shared = globalThis as { [UPSTREAM_KEY]?: WeakSet<object> };

/** The errors a client's calls threw, kept by identity and never on the error itself. */
const upstream = shared[UPSTREAM_KEY] ??= new WeakSet<object>();

/**
 * Marks an error as thrown by a call of a `createHttpClient` client, so
 * {@link isUpstream} reads `true` for it. An object is added to the set, a
 * frozen one included; a primitive cannot be kept by identity and is left
 * unmarked. The error is not changed: no property is added to it.
 *
 * An {@link AppError} is left unmarked, since the client throws one on
 * purpose, as this service's own answer. That is decided here and not where
 * the error is answered: a client and the error classes it throws normally
 * come from the same copy of the core, while the copy that answers may hold
 * another `AppError`.
 *
 * @param error - The error to mark, as the call threw it.
 */
export function markUpstream(error: unknown): void {
  if (typeof error !== 'object' || error === null || error instanceof AppError) return;
  upstream.add(error);
}

/**
 * Whether a client's call threw this error, so a status it carries is the
 * peer's answer to this service and not this service's answer to its caller.
 *
 * @param error - Anything thrown.
 * @returns `true` when the error was marked by {@link markUpstream}.
 */
export function isUpstream(error: unknown): boolean {
  return typeof error === 'object' && error !== null && upstream.has(error);
}
