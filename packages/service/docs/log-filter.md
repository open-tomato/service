# log-filter

The filter engine a logger scope applies to what its records carry: rules
that hide, mask or shorten a value, or the text a pattern matches, and an
allow list of top-level fields. The module imports no framework and no
Node API, so `createConsoleLogger`, the `service-logger` root and any
other `Logger` share one set of rules.

## Why a scope owns its rules

A scope filters what it writes the way it owns its bindings. The rules
belong to the logger that holds them, and every child that logger makes
inherits them. A shared package can scope its logger with its own rules,
and each service adds rules on top; a service cannot remove the package's,
because a child can only add rules and narrow an allow list.

Rules act on a copy. The caller's object is never changed, so the same
object can be logged through a scope and through a logger without rules.

Two designs were rejected:

- A pattern over the whole serialized line can break the JSON. Patterns
  act on string values and on the message, never on the line.
- pino's `redact` is fixed when the logger is created, and the console
  logger has no equivalent. Scope rules have to work on both.

## Paths and patterns

A rule is one of two shapes.

- `{ path, action }`. The path names keys separated by dots, so
  `headers.authorization` names `authorization` inside `headers`. `*` stands
  for exactly one key, array indices included, so `items.*.token` reaches
  the `token` of every element. A path with no dot names a top-level field.
- `{ pattern, action }`. The pattern is a `RegExp`, and it acts on the
  matched text inside every string value, the message included. A path rule
  never reaches the message.

`compileFilter` copies each pattern with the `g` flag added, so every match
in a string is acted on, even when the caller's pattern has no `g`. The
caller's `RegExp` is never used, so its `lastIndex` never carries state from
one call to the next.

## Actions

| Action | On a path | On a pattern's match |
|---|---|---|
| `'remove'` | deletes the key, or drops the array element | deletes the matched text |
| `'redact'` | the value becomes `'[redacted]'` | the match becomes `'[redacted]'` |
| `{ mask: N }` | `'…'` and the last N characters | the match becomes `'…'` and its last N characters |
| `{ truncate: N }` | the first N characters and `'…'` | the match keeps its first N characters and `'…'` |

- `mask` on a string of N characters or fewer is redacted, so a mask never
  shows a whole value: `mask: 4` turns `tok_1234abcd` into `…abcd`, and
  `abc` into `[redacted]`.
- `truncate` on a string of N characters or fewer is left as it is.
- `mask` and `truncate` on a value that is not a string act as `redact`.
- Characters are counted as code points, so one emoji counts as one.
- `N` must be a positive integer, or `compileFilter` throws.

## The allow list

`allow` drops every top-level field it does not list. Seven fields are never
dropped: `traceId`, `domain`, `scope`, `step`, `instanceId`, `entryAt` and
`err`. `traceId` is also never changed by a rule, even one that names it.
A rule can still act on the other six.

## Stacking a child's filter

`stackFilters(parent, child)` gives the parent's rules followed by the
child's, and intersects the two allow lists. When only one side has an
allow list, that list is kept. So a child cannot undo a parent's rule: a
child that allows a key its parent hid still gets the key hidden, because
the parent's rule runs first.

`withFilter` stacks on its own: given a logger it made, it wraps the same
underlying logger with the stacked filter rather than nesting a second
wrapper. The parent's rules and the child's both apply, once each.

The order is what keeps a secret hidden. Take a parent that redacts
`/Bearer \S+/` and a child that redacts `/Bearer/`. Nested, the child would
run first and turn `Bearer abc123` into `[redacted] abc123`, which the
parent's pattern no longer matches, so the token would be written.

Stacking also holds when another copy of the core made the logger, as in a
Next.js app, where `instrumentation.ts` and the routes each load one.
`shared-set.md` describes how. Next to a copy of core 2.3.1 or earlier, it
nests as before.

## Applying a filter

`applyFilter(filter, fields)` returns the filtered copy, and never changes
`fields`.

- Own enumerable keys only. Each key is written with `Object.defineProperty`,
  so a key spelled `__proto__` stays a data key, and the copy's prototype is
  `Object.prototype`.
- A value seen earlier on the current path becomes `'[circular]'`. A value
  shared by two branches is copied in both, since neither is on the other's
  path.
- The top-level fields are level 1. A value nested past level 8 becomes
  `'[depth]'`.
- A live `Error` passes through by identity at any depth, and a `Date` is
  returned as it is.

`applyToMessage(filter, message)` runs the pattern rules over a message and
nothing else.

`withFilter(logger, filter)` returns a `Logger`. Each level method filters
the object with `applyFilter` and the message with `applyToMessage`. An
`Error` passed as the object goes through unchanged. A filter with no rules
and no allow list returns `logger` itself, so an empty filter costs nothing.
Fields that `logger` bound before it was wrapped are not filtered.

The wrapper's `level` is an accessor over the logger it wraps, not a copy:
reading it gives that logger's current `level`, and setting it sets the
level there. The core's `Logger` interface declares no `level`, but pino and
`service-logger` have one, and code that reads it must not lose it because a
scope added a filter. Over a logger with no `level`, such as the console
logger, it reads `undefined`, and setting it does nothing rather than add a
property that changes no output. When the wrapped logger refuses the value,
its error is thrown.

## Explaining a filter

`explainFilter(filter, sample)` runs the rules over a sample record and
returns one entry per rule, in order: its index, and whether it matched. A
path rule matched when the sample holds a key at its path. A pattern rule
matched when its pattern matched text in a string value.

It is the way to find a typo. A path such as `headers.authorisation` hides
nothing, and it looks safe until a credential leaks. `explainFilter` reports
it as unmatched beside the rule that matched.

What the filter never reaches is not searched: a field the allow list drops,
`traceId`, the inside of a live `Error`, and a value nested past level 8,
which a pattern rule does not search. A path rule that names a key past
level 8 is still reported as matched. The allow list is not a rule, so it
is not reported.

## Refused rules

`compileFilter` throws a `TypeError` that names the rule's index when:

- a rule has neither or both of `path` and `pattern`;
- a path is empty, or has an empty key between two dots;
- a pattern is not a `RegExp`;
- the action is not `'remove'`, `'redact'`, `{ mask: N }` or
  `{ truncate: N }`, or `N` is not a positive integer;
- `rules` is not an array, or `allow` is not an array of strings.

`withFilter` and `explainFilter` take a `LogFilter` and compile it first, so
they throw the same `TypeError`; so does `createConsoleLogger` when its
`filter` option is malformed. `applyFilter`, `applyToMessage` and
`stackFilters` take a `CompiledFilter` from `compileFilter` and do no
validation of their own.

## How it is tested

`src/log-filter.test.ts` calls the engine directly. Its cases refuse each
malformed rule shape before the accepted ones, then cover each rule kind
and each action; the allow list and the reserved fields; stacking, with
the allow lists intersected; the copy's own keys, `__proto__`, circular
and deep values, and a live `Error`; `withFilter` over a recording
`Logger` stub, with the call's object and message filtered, the input
left unchanged, a child's bindings filtered once, a `level` set over a
logger that has none ignored, and one set over a frozen logger throwing;
stacking across two copies of the module, with the parent's rules first; and
`explainFilter`, including a misspelled path reported as unmatched.

`src/log-filter.integration.test.ts` runs the same rules through
`createConsoleLogger` into a recording sink. It checks a `Bearer` token in
the message, a `mask: 4` rule on a card number, a child whose allow list
keeps `headers` still writing `[redacted]`, and a `traceId` that an allow
list omits still being written.

`src/index.test.ts` pins the exports, `REDACTED`, `withFilter` and
`explainFilter` included.

## Usage

Apply a rule to a copy of a call's fields:

```ts
import { applyFilter, compileFilter } from '@open-tomato/service';

const filter = compileFilter({
  rules: [{ path: 'card.number', action: { mask: 4 } }],
});
applyFilter(filter, { card: { number: '4111111111111111' } });
// { card: { number: '…1111' } }
```

Hide a token in the message:

```ts
import { applyToMessage, compileFilter } from '@open-tomato/service';

const filter = compileFilter({
  rules: [{ pattern: /Bearer \S+/, action: 'redact' }],
});
applyToMessage(filter, 'sent Bearer abc'); // 'sent [redacted]'
```

Stack a child's allow list on a parent's redaction; the redaction holds:

```ts
import { applyFilter, compileFilter, stackFilters } from '@open-tomato/service';

const parent = compileFilter({
  rules: [{ path: 'headers.authorization', action: 'redact' }],
});
const child = compileFilter({ allow: ['headers'] });
applyFilter(stackFilters(parent, child), {
  headers: { authorization: 'Bearer abc' },
});
// { headers: { authorization: '[redacted]' } }
```

Find a typo in a path:

```ts
import { explainFilter } from '@open-tomato/service';

explainFilter({
  rules: [
    { path: 'headers.authorization', action: 'redact' },
    { path: 'headers.authorisation', action: 'redact' },
  ],
}, { headers: { authorization: 'Bearer abc' } });
// [{ rule: 0, matched: true }, { rule: 1, matched: false }]
```
