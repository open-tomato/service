/** `globalThis`, as the holder of the sets. */
const shared = globalThis as Record<symbol, WeakSet<object> | undefined>;

/**
 * The set of objects kept under a key, one for the whole process. A bundler
 * can load the core more than once in a process, as Next.js does for
 * `instrumentation.ts` and the routes, and a set held by a module would be
 * empty in every other copy. This one lives on `globalThis` under
 * `Symbol.for(key)`, which is the same symbol in every copy.
 *
 * @param key - The set's name, prefixed `open-tomato.service.`. Two versions
 *   of the core share the set through it, so changing it splits them.
 * @returns The set, made on the first call for its key.
 */
export function sharedWeakSet(key: string): WeakSet<object> {
  return shared[Symbol.for(key)] ??= new WeakSet<object>();
}
