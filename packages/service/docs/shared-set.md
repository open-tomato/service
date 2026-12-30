# shared-set

A bundler can load the core more than once in a process. Next.js does: it
gives `instrumentation.ts` and the routes separate copies. With an eager
start, `register()` creates the clients in one copy, and a route answers
their errors with the other.

A module's own state and classes are not shared between copies. A `WeakSet`
one copy fills is empty in the other, and `instanceof` reads `false` for an
error of the other copy's class. `sharedWeakSet(key)` returns one set for the
whole process, held on `globalThis` under `Symbol.for(key)`.
`sharedWeakMap(key)` does the same for a `WeakMap`. Neither is exported from
the entry.

## What uses them

| Set or map | Filled by | Read by |
|---|---|---|
| the peer's errors | `createHttpClient` | `toErrorResponse` |
| the breaker's errors | the `CircuitOpenError` constructor | `instanceof CircuitOpenError` |
| the escalated errors | `reportError` | `isEscalated`, `AppError.escalated` |
| the filtered loggers | `withFilter` | `withFilter` |

## Why `instanceof` itself reads the set

`CircuitOpenError` defines `Symbol.hasInstance`, the method JavaScript calls
to answer `instanceof`. `zod` does the same for `ZodError`. Two alternatives
were rejected:

- **A check inside `toErrorResponse` alone.** The response would be right,
  and a route that catches `CircuitOpenError` to answer from a fallback would
  still miss it.
- **`serverExternalPackages` in the Next.js config**, which makes Next.js
  load one copy. It works, and every app would have to add it.

A subclass of `CircuitOpenError` keeps the usual check of its own prototype,
so the parent's errors are not read as the subclass's.

Copies share the sets and the map they both have. Core 2.3.0 has only the
first set, and 2.3.1 has the three sets without the map. Next to one of
those, a check on what it lacks answers as it did before.

## Why the logger map holds functions

`withFilter` stacks a scope's rules on the ones a filtered logger already
has, so it has to know that logger's rules. The map could hold the rules and
the logger under them. It holds a function instead, made by the copy that
filtered the logger, which takes the new filter and returns the stacked
logger. Two things follow:

- **The copy that filtered the logger applies its rules.** Two copies can be
  two versions, and an older one given the rules would skip a kind it doesn't
  know, without an error. The function takes a plain `LogFilter`, and a
  version that doesn't know one of its rules throws a `TypeError`. A field of
  the filter itself that it doesn't know is ignored, so a new field on
  `LogFilter` needs a new key for the map.
- **The logger under the filter stays private.** It writes without the
  rules, and `globalThis` is readable by any code in the process.

## What is still per copy

- **`instanceof AppError`** and its subclasses. `toErrorResponse` reads the
  fields of an `AppError` from another copy instead. A 4xx answers with its
  own status, code, message and details, and an overridden `toJSON` is not
  called. One with a 5xx status keeps the status and loses its own code and
  message to the generic ones.
- **An error class of the service's own**, when `instrumentation.ts` and a
  route both load the file that defines it.

## How it is tested

`src/shared-set.test.ts` checks one set and one map per key, and the same
ones from a second copy of the module. The two-copy cases of each user are in
its own test file, which loads the core twice with `vi.resetModules()`:

- `circuit-breaker.test.ts`, `escalation.test.ts` and `upstream.test.ts` make
  the error in one copy and read it in the other. `upstream.test.ts` also
  pins the key core 2.3.0 uses for its set.
- `log-filter.test.ts` filters a logger in one copy and adds a scope's rules
  in the other. The child's rule rewrites the text the parent's pattern looks
  for, so the token stays in the record unless the parent's runs first. The
  file also pins the map's key and what the map holds.
