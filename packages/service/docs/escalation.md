# escalation

`isEscalated(error)` reads whether a service rethrew an error unchanged,
because it is configured with `errors.throwOnError`. The record is a
`WeakSet` in the core, keyed by the error's identity, and the error itself is
never changed. `reportError` marks an escalated error; `isEscalated` is
exported from the entry, and `AppError` reads the same record through its
`escalated` getter.

The copies of the core in a process share the set, through `sharedWeakSet`.
In Next.js a route escalates an error in one copy, and `onRequestError` in
`instrumentation.ts` reads `isEscalated` from another.

## Why a set and not a field

The rejected alternative was an `escalated` flag on `AppError` alone. A
library's `TypeError` carries no such flag, so a host's error middleware could
not tell that the service had escalated it. The host would log every foreign
5xx that a service escalated a second time: once where the service reported
it, and once where the host caught it.

A set keyed by identity covers any object the service rethrows, whatever its
class, and it adds nothing to the error.

## What can be marked

- **Any object or function**, frozen or not, is marked.
- **A primitive** cannot be a key of a `WeakSet`. A thrown string or number is
  left unmarked, so `isEscalated` reads `false` for it.
- **Marking adds no property.** A marked error serializes exactly as it did
  before it was marked.

## Reading it

- `isEscalated(error)` reads `true` for a marked object and `false` for
  anything else.
- `AppError.escalated` is the same read. It sits on the prototype, so neither
  `JSON.stringify` nor `toJSON` writes it, and a response body never carries
  it.
- A foreign error, such as a library's `TypeError`, has no `escalated` field
  in its JSON, and `isEscalated` still reads `true` for it.

## How it is tested

`src/escalation.test.ts` covers the primitives first: a thrown string and a
thrown number stay unmarked. Then an unmarked object reads `false`, a frozen
object and a function are marked, and a marked `TypeError` is the same object
with no own property added. The last case marks an error in one copy of the
module and reads it in another. `src/errors.test.ts` has an
`AppError escalated` block: it reads `false` unmarked, is not written by
`JSON.stringify`, and reads `true` once marked.

## Usage

A wrapping package reports an error through the core, then reads the outcome
and the error's mark. An object escalates as `true`, and a thrown string
escalates as `false`:

```ts
import { createConsoleLogger, isEscalated, reportError } from '@open-tomato/service';

const logger = createConsoleLogger('orders');
const context = { transport: 'http', entry: { method: 'GET', path: '/orders' } } as const;

function report(error: unknown): void {
  const outcome = reportError(error, { logger, errors: { throwOnError: true }, context });
  if (outcome.kind === 'escalated') {
    console.log(isEscalated(outcome.error));
  }
}

report(new TypeError('boom')); // true
report('boom'); // false: a string cannot be marked
```

An `AppError` reads its own mark through `escalated`, and its JSON is the
same as before:

```ts
import { AppError, isEscalated } from '@open-tomato/service';

const notFound = new AppError({ message: 'order not found', statusCode: 404, code: 'NOT_FOUND' });

console.log(notFound.escalated); // false: nothing marked it
console.log(isEscalated(notFound)); // false
console.log(JSON.stringify(notFound)); // {"code":"NOT_FOUND","message":"order not found"}
```
