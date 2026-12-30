import { AppError } from './errors.js';
import { sharedWeakSet } from './shared-set.js';

/**
 * The errors a client's calls threw, kept by identity and never on the error
 * itself. The copy of the core that made a client and the copy that answers
 * its error share the set.
 */
const upstream = sharedWeakSet('open-tomato.service.upstream-errors');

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
