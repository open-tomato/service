/** The filter engine: rules a logger scope applies to what its records carry. */

import type { Logger } from './logger.js';

import { sharedWeakMap } from './shared-set.js';

/**
 * What a rule does to what it matches.
 *
 * - `remove`: a path deletes the key; a pattern deletes the matched text.
 * - `redact`: replaces it with {@link REDACTED}.
 * - `{ mask: N }`: `'…'` plus the last N characters, so `tok_1234abcd` becomes `…abcd`; a string of
 *   N characters or fewer is redacted, so a mask never shows a whole value.
 * - `{ truncate: N }`: the first N characters plus `'…'`; a string of N characters or fewer is
 *   left as it is.
 *
 * `mask` and `truncate` on a value that is not a string act as `redact`.
 */
export type FilterAction = 'remove' | 'redact' | { mask: number } | { truncate: number };

/**
 * One filter rule: a key path or a text pattern, and the action to take on what it matches.
 *
 * A path names keys separated by dots, and `*` stands for exactly one key, array indices
 * included; a path with no dot names a top-level field. A pattern acts on the matched text inside
 * every string value, the message included.
 */
export type FilterRule =
  | { readonly path: string; readonly action: FilterAction }
  | { readonly pattern: RegExp; readonly action: FilterAction };

/** The filter a logger scope owns: its rules, and the top-level fields it keeps. */
export interface LogFilter {
  /** The rules, applied in order. */
  readonly rules?: readonly FilterRule[];
  /**
   * When set, a call's top-level fields not listed are dropped. `traceId`, `domain`, `scope`,
   * `step`, `instanceId`, `entryAt` and `err` are never dropped by it.
   */
  readonly allow?: readonly string[];
}

/** A path rule, its path split into segments. */
interface CompiledPathRule {
  readonly kind: 'path';
  readonly segments: readonly string[];
  readonly action: FilterAction;
}

/** A pattern rule, holding its own copy of the pattern with the `g` flag. */
interface CompiledPatternRule {
  readonly kind: 'pattern';
  readonly pattern: RegExp;
  readonly action: FilterAction;
}

/** One rule of a {@link CompiledFilter}. */
type CompiledRule = CompiledPathRule | CompiledPatternRule;

/** A validated {@link LogFilter}, made by {@link compileFilter} and stacked by {@link stackFilters}. */
export interface CompiledFilter {
  /** The rules, in the order they apply. */
  readonly rules: readonly CompiledRule[];
  /** The top-level fields kept, or `undefined` when every field is kept. */
  readonly allow: ReadonlySet<string> | undefined;
}

/** The text a `redact` action writes. */
export const REDACTED = '[redacted]';

/** The text a value seen before on the current path becomes. */
const CIRCULAR = '[circular]';

/** The text a value below {@link MAX_DEPTH} levels becomes. */
const DEPTH = '[depth]';

/** The deepest level copied; the top-level fields are level 1. */
const MAX_DEPTH = 8;

/** What `mask` and `truncate` write in place of the characters they leave out. */
const ELLIPSIS = '…';

/** The field no rule drops or changes. */
const TRACE_ID_KEY = 'traceId';

/** The top-level fields an allow list never drops. */
const ALWAYS_ALLOWED: ReadonlySet<string> = new Set([
  TRACE_ID_KEY, 'domain', 'scope', 'step', 'instanceId', 'entryAt', 'err',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** Copies `action` when it is one of the four shapes, or throws naming the rule. */
function compileAction(action: unknown, index: number): FilterAction {
  if (action === 'remove' || action === 'redact') return action;
  if (isRecord(action)) {
    const keys = Object.keys(action);
    if (keys.length === 1 && (keys[0] === 'mask' || keys[0] === 'truncate')) {
      const count = action[keys[0]];
      if (!isPositiveInteger(count)) {
        throw new TypeError(`filter rule ${index}: ${keys[0]} must be a positive integer`);
      }
      return keys[0] === 'mask'
        ? { mask: count as number }
        : { truncate: count as number };
    }
  }
  throw new TypeError(
    `filter rule ${index}: the action must be 'remove', 'redact', { mask: N } or { truncate: N }`,
  );
}

/** Validates one rule and compiles it, or throws a `TypeError` naming its index. */
function compileRule(rule: unknown, index: number): CompiledRule {
  if (!isRecord(rule)) throw new TypeError(`filter rule ${index}: a rule must be an object`);
  const hasPath = rule.path !== undefined;
  const hasPattern = rule.pattern !== undefined;
  if (hasPath === hasPattern) {
    throw new TypeError(`filter rule ${index}: give exactly one of path and pattern`);
  }
  const action = compileAction(rule.action, index);
  if (hasPath) {
    const { path } = rule;
    if (typeof path !== 'string' || path === '') {
      throw new TypeError(`filter rule ${index}: path must be a non-empty string`);
    }
    const segments = path.split('.');
    if (segments.includes('')) {
      throw new TypeError(`filter rule ${index}: path '${path}' has an empty key`);
    }
    return Object.freeze({ kind: 'path', segments: Object.freeze(segments), action });
  }
  const { pattern } = rule;
  if (!(pattern instanceof RegExp)) {
    throw new TypeError(`filter rule ${index}: pattern must be a RegExp`);
  }
  const flags = pattern.flags.includes('g')
    ? pattern.flags
    : `${pattern.flags}g`;
  return Object.freeze({ kind: 'pattern', pattern: new RegExp(pattern.source, flags), action });
}

/**
 * Validates a filter and compiles it for {@link applyFilter} and {@link applyToMessage}.
 *
 * Each pattern is copied with the `g` flag added, so every match in a string is replaced and the
 * caller's own `RegExp`, and its `lastIndex`, are never used.
 *
 * @param filter - The rules and the allow list.
 * @returns The compiled filter.
 * @throws {TypeError} When a rule has neither or both of `path` and `pattern`, an empty path or
 * an empty key between dots, a `pattern` that is not a `RegExp`, an unknown action, or a `mask`
 * or `truncate` that is not a positive integer; the message names the rule's index. Also when
 * `allow` is not an array of strings.
 *
 * @example
 * ```ts
 * const filter = compileFilter({ rules: [{ path: 'headers.authorization', action: 'redact' }] });
 * applyFilter(filter, { headers: { authorization: 'Bearer abc' } });
 * // { headers: { authorization: '[redacted]' } }
 * ```
 */
export function compileFilter(filter: LogFilter): CompiledFilter {
  const rules = filter.rules ?? [];
  if (!Array.isArray(rules)) throw new TypeError('filter rules must be an array');
  const compiled = rules.map((rule: unknown, index) => compileRule(rule, index));
  let allow: ReadonlySet<string> | undefined;
  if (filter.allow !== undefined) {
    if (!Array.isArray(filter.allow) || !filter.allow.every(key => typeof key === 'string')) {
      throw new TypeError('filter allow must be an array of strings');
    }
    allow = new Set(filter.allow);
  }
  return Object.freeze({ rules: Object.freeze(compiled), allow });
}

/**
 * Stacks a child's filter on its parent's.
 *
 * The rules are the parent's followed by the child's, and the allow lists intersect, so a child
 * only narrows what its parent keeps and can never undo a parent's rule.
 *
 * @param parent - The parent scope's filter.
 * @param child - The filter the child adds.
 * @returns The stacked filter.
 *
 * @example
 * ```ts
 * const parent = compileFilter({ allow: ['orderId', 'headers'] });
 * const child = compileFilter({ allow: ['headers', 'status'] });
 * stackFilters(parent, child).allow; // Set { 'headers' }
 * ```
 */
export function stackFilters(parent: CompiledFilter, child: CompiledFilter): CompiledFilter {
  let allow = parent.allow ?? child.allow;
  if (parent.allow !== undefined && child.allow !== undefined) {
    const childAllow = child.allow;
    allow = new Set([...parent.allow].filter(key => childAllow.has(key)));
  }
  return Object.freeze({ rules: Object.freeze([...parent.rules, ...child.rules]), allow });
}

/** Keeps the last `count` characters after `'…'`, or redacts a string no longer than that. */
function mask(value: string, count: number): string {
  const chars = Array.from(value);
  if (chars.length <= count) return REDACTED;
  return ELLIPSIS + chars.slice(-count).join('');
}

/** Keeps the first `count` characters before `'…'`, or the whole of a string no longer than that. */
function truncate(value: string, count: number): string {
  const chars = Array.from(value);
  if (chars.length <= count) return value;
  return chars.slice(0, count).join('') + ELLIPSIS;
}

/** What `action` turns a matched string into; `remove` is the caller's to handle. */
function transformString(action: Exclude<FilterAction, 'remove'>, value: string): string {
  if (action === 'redact') return REDACTED;
  if ('mask' in action) return mask(value, action.mask);
  return truncate(value, action.truncate);
}

/** Runs every pattern rule over `value`, in order, adding each rule that matched to `hits`. */
function applyPatterns(rules: readonly CompiledRule[], value: string, hits?: Set<CompiledRule>): string {
  let result = value;
  for (const rule of rules) {
    if (rule.kind !== 'pattern') continue;
    const { action } = rule;
    result = result.replace(rule.pattern, (match) => {
      hits?.add(rule);
      return action === 'remove'
        ? ''
        : transformString(action, match);
    });
  }
  return result;
}

/** A path rule partway through its match: `segments[at]` is the next key it names. */
interface PendingPath {
  readonly rule: CompiledPathRule;
  readonly at: number;
}

/** The walk's state: the filter's rules, the containers on the current path, and the rules that matched. */
interface Walk {
  readonly rules: readonly CompiledRule[];
  readonly ancestors: Set<object>;
  /** Collects each rule that matched something, when {@link explainFilter} asks. */
  readonly hits?: Set<CompiledRule>;
}

/** Marks a key a `remove` rule deleted. */
const REMOVED = Symbol('removed');

/** Applies the actions of the path rules that end at a key, in order, to its copied value. */
function applyPathActions(ending: readonly CompiledPathRule[], value: unknown): unknown {
  let result = value;
  for (const { action } of ending) {
    if (result instanceof Error) return result;
    if (action === 'remove') return REMOVED;
    result = typeof result === 'string'
      ? transformString(action, result)
      : REDACTED;
  }
  return result;
}

/** Copies the value under `key`, then applies the path rules that end there. */
function copyEntry(walk: Walk, key: string, value: unknown, pending: readonly PendingPath[], level: number): unknown {
  const ending: CompiledPathRule[] = [];
  const deeper: PendingPath[] = [];
  for (const entry of pending) {
    const segment = entry.rule.segments[entry.at];
    if (segment !== '*' && segment !== key) continue;
    if (entry.at === entry.rule.segments.length - 1) {
      ending.push(entry.rule);
      walk.hits?.add(entry.rule);
    } else deeper.push({ rule: entry.rule, at: entry.at + 1 });
  }
  return applyPathActions(ending, copyValue(walk, value, deeper, level));
}

/** Writes `value` under `key` as an own data property, so `__proto__` stays a plain key. */
function defineKey(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Copies a value at `level`, running the pattern rules and the path rules still pending. */
function copyValue(walk: Walk, value: unknown, pending: readonly PendingPath[], level: number): unknown {
  if (value instanceof Error) return value;
  if (level > MAX_DEPTH) return DEPTH;
  if (typeof value === 'string') return applyPatterns(walk.rules, value, walk.hits);
  if (!isRecord(value) || value instanceof Date) return value;
  if (walk.ancestors.has(value)) return CIRCULAR;
  walk.ancestors.add(value);
  let copy: unknown[] | Record<string, unknown>;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    value.forEach((item: unknown, index) => {
      const result = copyEntry(walk, String(index), item, pending, level + 1);
      if (result !== REMOVED) items.push(result);
    });
    copy = items;
  } else {
    const record: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const result = copyEntry(walk, key, value[key], pending, level + 1);
      if (result !== REMOVED) defineKey(record, key, result);
    }
    copy = record;
  }
  walk.ancestors.delete(value);
  return copy;
}

/**
 * Applies a filter to a call's fields, returning a filtered copy; the input is never changed.
 *
 * The allow list drops the top-level fields it does not list, except `traceId`, `domain`, `scope`,
 * `step`, `instanceId`, `entryAt` and `err`; then the path rules act on the keys they name and the
 * pattern rules on every string value. `traceId` is copied as it is, untouched by any rule.
 *
 * The copy holds own enumerable keys only, each written with `Object.defineProperty`, so a key
 * spelled `__proto__` stays a data key and the copy's prototype is `Object.prototype`. A value
 * seen before on the current path becomes `'[circular]'`, a value below 8 levels becomes
 * `'[depth]'`, and a live `Error` or a `Date` passes through as it is, at any depth.
 *
 * @param filter - The compiled filter.
 * @param fields - The call's fields.
 * @returns The filtered copy.
 *
 * @example
 * ```ts
 * const filter = compileFilter({ rules: [{ path: 'card.number', action: { mask: 4 } }] });
 * applyFilter(filter, { card: { number: '4111111111111111' } });
 * // { card: { number: '…1111' } }
 * ```
 */
export function applyFilter(filter: CompiledFilter, fields: object): Record<string, unknown> {
  return walkFields(filter, fields);
}

/** Copies `fields` through `filter`, adding each rule that matched to `hits` when given. */
function walkFields(filter: CompiledFilter, fields: object, hits?: Set<CompiledRule>): Record<string, unknown> {
  const walk: Walk = { rules: filter.rules, ancestors: new Set([fields]), hits };
  const pending: PendingPath[] = [];
  for (const rule of filter.rules) {
    if (rule.kind === 'path') pending.push({ rule, at: 0 });
  }
  const source = fields as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (key === TRACE_ID_KEY) {
      defineKey(copy, key, source[key]);
      continue;
    }
    if (filter.allow !== undefined && !filter.allow.has(key) && !ALWAYS_ALLOWED.has(key)) continue;
    const result = copyEntry(walk, key, source[key], pending, 1);
    if (result !== REMOVED) defineKey(copy, key, result);
  }
  return copy;
}

/**
 * Applies a filter's pattern rules to a message; path rules and the allow list do not reach it.
 *
 * @param filter - The compiled filter.
 * @param message - The call's message.
 * @returns The message with each pattern's matches acted on.
 *
 * @example
 * ```ts
 * const filter = compileFilter({ rules: [{ pattern: /Bearer \S+/, action: 'redact' }] });
 * applyToMessage(filter, 'sent Bearer abc'); // 'sent [redacted]'
 * ```
 */
export function applyToMessage(filter: CompiledFilter, message: string): string {
  return applyPatterns(filter.rules, message);
}

/** The `Logger` methods that write a record. */
type LevelMethod = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const LEVEL_METHODS: readonly LevelMethod[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

/** Stacks one more filter on the wrapper it was recorded for, as {@link withFilter} describes. */
type StackOn = (filter: LogFilter) => Logger;

/**
 * How to stack on each wrapper {@link withFilter} made, so a wrapper given to it again stacks
 * rather than nests. Every copy of the core in the process reads it, from the first version that
 * shares it. It holds a function of the copy that made the wrapper, so that copy applies its own
 * rules even when the versions differ. That copy ignores a {@link LogFilter} field it does not
 * know, so a new field needs a new key.
 */
const filteredLoggers = sharedWeakMap<Logger, StackOn>('open-tomato.service.filtered-loggers');

/** Whether `filter` holds no rules and no allow list, so it changes nothing. */
function isEmpty(filter: CompiledFilter): boolean {
  return filter.rules.length === 0 && filter.allow === undefined;
}

/** A {@link Logger} that may carry a `level`, as pino's does; the core's interface declares none. */
type LevelledLogger = Logger & { level?: unknown };

/**
 * Wraps `inner` so each call, and each child's bindings, pass through `filter`, and so `level`
 * reads and writes `inner`'s own.
 */
function wrapLogger(inner: LevelledLogger, filter: CompiledFilter): Logger {
  const methodFor = (level: LevelMethod) => (objOrMsg: object | string, msg?: string): void => {
    if (typeof objOrMsg === 'string') {
      inner[level](applyToMessage(filter, objOrMsg));
      return;
    }
    const fields = objOrMsg instanceof Error
      ? objOrMsg
      : applyFilter(filter, objOrMsg);
    if (msg === undefined) inner[level](fields);
    else inner[level](fields, applyToMessage(filter, msg));
  };
  const wrapper = {
    ...Object.fromEntries(LEVEL_METHODS.map(level => [level, methodFor(level)])),
    child: (bindings: Record<string, unknown>) => wrapLogger(
      inner.child(Object.freeze(applyFilter(filter, bindings))),
      filter,
    ),
    get level(): unknown {
      return inner.level;
    },
    set level(value: unknown) {
      if ('level' in inner) inner.level = value;
    },
  } as unknown as Logger;
  filteredLoggers.set(wrapper, (child) => {
    const compiled = compileFilter(child);
    return isEmpty(compiled)
      ? wrapper
      : wrapLogger(inner, stackFilters(filter, compiled));
  });
  return wrapper;
}

/**
 * Returns a logger that filters each call's object and message before passing them on.
 *
 * Each level method runs {@link applyFilter} on the call's object and {@link applyToMessage} on
 * its message, and passes the filtered copy to `logger`; the caller's object is never changed. An
 * `Error` passed as the object passes through as it is, as a live error does at any depth.
 * `child(bindings)` filters the bindings once, freezes the copy (shallowly, so an error or a date
 * in it stays the caller's), binds it on `logger`'s child, and returns a wrapper with the same
 * filter.
 *
 * Given a logger this function made, it stacks `filter` on that logger's own with
 * {@link stackFilters} and wraps the same underlying logger, so the parent's rules apply first
 * and a child can never undo them. That holds when another copy of the core made the logger, as in
 * a Next.js app, unless that copy is 2.3.1 or earlier. A filter with no rules and no allow list
 * returns `logger` itself, so a scope without rules costs nothing.
 *
 * The wrapper's `level` reads and writes `logger`'s own. Over a logger with no `level`, such as
 * the console logger, it reads `undefined` and setting it does nothing; where `logger` refuses the
 * value, setting it throws what `logger` throws.
 *
 * Beyond `level` it uses only the {@link Logger} interface, so it works the same over the console
 * logger and pino.
 * Fields `logger` bound before it was wrapped are not filtered by it.
 *
 * @param logger - The logger to write through.
 * @param filter - The rules and the allow list.
 * @returns The filtering logger, or `logger` when `filter` holds nothing.
 * @throws {TypeError} When `filter` is malformed, as {@link compileFilter} throws.
 *
 * @example
 * ```ts
 * const log = withFilter(createConsoleLogger('orders'), {
 *   rules: [{ path: 'headers.authorization', action: 'redact' }],
 * });
 * log.info({ headers: { authorization: 'Bearer abc' } }, 'charged');
 * // console.info('charged', { level: 'info', service: 'orders', headers: { authorization: '[redacted]' } })
 * ```
 */
export function withFilter(logger: Logger, filter: LogFilter): Logger {
  const stackOn = filteredLoggers.get(logger);
  if (stackOn !== undefined) return stackOn(filter);
  const compiled = compileFilter(filter);
  return isEmpty(compiled)
    ? logger
    : wrapLogger(logger, compiled);
}

/**
 * Runs a filter over a sample record and says which of its rules matched anything.
 *
 * A path rule matched when the sample holds a key at its path; a pattern rule matched when its
 * pattern matched text in a string value. Only what the filter reaches counts: a field its allow
 * list drops, `traceId`, a value below 8 levels and the inside of a live `Error` are not
 * searched. The allow list is not a rule and is not reported. It is the helper that finds a typo
 * in a path, which hides nothing and looks safe.
 *
 * @param filter - The rules and the allow list.
 * @param sample - A record such as the scope logs.
 * @returns One entry per rule, in order: its index in `filter.rules`, and whether it matched.
 * @throws {TypeError} When `filter` is malformed, as {@link compileFilter} throws.
 *
 * @example
 * ```ts
 * explainFilter({
 *   rules: [
 *     { path: 'headers.authorization', action: 'redact' },
 *     { path: 'headers.authorisation', action: 'redact' },
 *   ],
 * }, { headers: { authorization: 'Bearer abc' } });
 * // [{ rule: 0, matched: true }, { rule: 1, matched: false }]
 * ```
 */
export function explainFilter(
  filter: LogFilter,
  sample: object,
): ReadonlyArray<{ readonly rule: number; readonly matched: boolean }> {
  const compiled = compileFilter(filter);
  const hits = new Set<CompiledRule>();
  walkFields(compiled, sample, hits);
  return Object.freeze(compiled.rules.map((rule, index) => Object.freeze({ rule: index, matched: hits.has(rule) })));
}
