# logger

The `Logger` interface every package writes through, a dependency-free
`createConsoleLogger`, and the breadcrumb fields that say where a record
came from.

## The breadcrumb hierarchy

A record may carry four breadcrumb fields, each named by a constant so no
package spells the field as a string literal:

| Field | Constant | Set by | Bound |
|---|---|---|---|
| `traceId` | `TRACE_ID_FIELD` | the adapter, per request | yes |
| `domain` | `DOMAIN_FIELD` | `inDomain(logger, 'Users')`, when a domain's logger is made | yes |
| `scope` | `SCOPE_FIELD` | `scoped(logger, 'create')`, at an entry point of a file's workflow | yes |
| `step` | `STEP_FIELD` | each call's context object | never |

`traceId`, `domain` and `scope` are bound with `child`, so every record the
child writes carries them. The step is never bound: it goes in the context
object of the one call it describes, so the next call on the same logger
carries no step unless it passes its own.

```ts
import type { Logger } from '@open-tomato/service';

declare const log: Logger;
log.info({ step: 'insert', userId: 'u-1' }, 'user created');
```

`LogBreadcrumb` types the four fields, each an optional string.

An adapter adopts a trace id from a request (its `x-request-id`) only when
`isTraceId` accepts it: a string matching `TRACE_ID_PATTERN`,
`/^[A-Za-z0-9._:-]{1,64}$/`. That admits a UUID and a W3C `traceparent`
value (55 characters) and keeps spaces and control characters, such as ESC,
out of the logs. Anything else is replaced by an id the adapter makes.

`inDomain` and `scoped` both return a child, and a child's bindings win
over its parent's: calling `inDomain` on a domain logger replaces the domain
and keeps the trace id and the scope, and scoping a scoped logger replaces
the scope and keeps the trace id and the domain. Neither touches the logger
it was given.

## Filter rules on a scope

`scoped` and `inDomain` take an optional third argument, `{ filter }`, a
`LogFilter` from `log-filter.ts`. With it, the child is wrapped with
`withFilter`, so its rules apply to every record it and its children write,
stacked on any rules its parent applies; a child can only add rules and
narrow an allow list, never undo one. With two arguments, or with a filter
that holds no rules and no allow list, they return the plain child, exactly
as before. The wrapped child keeps the plain child's `level`: reading it
gives the child's current one, and setting it sets the child's, where the
child has one (`log-filter.md`).

```ts
import { createConsoleLogger, scoped } from '@open-tomato/service';

const log = scoped(createConsoleLogger('billing'), 'charge', {
  filter: { rules: [{ path: 'headers.authorization', action: 'redact' }] },
});
log.info({ headers: { authorization: 'Bearer abc' } }, 'charged');
// carries scope: 'charge', headers: { authorization: '[redacted]' }
```

`createConsoleLogger` takes the same `filter` as an option: its bindings are
filtered once, and every call and every child pass through the rules.
`level` and `service` are added after the filter, so no allow list drops
them. The rules do not reach `err` on the console logger: a live `Error`,
passed as the object or under `err`, reaches the sink unchanged, so a path
such as `err.message` or a pattern matching the error's text leaves it as
thrown.

`ENTRY_AT_FIELD` names the `entryAt` field, which carries when the request
or tool call being logged began; no allow list drops it.

## Case convention

The domain is in PascalCase (`Users`); the scope and the step are in
camelCase (`create`, `insert`). `scoped(logger, scope)` writes the scope
as given; the domain comes from `inDomain`, so a domain's entry point reads
`scoped(inDomain(logger, 'Users'), 'create')`.

## How it is tested

`src/logger.test.ts` writes through `createConsoleLogger` into a recording
sink and checks each record's fields: that `inDomain` and `scoped` leave
the logger they were given unchanged, that a record carries the `domain`
or `scope` bound on it, that `inDomain` then `scoped` give `domain` and
`scope` as two fields, that a second `scoped` replaces the scope and keeps
the domain, that a second `inDomain` replaces only the domain, that a call's
`step` reaches only its own record and the next record carries none, and
that the constants name the fields `traceId`, `domain`, `scope`, `entryAt` and
`step`. With a recording `Logger` stub it checks that `scoped` and
`inDomain` with two arguments, or with an empty filter, return the very child
`child` returned; through the console logger, that a scope's filter changes
its own records and not its parent's, and that an allow list on a child
cannot undo its parent's `redact`. Over a stub whose child has a `level`, it
checks that a filtered `scoped` and `inDomain` logger reads that level,
follows a later change of it, and writes a set one through. For `createConsoleLogger`'s `filter` it
checks that a live `err` reaches the sink as the same object whatever the
rules name, that an empty filter wraps nothing, that the bindings, the
fields and the message are filtered, and that a malformed filter throws a
`TypeError`. It checks `isTraceId` too: a UUID, a 55-character `traceparent` and a
64-character id are admitted; an empty one, a 65-character one, one with a
space or an escape, and a non-string are refused. `src/index.test.ts` pins
their exports, `TRACE_ID_PATTERN`, `isTraceId` and `ENTRY_AT_FIELD` included.

## Usage

```ts
import { createConsoleLogger, inDomain, TRACE_ID_FIELD } from '@open-tomato/service';

const users = inDomain(createConsoleLogger('users'), 'Users');
const log = users.child({ [TRACE_ID_FIELD]: 't-1' });
log.info({ step: 'insert' }, 'user created');
// carries traceId: 't-1', domain: 'Users', step: 'insert'
```
