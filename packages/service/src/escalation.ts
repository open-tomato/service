import { sharedWeakSet } from './shared-set.js';

/**
 * The errors a service escalated, kept by identity and never on the error
 * itself. The copy of the core that escalates an error and the copy a host
 * reads it with share the set.
 */
const escalated = sharedWeakSet('open-tomato.service.escalated-errors');

/**
 * Marks an error as escalated, so {@link isEscalated} reads `true` for it.
 * An object or a function is added to the set, a frozen one included; a
 * primitive cannot be kept by identity and is left unmarked. The error is
 * not changed: no property is added to it.
 *
 * @param error - The error to mark, as thrown.
 */
export function markEscalated(error: unknown): void {
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    escalated.add(error);
  }
}

/**
 * Whether an error was escalated: rethrown unchanged because the service is
 * configured with `errors.throwOnError`. A primitive is never escalated.
 *
 * @param error - Anything thrown.
 * @returns `true` when the error was marked as escalated.
 */
export function isEscalated(error: unknown): boolean {
  return ((typeof error === 'object' && error !== null) || typeof error === 'function') && escalated.has(error);
}
