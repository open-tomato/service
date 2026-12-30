import type { FilterRule, LogFilter } from './log-filter.js';
import type { Logger } from './logger.js';

import { describe, expect, it, vi } from 'vitest';

import {
  applyFilter,
  applyToMessage,
  compileFilter,
  explainFilter,
  REDACTED,
  stackFilters,
  withFilter,
} from './log-filter.js';

/** Compiles `filter` and applies it to `fields`. */
function filtered(filter: LogFilter, fields: object): Record<string, unknown> {
  return applyFilter(compileFilter(filter), fields);
}

/** Builds `{ l1: { l2: … { l<levels>: leaf } } }`. */
function nested(levels: number, leaf: unknown): Record<string, unknown> {
  let value: unknown = leaf;
  for (let level = levels; level >= 1; level -= 1) value = { [`l${level}`]: value };
  return value as Record<string, unknown>;
}

/** Reads `l1.l2…l<levels>` out of a value built by {@link nested}. */
function readNested(value: unknown, levels: number): unknown {
  let current = value;
  for (let level = 1; level <= levels; level += 1) current = (current as Record<string, unknown>)[`l${level}`];
  return current;
}

/** One call a {@link recordingLogger} received: its level, its arguments and the bindings above it. */
interface RecordedCall {
  readonly level: string;
  readonly args: readonly unknown[];
  readonly bound: readonly Record<string, unknown>[];
}

/** What a {@link recordingLogger} and its children received. */
interface Recording {
  readonly calls: RecordedCall[];
  readonly childBindings: Record<string, unknown>[];
}

/** A `Logger` stub that records each call and each `child` binding it receives into `recording`. */
function recordingLogger(recording: Recording, bound: readonly Record<string, unknown>[] = []): Logger {
  const record = (level: string) => (...args: unknown[]) => {
    recording.calls.push({ level, args, bound });
  };
  return {
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    child: (bindings: Record<string, unknown>) => {
      recording.childBindings.push(bindings);
      return recordingLogger(recording, [...bound, bindings]);
    },
  } as unknown as Logger;
}

/** A fresh, empty {@link Recording}. */
function newRecording(): Recording {
  return { calls: [], childBindings: [] };
}

describe('compileFilter refuses a malformed rule', () => {
  const refused: ReadonlyArray<readonly [string, unknown]> = [
    ['a rule that is not an object', 'headers'],
    ['a rule with neither path nor pattern', { action: 'redact' }],
    ['a rule with both path and pattern', { path: 'a', pattern: /a/, action: 'redact' }],
    ['an empty path', { path: '', action: 'redact' }],
    ['a path with an empty key between dots', { path: 'headers..authorization', action: 'redact' }],
    ['a path with a trailing dot', { path: 'headers.', action: 'redact' }],
    ['a path that is not a string', { path: 3, action: 'redact' }],
    ['a pattern that is not a RegExp', { pattern: 'Bearer', action: 'redact' }],
    ['an unknown action name', { path: 'a', action: 'hide' }],
    ['a missing action', { path: 'a' }],
    ['an action object with an unknown key', { path: 'a', action: { hide: 4 } }],
    ['an action object with two keys', { path: 'a', action: { mask: 4, truncate: 4 } }],
    ['a mask of zero', { path: 'a', action: { mask: 0 } }],
    ['a negative mask', { path: 'a', action: { mask: -1 } }],
    ['a fractional mask', { path: 'a', action: { mask: 1.5 } }],
    ['a mask that is not a number', { path: 'a', action: { mask: '4' } }],
    ['a truncate of zero', { path: 'a', action: { truncate: 0 } }],
    ['a fractional truncate', { path: 'a', action: { truncate: 2.5 } }],
  ];

  it.each(refused)('refuses %s with a TypeError naming its index', (_name, rule) => {
    const rules = [{ path: 'ok', action: 'redact' }, rule] as unknown as FilterRule[];

    expect(() => compileFilter({ rules })).toThrow(TypeError);
    expect(() => compileFilter({ rules })).toThrow(/^filter rule 1: /);
  });

  it('refuses an allow list that is not an array of strings', () => {
    expect(() => compileFilter({ allow: ['a', 3] as unknown as string[] })).toThrow(TypeError);
    expect(() => compileFilter({ allow: 'a' as unknown as string[] })).toThrow(TypeError);
  });

  it('accepts each well-formed rule shape', () => {
    const rules: FilterRule[] = [
      { path: 'a', action: 'remove' },
      { path: '*.b', action: 'redact' },
      { pattern: /c/, action: { mask: 1 } },
      { pattern: /d/g, action: { truncate: 2 } },
    ];

    expect(compileFilter({ rules, allow: [] }).rules).toHaveLength(4);
  });
});

describe('applyFilter path rules', () => {
  it('leaves a field no rule names unchanged', () => {
    const result = filtered({ rules: [{ path: 'headers.authorization', action: 'redact' }] }, {
      headers: { accept: 'json' },
      orderId: 'o-1',
    });

    expect(result).toEqual({ headers: { accept: 'json' }, orderId: 'o-1' });
  });

  it('does not reach a key of the same name at another depth', () => {
    const result = filtered({ rules: [{ path: 'authorization', action: 'redact' }] }, {
      headers: { authorization: 'Bearer abc' },
    });

    expect(result).toEqual({ headers: { authorization: 'Bearer abc' } });
  });

  it('redacts a key path', () => {
    const result = filtered({ rules: [{ path: 'headers.authorization', action: 'redact' }] }, {
      headers: { authorization: 'Bearer abc', accept: 'json' },
    });

    expect(result).toEqual({ headers: { authorization: REDACTED, accept: 'json' } });
  });

  it('removes a top-level field named by a path with no dot', () => {
    const result = filtered({ rules: [{ path: 'password', action: 'remove' }] }, { password: 'x', user: 'u' });

    expect(result).toEqual({ user: 'u' });
    expect(Object.hasOwn(result, 'password')).toBe(false);
  });

  it('matches exactly one key with *, array indices included', () => {
    const result = filtered({ rules: [{ path: '*.authorization', action: 'redact' }] }, {
      request: { authorization: 'a' },
      response: { authorization: 'b' },
      deep: { inner: { authorization: 'c' } },
    });

    expect(result).toEqual({
      request: { authorization: REDACTED },
      response: { authorization: REDACTED },
      deep: { inner: { authorization: 'c' } },
    });

    const listed = filtered({ rules: [{ path: 'items.*.token', action: 'redact' }] }, {
      items: [{ token: 't1', id: 1 }, { token: 't2', id: 2 }],
    });

    expect(listed).toEqual({ items: [{ token: REDACTED, id: 1 }, { token: REDACTED, id: 2 }] });
  });

  it('removes an array element a path names', () => {
    const result = filtered({ rules: [{ path: 'items.1', action: 'remove' }] }, { items: ['a', 'b', 'c'] });

    expect(result).toEqual({ items: ['a', 'c'] });
  });

  it('masks a string to an ellipsis and its last characters', () => {
    const result = filtered({ rules: [{ path: 'token', action: { mask: 4 } }] }, { token: 'fake-token-abcd' });

    expect(result).toEqual({ token: '…abcd' });
  });

  it('redacts a masked string no longer than the mask', () => {
    const result = filtered({ rules: [{ path: 'pin', action: { mask: 4 } }] }, { pin: '1234' });

    expect(result).toEqual({ pin: REDACTED });
  });

  it('truncates a string to its first characters and an ellipsis', () => {
    const result = filtered({ rules: [{ path: 'body', action: { truncate: 5 } }] }, { body: 'hello world' });

    expect(result).toEqual({ body: 'hello…' });
  });

  it('leaves a string no longer than the truncation as it is', () => {
    const result = filtered({ rules: [{ path: 'body', action: { truncate: 5 } }] }, { body: 'hello' });

    expect(result).toEqual({ body: 'hello' });
  });

  it('redacts a value that is not a string under mask or truncate', () => {
    const result = filtered({
      rules: [
        { path: 'card.number', action: { mask: 4 } },
        { path: 'card.meta', action: { truncate: 2 } },
      ],
    }, { card: { number: 4111111111111111, meta: { brand: 'visa' } } });

    expect(result).toEqual({ card: { number: REDACTED, meta: REDACTED } });
  });
});

describe('applyFilter and applyToMessage pattern rules', () => {
  it('leaves a string the pattern does not match unchanged', () => {
    const filter = compileFilter({ rules: [{ pattern: /Bearer \S+/, action: 'redact' }] });

    expect(applyFilter(filter, { note: 'no token here' })).toEqual({ note: 'no token here' });
    expect(applyToMessage(filter, 'no token here')).toBe('no token here');
  });

  it('acts on the matched text in every string value, at any depth, and in the message', () => {
    const filter = compileFilter({ rules: [{ pattern: /Bearer \S+/, action: 'redact' }] });

    expect(applyFilter(filter, { a: 'sent Bearer abc', b: { c: ['Bearer xyz ok'] }, n: 3 })).toEqual({
      a: `sent ${REDACTED}`,
      b: { c: [`${REDACTED} ok`] },
      n: 3,
    });
    expect(applyToMessage(filter, 'auth with Bearer abc failed')).toBe(`auth with ${REDACTED} failed`);
  });

  it('applies each action to the matched text', () => {
    const rules = (action: FilterRule['action']): LogFilter => ({ rules: [{ pattern: /fake-token-\w+/, action }] });
    const fields = { s: 'id fake-token-abcd end' };

    expect(filtered(rules('remove'), fields)).toEqual({ s: 'id  end' });
    expect(filtered(rules('redact'), fields)).toEqual({ s: `id ${REDACTED} end` });
    expect(filtered(rules({ mask: 4 }), fields)).toEqual({ s: 'id …abcd end' });
    expect(filtered(rules({ truncate: 4 }), fields)).toEqual({ s: 'id fake… end' });
  });

  it('does not reach the message with a path rule', () => {
    const filter = compileFilter({ rules: [{ path: 'message', action: 'redact' }] });

    expect(applyToMessage(filter, 'plain text')).toBe('plain text');
  });

  it('hides two tokens in one string with a pattern that has no g flag', () => {
    const pattern = /Bearer \S+/;
    const result = filtered({ rules: [{ pattern, action: 'redact' }] }, { s: 'Bearer abc and Bearer xyz' });

    expect(result).toEqual({ s: `${REDACTED} and ${REDACTED}` });
    expect(pattern.flags).toBe('');
  });

  it('gives the same output on the same string twice with one g rule, never using the caller\'s RegExp', () => {
    const pattern = /Bearer \S+/g;
    const filter = compileFilter({ rules: [{ pattern, action: 'redact' }] });
    pattern.lastIndex = 5;

    const first = applyToMessage(filter, 'x Bearer abc');
    const second = applyToMessage(filter, 'x Bearer abc');

    expect(first).toBe(`x ${REDACTED}`);
    expect(second).toBe(first);
    expect(applyFilter(filter, { s: 'x Bearer abc' })).toEqual(applyFilter(filter, { s: 'x Bearer abc' }));
    expect(pattern.lastIndex).toBe(5);
    const [compiled] = filter.rules;
    expect(compiled?.kind === 'pattern' && compiled.pattern).not.toBe(pattern);
    expect(compiled?.kind === 'pattern' && compiled.pattern.flags).toBe('g');
  });
});

describe('applyFilter allow list and reserved fields', () => {
  it('drops the top-level fields an allow list does not list', () => {
    const result = filtered({ allow: ['orderId'] }, { orderId: 'o-1', status: 'paid', secret: 's' });

    expect(result).toEqual({ orderId: 'o-1' });
  });

  it('keeps nested keys of an allowed field', () => {
    const result = filtered({ allow: ['headers'] }, { headers: { a: 1, b: 2 }, other: 3 });

    expect(result).toEqual({ headers: { a: 1, b: 2 } });
  });

  it('never drops the reserved fields', () => {
    const error = new Error('boom');
    const reserved = {
      traceId: 't-1',
      domain: 'Users',
      scope: 'create',
      step: 'insert',
      instanceId: 'i-1',
      entryAt: 42,
      err: error,
    };

    expect(filtered({ allow: [] }, { ...reserved, dropped: true })).toEqual(reserved);
  });

  it('never drops or changes traceId by any rule', () => {
    const result = filtered({
      rules: [
        { path: 'traceId', action: 'remove' },
        { path: '*', action: 'redact' },
        { pattern: /t-1/, action: 'redact' },
      ],
      allow: ['other'],
    }, { traceId: 't-1', other: 'x' });

    expect(result).toEqual({ traceId: 't-1', other: REDACTED });
  });

  it('lets a rule act on a reserved field other than traceId', () => {
    const result = filtered({ rules: [{ path: 'step', action: { truncate: 2 } }] }, { step: 'insert' });

    expect(result).toEqual({ step: 'in…' });
  });
});

describe('stackFilters', () => {
  it('runs the parent\'s rules, then the child\'s', () => {
    const parent = compileFilter({ rules: [{ path: 'a', action: 'redact' }] });
    const child = compileFilter({ rules: [{ path: 'b', action: 'remove' }] });
    const stacked = stackFilters(parent, child);

    expect(stacked.rules).toEqual([...parent.rules, ...child.rules]);
    expect(applyFilter(stacked, { a: 'x', b: 'y', c: 'z' })).toEqual({ a: REDACTED, c: 'z' });
  });

  it('keeps a parent\'s rule however the child is configured', () => {
    const parent = compileFilter({ rules: [{ path: 'headers.authorization', action: 'redact' }] });
    const child = compileFilter({ allow: ['headers'] });

    const result = applyFilter(stackFilters(parent, child), { headers: { authorization: 'Bearer abc' }, x: 1 });

    expect(result).toEqual({ headers: { authorization: REDACTED } });
  });

  it('intersects the allow lists, so a child only narrows', () => {
    const parent = compileFilter({ allow: ['orderId', 'headers'] });
    const child = compileFilter({ allow: ['headers', 'status'] });
    const stacked = stackFilters(parent, child);

    expect([...stacked.allow ?? []]).toEqual(['headers']);
    expect(applyFilter(stacked, { orderId: 'o-1', headers: {}, status: 'paid' })).toEqual({ headers: {} });
  });

  it('keeps the one allow list when only one side has one', () => {
    const listed = compileFilter({ allow: ['a'] });
    const open = compileFilter({});

    expect([...stackFilters(listed, open).allow ?? []]).toEqual(['a']);
    expect([...stackFilters(open, listed).allow ?? []]).toEqual(['a']);
    expect(stackFilters(open, open).allow).toBeUndefined();
  });
});

describe('applyFilter copying', () => {
  it('never changes its input', () => {
    const input = { headers: { authorization: 'Bearer abc' }, items: ['a', 'b'], drop: 1 };
    const snapshot = structuredClone(input);

    const result = filtered({
      rules: [
        { path: 'headers.authorization', action: 'redact' },
        { path: 'items.0', action: 'remove' },
        { path: 'drop', action: 'remove' },
      ],
    }, input);

    expect(input).toEqual(snapshot);
    expect(result.headers).not.toBe(input.headers);
    expect(result.items).not.toBe(input.items);
  });

  it('keeps an own __proto__ key as data, with Object.prototype as the copy\'s prototype', () => {
    const input = JSON.parse('{"__proto__": {"x": 1}, "a": 1}') as object;

    const result = filtered({}, input);

    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual({ x: 1 });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result.a).toBe(1);
    expect((result as { x?: unknown }).x).toBeUndefined();
  });

  it('copies own enumerable keys only', () => {
    const input: Record<string, unknown> = Object.create({ inherited: 1 }) as Record<string, unknown>;
    input.own = 2;
    Object.defineProperty(input, 'hidden', { value: 3, enumerable: false });

    expect(filtered({}, input)).toEqual({ own: 2 });
  });

  it('turns a value seen before on the current path into [circular]', () => {
    const input: Record<string, unknown> = { a: 1 };
    input.self = input;
    const inner: Record<string, unknown> = { b: 2 };
    inner.back = inner;
    input.inner = inner;

    expect(filtered({}, input)).toEqual({ a: 1, self: '[circular]', inner: { b: 2, back: '[circular]' } });
  });

  it('copies a value shared by two branches in both, since neither is on the other\'s path', () => {
    const shared = { v: 1 };

    expect(filtered({}, { a: shared, b: shared })).toEqual({ a: { v: 1 }, b: { v: 1 } });
  });

  it('keeps a value at 8 levels and turns one below 8 levels into [depth]', () => {
    expect(readNested(filtered({}, nested(8, 'leaf')), 8)).toBe('leaf');
    expect(readNested(filtered({}, nested(9, 'leaf')), 9)).toBe('[depth]');
    expect(readNested(filtered({}, nested(9, { deeper: true })), 9)).toBe('[depth]');
  });

  it('passes a live Error through by identity, even at the level where a value becomes [depth]', () => {
    const top = new Error('top');
    const deep = new Error('deep');

    const result = filtered({ rules: [{ pattern: /top|deep/, action: 'redact' }] }, {
      err: top,
      wrapped: nested(8, deep),
      capped: nested(8, 'leaf'),
    });

    expect(result.err).toBe(top);
    expect(readNested(result.wrapped, 8)).toBe(deep);
    expect(readNested(result.capped, 8)).toBe('[depth]');
    expect(top.message).toBe('top');
  });

  it('leaves a live Error a path rule names as it is', () => {
    const failure = new Error('boom');

    expect(filtered({ rules: [{ path: 'cause', action: 'redact' }] }, { cause: failure }).cause).toBe(failure);
  });
});

describe('withFilter', () => {
  const authRule: FilterRule = { path: 'headers.authorization', action: 'redact' };
  const bearerRule: FilterRule = { pattern: /Bearer \S+/, action: 'redact' };

  it('refuses a malformed filter with the TypeError compileFilter throws', () => {
    const logger = recordingLogger(newRecording());
    const rules = [{ path: '', action: 'redact' }] as unknown as FilterRule[];

    expect(() => withFilter(logger, { rules })).toThrow(TypeError);
    expect(() => withFilter(logger, { rules })).toThrow(/^filter rule 0: /);
  });

  it('refuses a malformed filter over a logger it made with the same TypeError', () => {
    const log = withFilter(recordingLogger(newRecording()), { rules: [bearerRule] });
    const rules = [{ path: '', action: 'redact' }] as unknown as FilterRule[];

    expect(() => withFilter(log, { rules })).toThrow(TypeError);
    expect(() => withFilter(log, { rules })).toThrow(/^filter rule 0: /);
  });

  it('returns the same logger for a filter with no rules and no allow list', () => {
    const logger = recordingLogger(newRecording());

    expect(withFilter(logger, {})).toBe(logger);
    expect(withFilter(logger, { rules: [] })).toBe(logger);

    const filtered = withFilter(logger, { rules: [authRule] });

    expect(withFilter(filtered, {})).toBe(filtered);
  });

  it('wraps a logger for an empty allow list, which drops every unreserved field', () => {
    const recording = newRecording();
    const logger = recordingLogger(recording);
    const log = withFilter(logger, { allow: [] });

    expect(log).not.toBe(logger);

    log.info({ orderId: 'o-1', traceId: 't-1' });

    expect(recording.calls[0]?.args).toEqual([{ traceId: 't-1' }]);
  });

  it('filters the call\'s object and message before passing them on', () => {
    const recording = newRecording();
    const log = withFilter(recordingLogger(recording), { rules: [authRule, bearerRule] });

    log.info({ headers: { authorization: 'Bearer abc', accept: 'json' } }, 'sent Bearer abc');

    expect(recording.calls).toEqual([{
      level: 'info',
      args: [{ headers: { authorization: REDACTED, accept: 'json' } }, `sent ${REDACTED}`],
      bound: [],
    }]);
  });

  it('keeps the call\'s shape: a message alone, or an object with no message, stays one argument', () => {
    const recording = newRecording();
    const log = withFilter(recordingLogger(recording), { rules: [bearerRule] });

    log.warn('token Bearer abc');
    log.error({ note: 'Bearer abc' });

    expect(recording.calls.map(call => call.args)).toEqual([[`token ${REDACTED}`], [{ note: REDACTED }]]);
  });

  it('writes each level method at its own level', () => {
    const recording = newRecording();
    const log = withFilter(recordingLogger(recording), { rules: [bearerRule] });

    log.trace('a');
    log.debug('b');
    log.info('c');
    log.warn('d');
    log.error('e');
    log.fatal('f');

    expect(recording.calls.map(call => [call.level, call.args[0]])).toEqual([
      ['trace', 'a'], ['debug', 'b'], ['info', 'c'], ['warn', 'd'], ['error', 'e'], ['fatal', 'f'],
    ]);
  });

  it('leaves the input object unchanged', () => {
    const recording = newRecording();
    const log = withFilter(recordingLogger(recording), { rules: [authRule, bearerRule], allow: ['headers'] });
    const input = { headers: { authorization: 'Bearer abc', accept: 'json' }, orderId: 'o-1', note: 'Bearer abc' };
    const before = structuredClone(input);

    log.info(input, 'sent');

    expect(input).toEqual(before);
    expect(recording.calls[0]?.args[0]).not.toBe(input);
    expect((recording.calls[0]?.args[0] as typeof input).headers).not.toBe(input.headers);
  });

  it('passes an Error given as the object through by identity', () => {
    const recording = newRecording();
    const log = withFilter(recordingLogger(recording), { rules: [bearerRule] });
    const failure = new Error('auth failed: Bearer abc');

    log.error(failure, 'failed Bearer abc');

    expect(recording.calls[0]?.args[0]).toBe(failure);
    expect(recording.calls[0]?.args[1]).toBe(`failed ${REDACTED}`);
  });

  it('filters a child\'s bindings once, freezes them and filters the child\'s calls too', () => {
    const recording = newRecording();
    const log = withFilter(recordingLogger(recording), { rules: [bearerRule] });
    let reads = 0;
    const bindings = {
      get token(): string {
        reads += 1;
        return 'Bearer abc';
      },
      scope: 'charge',
    };

    const child = log.child(bindings);
    child.info({ note: 'Bearer xyz' }, 'one');
    child.info({ n: 2 }, 'two');

    expect(reads).toBe(1);
    expect(recording.childBindings).toEqual([{ token: REDACTED, scope: 'charge' }]);
    expect(Object.isFrozen(recording.childBindings[0])).toBe(true);
    expect(recording.calls.map(call => call.args)).toEqual([[{ note: REDACTED }, 'one'], [{ n: 2 }, 'two']]);
    expect(recording.calls.every(call => call.bound[0] === recording.childBindings[0])).toBe(true);
  });

  it('keeps a parent\'s headers.authorization rule when a child\'s own allow lists headers', () => {
    const recording = newRecording();
    const parent = withFilter(recordingLogger(recording), { rules: [authRule] });
    const child = withFilter(parent.child({ scope: 'charge' }), { allow: ['headers'] });

    child.info({ headers: { authorization: 'Bearer abc' }, orderId: 'o-1' }, 'charged');

    expect(recording.calls).toEqual([{
      level: 'info',
      args: [{ headers: { authorization: REDACTED } }, 'charged'],
      bound: [{ scope: 'charge' }],
    }]);
  });

  it('stacks on a logger it made, so a child only narrows its parent\'s allow list', () => {
    const recording = newRecording();
    const parent = withFilter(recordingLogger(recording), { allow: ['orderId'] });
    const child = withFilter(parent, { allow: ['orderId', 'headers'] });

    child.info({ orderId: 'o-1', headers: { accept: 'json' } });

    expect(recording.calls[0]?.args).toEqual([{ orderId: 'o-1' }]);
  });

  it('stacks rather than nests, so the parent\'s rules run before the child\'s', () => {
    const recording = newRecording();
    const parent = withFilter(recordingLogger(recording), { rules: [{ path: 'note', action: { truncate: 3 } }] });
    const child = withFilter(parent, { rules: [{ path: 'note', action: { mask: 2 } }] });

    child.info({ note: 'abcdef' });

    // truncate then mask: 'abc…' then '…c…'; the child's mask first would give '…ef'.
    expect(recording.calls[0]?.args).toEqual([{ note: '…c…' }]);
  });

  it('ignores a level set over a logger that has none, and reads undefined', () => {
    const logger = recordingLogger(newRecording());
    const log = withFilter(logger, { rules: [bearerRule] }) as Logger & { level?: string };

    log.level = 'debug';

    expect(log.level).toBeUndefined();
    expect('level' in logger).toBe(false);
  });

  it('throws what the inner logger throws when its level cannot be set', () => {
    const logger = Object.freeze({ ...recordingLogger(newRecording()), level: 'warn' });
    const log = withFilter(logger, { rules: [bearerRule] }) as Logger & { level?: string };

    expect(() => {
      log.level = 'debug';
    }).toThrow(TypeError);
    expect(log.level).toBe('warn');
  });
});

/** Loads a fresh copy of the module, as a bundler that splits the core does. */
async function loadCopy(): Promise<typeof import('./log-filter.js')> {
  vi.resetModules();
  return import('./log-filter.js');
}

describe('across two module copies of the core', () => {
  const tokenRule: FilterRule = { pattern: /Bearer \S+/, action: 'redact' };
  /** Rewrites the text {@link tokenRule} looks for, so running it first leaves the token in place. */
  const schemeRule: FilterRule = { pattern: /Bearer/, action: 'redact' };

  it('keeps under a fixed key a function that stacks a plain LogFilter, so versions share it', () => {
    const recording = newRecording();
    const log = withFilter(recordingLogger(recording), { rules: [tokenRule] });

    const maps = globalThis as Record<symbol, WeakMap<Logger, (filter: LogFilter) => Logger> | undefined>;
    const stackOn = maps[Symbol.for('open-tomato.service.filtered-loggers')]?.get(log);
    stackOn?.({ rules: [schemeRule] }).info('sent Bearer abc123');

    expect(recording.calls[0]?.args).toEqual([`sent ${REDACTED}`]);
  });

  it('runs the parent\'s rules first when another copy made the parent', async () => {
    const maker = await loadCopy();
    const scoper = await loadCopy();
    const recording = newRecording();
    const parent = maker.withFilter(recordingLogger(recording), { rules: [tokenRule] });

    scoper.withFilter(parent, { rules: [schemeRule] }).info({ note: 'Bearer abc123' }, 'sent Bearer abc123');

    expect(maker.withFilter).not.toBe(scoper.withFilter);
    expect(recording.calls[0]?.args).toEqual([{ note: REDACTED }, `sent ${REDACTED}`]);
  });

  it('runs them first for a child of the parent too, and filters the child\'s bindings', async () => {
    const maker = await loadCopy();
    const scoper = await loadCopy();
    const recording = newRecording();
    const parent = maker.withFilter(recordingLogger(recording), { rules: [tokenRule] });

    const scope = scoper.withFilter(parent.child({ scope: 'charge' }), { rules: [schemeRule] });
    scope.child({ token: 'Bearer abc123' }).info('sent Bearer abc123');

    expect(recording.childBindings).toEqual([{ scope: 'charge' }, { token: REDACTED }]);
    expect(recording.calls[0]?.args).toEqual([`sent ${REDACTED}`]);
  });

  it('keeps the order over three filters when two copies take turns', async () => {
    const maker = await loadCopy();
    const scoper = await loadCopy();
    const recording = newRecording();
    const root = maker.withFilter(recordingLogger(recording), { rules: [{ pattern: /a/, action: 'redact' }] });
    const domain = scoper.withFilter(root, { rules: [{ pattern: /\[redacted\]/, action: { truncate: 4 } }] });
    const scope = maker.withFilter(domain, { rules: [{ pattern: /\[red…/, action: { mask: 3 } }] });

    scope.info('a');

    // Each rule matches only what the one before it wrote: '[redacted]', then '[red…', then '…ed…'.
    expect(recording.calls[0]?.args).toEqual(['…ed…']);
  });

  it('returns the logger itself for an empty filter when another copy made it', async () => {
    const maker = await loadCopy();
    const scoper = await loadCopy();
    const log = maker.withFilter(recordingLogger(newRecording()), { rules: [tokenRule] });

    expect(scoper.withFilter(log, {})).toBe(log);
  });
});

describe('explainFilter', () => {
  it('refuses a malformed filter with the TypeError compileFilter throws', () => {
    const rules = [{ path: 'a', action: 'hide' }] as unknown as FilterRule[];

    expect(() => explainFilter({ rules }, {})).toThrow(/^filter rule 0: /);
  });

  it('reports a misspelled path as unmatched beside a matching rule', () => {
    const result = explainFilter({
      rules: [
        { path: 'headers.authorization', action: 'redact' },
        { path: 'headers.authorisation', action: 'redact' },
      ],
    }, { headers: { authorization: 'Bearer abc' } });

    expect(result).toEqual([{ rule: 0, matched: true }, { rule: 1, matched: false }]);
  });

  it('does not count what the filter never reaches: a field the allow list drops, or traceId', () => {
    const result = explainFilter({
      rules: [
        { path: 'card.number', action: { mask: 4 } },
        { path: 'traceId', action: 'redact' },
        { path: 'orderId', action: 'redact' },
      ],
      allow: ['orderId'],
    }, { card: { number: '4111111111111111' }, traceId: 't-1', orderId: 'o-1' });

    expect(result).toEqual([
      { rule: 0, matched: false },
      { rule: 1, matched: false },
      { rule: 2, matched: true },
    ]);
  });

  it('reports a pattern rule by whether it matched text in any string value', () => {
    const result = explainFilter({
      rules: [
        { pattern: /Basic \S+/, action: 'redact' },
        { pattern: /Bearer \S+/, action: 'redact' },
        { path: 'items.*.token', action: 'remove' },
      ],
    }, { items: [{ token: 't1', note: 'sent Bearer abc' }] });

    expect(result).toEqual([
      { rule: 0, matched: false },
      { rule: 1, matched: true },
      { rule: 2, matched: true },
    ]);
  });

  it('leaves the sample unchanged', () => {
    const sample = { headers: { authorization: 'Bearer abc' } };

    explainFilter({ rules: [{ path: 'headers.authorization', action: 'remove' }] }, sample);

    expect(sample).toEqual({ headers: { authorization: 'Bearer abc' } });
  });
});
