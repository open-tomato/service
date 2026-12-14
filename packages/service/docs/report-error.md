# report-error

`reportError(error, options)` is the one reporting rule for an error a
transport is about to answer. It formats the error, calls `errors.onError`
once, writes the one log line for the error, and says whether the adapter
answers it or rethrows it. The module imports no framework and no Node API.
It takes the logger and the formatter as values, and it marks an escalated
error through `escalation.ts`.

## Why one rule in the core

Every adapter answers errors, so every adapter needs the same decisions: what
the body says, what the tracker hears, what the log says, and whether the
caller gets the error back. Writing them once in the core keeps the answers
the same under Express and MCP.

The shape is the one TanStack Query uses: a `QueryClient` takes
`throwOnError` and an `onError` when it is instantiated, and that config
applies to every query. A service's `errors` config does the same for every
error the service answers. Absorbed mode is the last line of defence: the
error handler that catches what no route did. The error happens once, and it
is logged where it is handled.

Four alternatives were rejected:

- **An `escalated` flag on `AppError` alone.** A library's `TypeError` carries
  no flag, so a host's error middleware cannot tell that the service escalated
  it, and would log every foreign 5xx a second time. See `escalation.md`.
- **Awaiting `onError`.** A slow tracker would slow every error response.
- **Log and rethrow.** The error is logged once, where it is handled. A catch
  that logs and rethrows writes a second line for the same fault.
- **`throwOnError` in MCP.** No team code calls a tool, so the flag would add
  nothing there. The MCP adapter refuses it.

## The four steps

1. **Format.** The body comes from `errors.format`, else the adapter's own
   formatter, else `toErrorResponse`. A formatter that throws is replaced by
   `toErrorResponse` for this error, and nothing else is written for it.
2. **Hook.** `errors.onError(error, ctx)` runs once. `ctx` holds the trace id,
   the identity, the transport, the entry point, the status and the code. A
   promise it returns is not awaited.
3. **Log.** One line, with `err`, `status` and `code`. An absorbed 5xx is
   written at `error`, with the body's message; the real error is under
   `err`, since a 5xx body is generic. An absorbed 4xx is written at `warn`.
   An escalated error is written at `warn`, with the message
   `escalating as configured`.
4. **Outcome.** An absorbed error comes back as
   `{ kind: 'absorbed', response }`. An escalated one comes back as
   `{ kind: 'escalated', error, response }`, with `error` the same object that
   was thrown, and it is marked.

## When reporting fails, the answer still goes out

- A throwing or rejecting `onError` writes one `warn` line, `onError failed`,
  with the hook's error under `err`. The response still goes out, and that
  line says why the report is missing.
- A throwing formatter falls back to `toErrorResponse`, as step 1 says.
- A throwing logger is ignored. The outcome still comes back.

## Edge cases

- **A failing `onError` adds a line.** The error gets its one line, and the
  hook's failure gets its own `onError failed` line, because they are two
  faults. Each error goes through `reportError` once, so the error is not
  logged twice.
- **A thrown string escalates unmarked.** The outcome is `escalated`, so the
  adapter rethrows the string, but `isEscalated` reads `false` for it.
  `escalation.md` has the reason.
- **An escalated `TypeError` has no `escalated` field in its JSON**, because
  only `AppError` carries the getter. `isEscalated` reads `true` for it.

## How it is tested

`src/report-error.test.ts` starts with the failures: a formatter that throws,
an `onError` that throws or rejects, a logger whose every method throws, and
a `TypeError` carrying a secret, which must not reach the body. Then come the
formatter's order, the promise that `onError` does not await, the log level
of each outcome, and escalation. `src/errors-config.integration.test.ts`
parses a `BaseServiceConfigSchema` with `throwOnError` and runs the rule on
the parsed config, so the schema and the rule are checked together.

## Usage

Report a `TypeError` as an absorbed error, with a hook that sees it:

```ts
import { createConsoleLogger, reportError } from '@open-tomato/service';

const logger = createConsoleLogger('orders');

const outcome = reportError(new TypeError('connection refused'), {
  logger,
  errors: {
    onError: (error, ctx) => {
      console.log('reported', ctx.status, ctx.code);
    },
  },
  context: { transport: 'http', entry: { method: 'POST', path: '/orders' } },
});

console.log(outcome.kind, outcome.response.body.code);
// reported 500 INTERNAL_ERROR, then one error line on console.error
// absorbed INTERNAL_ERROR
```

With `throwOnError`, the same call returns the error unchanged, so the caller
can rethrow it:

```ts
import { createConsoleLogger, reportError } from '@open-tomato/service';

const logger = createConsoleLogger('orders');
const failure = new TypeError('connection refused');

const outcome = reportError(failure, {
  logger,
  errors: { throwOnError: true },
  context: { transport: 'http', entry: { method: 'POST', path: '/orders' } },
});

if (outcome.kind === 'escalated') {
  console.log(outcome.error === failure); // true: the same object
}
// one warn line on console.warn: 'escalating as configured'
```
