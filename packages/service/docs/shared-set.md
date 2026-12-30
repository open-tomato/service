# shared-set

A bundler can load the core more than once in a process. Next.js does: it
gives `instrumentation.ts` and the routes separate copies. With an eager
start, `register()` creates the clients in one copy, and a route answers
their errors with the other.

A module's own state and classes are not shared between copies. A `WeakSet`
one copy fills is empty in the other, and `instanceof` reads `false` for an
error of the other copy's class. `sharedWeakSet(key)` returns one set for the
whole process, held on `globalThis` under `Symbol.for(key)`. It is not
exported from the entry.

## What uses it

| Set | Filled by | Read by |
|---|---|---|
| the peer's errors | `createHttpClient` | `toErrorResponse` |
| the breaker's errors | the `CircuitOpenError` constructor | `instanceof CircuitOpenError` |
| the escalated errors | `reportError` | `isEscalated`, `AppError.escalated` |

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

The sets are shared between copies that have them. Next to a copy of core
2.3.0, which has only the first, the other two checks answer as they did
before.

## What is still per copy

- **`instanceof AppError`** and its subclasses. `toErrorResponse` reads the
  fields of an `AppError` from another copy instead. A 4xx answers with its
  own status, code, message and details, and an overridden `toJSON` is not
  called. One with a 5xx status keeps the status and loses its own code and
  message to the generic ones.
- **An error class of the service's own**, when `instrumentation.ts` and a
  route both load the file that defines it.
- **The record of filtered loggers.** `withFilter` given a logger that another
  copy filtered wraps it instead of stacking the rules, so the child's rules
  run before the parent's. A child rule that changes the text a parent's
  pattern looks for can then keep the parent from matching.

## How it is tested

`src/shared-set.test.ts` checks one set per key, and the same set from a
second copy of the module. The two-copy cases of each user are in its own
test file: `circuit-breaker.test.ts`, `escalation.test.ts` and
`upstream.test.ts` load the core twice with `vi.resetModules()`, make the
error in one copy and read it in the other. `upstream.test.ts` also pins the
key core 2.3.0 uses for its set.
