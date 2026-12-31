# error-handler

`createErrorHandler(logger, formatOrOptions)` is the Express error middleware
that `createService` mounts last, after the built-in routes, the plugins and
`register`, so an error from any route reaches it. Each error goes through the
core's `reportError`, which formats it, calls `errors.onError` once and writes
the one line for it. The handler then answers the error, or passes it on to
the host app. The Express side only reads the request and writes the response;
the rule itself is the core's.

## Where it sits

`createService` mounts the handler after `register`, and listens after that.
A host app that wants escalated errors mounts its own error middleware on the
app `createService` resolves to, which places it after the service's handler.
A host handler added inside `register` runs before the service's handler, so
it sees an error before the service has reported it, and an error it answers
never reaches the service's handler.

## Two ways to call it

The second argument is either a formatter, the original form, or the options
object `createService` passes: `{ errors, formatError, identity }`. A bare
formatter is the same as `{ formatError: formatter }`. With no second
argument, the core's `toErrorResponse` answers.

## formatError is the alias of errors.format

`formatError` is the alias of `errors.format` until the next major, when it
goes. Until then both are accepted, and `errors.format` wins when both are
set. Only when `errors.format` is absent does the handler use `formatError`,
and it passes it to `reportError` as the fallback formatter. A formatter that
throws gets `toErrorResponse`'s answer for that error, and nothing else is
written for it.

## What the handler passes to reportError

- The transport, `http`, and the entry point, the request's method and path.
- The trace id, from `req.id` when it is a string. pino-http sets it under
  `createService`; a bare app may have none, and then the context has none.
- The identity, when `createService` gave one, so `onError` can tag its report
  with the revision.
- The logger the line goes through: `req.log` when it is a logger, an object
  with an `error` function, and the service logger otherwise.
- The error, as it was thrown, with one exception: an error a body parser
  raised is replaced by one without the request's raw body. `body-error.md`
  has the rule and the reasons.

## Which logger writes the line

Under `createService`, pino-http sets `req.log`, a child of the service logger
bound with the request's `traceId`, and the `entryAt` middleware binds
`entryAt` on it (see `middleware.md`). The handler writes through it, so the
error's line carries the request's `traceId` and `entryAt`, and the terminal
draws it with `+Nms`. It falls between the request's entry record and its
closing record. A bare Express app with no pino-http has no `req.log`, and the
line goes through the service logger given to `createErrorHandler`, with no
`traceId` or `entryAt` bound.

## Absorbed and escalated

An absorbed error is answered with `res.status(...).json(body)`. Its line is
written at `error` for a 5xx, with the body's message, and at `warn` for
anything lower; the line carries `err`, `status` and `code`.

An escalated error, with `errors.throwOnError: true`, is written as one `warn`
line, `escalating as configured`, with the same fields. The handler writes no
response. It calls `next` with the error, which is the same object that was
thrown, so the host app's error middleware receives it unchanged. For a body
parser's error it is the replacement from `body-error.md`, which is also the
object `isEscalated` reads `true` for.

## Once the response has started

A route can throw, or call `next(err)`, after its first `res.write`. The
error is reported exactly as one before it: `onError` is called once, and one
line is written with `err`, `status` and `code`, at the level the status
gives. Only the answer differs. When `res.headersSent` is true the status and
headers are already out, so the handler sends no body and calls `next` with
the same error. With no host handler, Express's final handler closes the
connection, and the client sees a response cut short.

- **The `status` of the line is not the one the client saw.** It is the status
  the error would have been answered with, such as 500, while the closing
  record of the request carries the status that was sent, such as 200. A
  request cut this way closes with pino-http's `request aborted` in place of
  `request completed`.
- **An absorbed error reaches `next` here too**, and it is not marked, so
  `isEscalated` reads `false` for it although the service has written its
  line. A host handler that starts with `if (res.headersSent) return next(err)`
  writes no second line for it.
- **With `throwOnError: true`** the line is `escalating as configured`, at
  `warn`, and the error is marked, as it is before the response starts.

## Express's final handler

An escalated error with no host handler reaches Express's own final handler.
It answers with the status the error carries, when that is a 4xx or a 5xx in
its `status` or `statusCode`, and with 500 otherwise. Its body is HTML, and it
holds the error's stack unless `NODE_ENV` is `production`. So a service that
escalates should either run with `NODE_ENV=production` or mount a host handler
before it takes traffic.

The final handler also prints every error it receives to stderr with
`console.error`, `production` included, unless `NODE_ENV` is `test`. So an
error that reaches it, escalated or raised after the response has started,
shows up twice in a process's output: the service's line, and Express's plain
stack on stderr. A host handler that ends the request itself, without calling
`next`, avoids the second one.

## Escalation into a host app

A thrown object is marked by the core, so `isEscalated` reads `true` for it
and an `AppError` reads the same through `escalated`. A host that logs only
what the service did not log can therefore skip the escalated ones. A thrown
string cannot be marked, so `isEscalated` reads `false` for it, and a host
that logs on `false` writes a second line next to the service's. The service
still writes its own.

## When reporting fails, the answer still goes out

- A throwing formatter gets `toErrorResponse`'s answer, as above.
- A throwing or rejecting `onError` writes one `onError failed` line, and the
  response still goes out.
- A logger that throws is ignored, and the response still goes out.

## How it is tested

`src/error-handler.test.ts` starts with the late response: once the headers
are sent, the handler writes one line, calls `onError` once, sends no body and
passes the error on, marked only under `throwOnError`. Then the logger
choice: on a bare app with no pino-http the line still goes through the
service logger, and under `applyMiddleware` a route throwing a `NotFoundError`
writes its one `err` record through `req.log`, with the request's `traceId`
and a number `entryAt`, between that request's entry and closing records.
Then come the failures: a logger that throws, a formatter that throws, and
the 500 with no text of the error's own. After them come the answers that
should hold: an `AppError` with its status, a `ZodError` as 422, a malformed
body as 400, and the formatter forms. Then the precedence of
`errors.format` over `formatError`, the `onError` context with the trace id
and the identity, and the escalation to a host handler, which reads the same
error object and one `escalating as configured` line.

`tests/errors.integration.test.ts` runs the same rules through
`createService`. For the late response, a route calls `res.write` and throws
with no host handler mounted: one record carries `err`, `onError` is called
once, and the connection closes.

## Usage

A host app mounts its own handler after `createService` has mounted the
service's. The team's handler answers what the service escalated, and reads
`isEscalated` to skip a second line:

```ts
import type { ErrorRequestHandler } from 'express';

import { isEscalated } from '@open-tomato/service';
import { createService } from '@open-tomato/service-express';

const service = await createService({
  serviceId: 'orders',
  errors: { throwOnError: true },
  register(app) {
    app.get('/orders/:id', () => {
      throw new TypeError('cannot read the order');
    });
  },
});

const teamErrors: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (!isEscalated(err)) {
    console.error('not reported by the service', err);
  }
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'orders failed' });
};
service.app.use(teamErrors);
```

A request to `GET /orders/o-1` writes one `warn` line,
`escalating as configured`, from the service, answers `500` from
`teamErrors`, and writes nothing else, because `isEscalated` reads `true` for
the `TypeError`.
