/** `globalThis`, as the holder of the sets and maps. */
const shared = globalThis as Record<symbol, unknown>;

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
  return (shared[Symbol.for(key)] ??= new WeakSet<object>()) as WeakSet<object>;
}

/**
 * The map kept under a key, one for the whole process, as
 * {@link sharedWeakSet} keeps a set.
 *
 * @param key - The map's name, prefixed `open-tomato.service.` and used by no
 *   set. Two versions of the core share the map through it, so a value of
 *   another shape needs another key.
 * @returns The map, made on the first call for its key.
 */
export function sharedWeakMap<K extends object, V>(key: string): WeakMap<K, V> {
  return (shared[Symbol.for(key)] ??= new WeakMap<K, V>()) as WeakMap<K, V>;
}
