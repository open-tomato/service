# upstream

A service that calls a peer gets two kinds of 4xx. One is its own answer to
its caller, such as a `NotFoundError` a route throws. The other is the
peer's answer to the service, carried by whatever the client throws. Only
the first says the caller did something wrong.

`createHttpClient` marks what its calls throw with `markUpstream`, and
`toErrorResponse` reads the mark with `isUpstream`: a marked error that
would answer a 4xx answers a generic 502. Neither function is exported from
the entry.

## Why a mark and not a rule on the error

The error alone does not say where it came from: a peer's 404 and a
service's own 404 can carry the same fields. Three alternatives were
rejected:

- **Trusting a 4xx only from an `AppError` or an error marked
  `expose: true`.** Express's router throws a 400 with no `expose` for a
  path that does not decode, so a malformed URL would answer 500.
- **A helper that turns a peer's failure into a 502.** Each client wrapper
  would have to use it, and one that forgets still leaks.
- **Documenting the rewrap in each route.** The same, once per route.

## What is marked

- **Any object a method of the client throws**, frozen or not, after the
  retries and the breaker. The error itself is not changed, and the caller
  catches the same object.
- **That includes an error from a callback** the method runs, such as the
  body of a transaction, and one the service catches, edits and throws
  again. The mark follows the object, so throw an `AppError` or a new error
  for an answer of the service's own.
- **Not an `AppError`.** A client throws one on purpose, as this service's
  answer, so it keeps its status.
- **Not a primitive**, which a `WeakSet` cannot hold. It carries no status
  either, so it answers 500.
- **Not an error from outside a client.** A bare `fetch` in a route is not
  covered: wrap it with `createHttpClient`, or throw an `AppError`. Nor is a
  method of an object the client holds or returns, since the client wraps
  its own methods alone.

The mark changes what `toErrorResponse` answers. Under
`errors.throwOnError` an Express service passes the error itself to the
host app, whose own handler decides what its caller sees.

## One set for every copy of the core

A bundler can load the core more than once in a process. Next.js does: it
gives `instrumentation.ts` and the routes separate copies, so the client is
made in one and its error is answered in another. A set held by the module
would be empty in the second copy, so the set lives on `globalThis` under a
`Symbol.for` key.

For the same reason the `AppError` rule is applied when the error is marked.
A client and the error classes its methods throw are normally imported by
the same file, so from one copy, while the copy that answers may hold
another `AppError`, for which `instanceof` reads `false`. An install that
holds two versions of the core can still mix them: an `AppError` from the
other version is marked like any error, and answers 502.

## How it is tested

`src/upstream.test.ts` covers the mark: unmarked values, a primitive, a
frozen error that gains no property, and an object with the same fields as a
marked one. It then loads the core twice with `vi.resetModules()` and makes
the client in one copy and the answer in the other: a peer's 404 answers
502, and a `NotFoundError` thrown on purpose keeps its 404.
`src/error-response.test.ts` covers the answers through a real client. The
adapters check theirs in `errors.integration.test.ts` of `service-express`
and `tool-calls.test.ts` of `service-mcp`.
