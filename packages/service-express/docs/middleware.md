# middleware

`applyMiddleware(app, config, logger)` mounts the standard stack on an
Express app: pino-http for the request log first, the `entryAt` middleware
straight after it, then helmet, cors, the JSON and URL-encoded body parsers,
cookie-parser and the rate limiter.
pino-http goes first so that a request the later middleware refuses, a
malformed JSON body answered `400` or a caller over the rate limit answered
`429`, still has its entry and closing lines.

## The request log

pino-http writes through the `logger` it is given, the service logger
`createService` builds with `createLogger`, so request records carry the
service's bindings and go through its decorator. pino-http needs a pino
logger at runtime, so the logger must be one; the core `Logger` type alone
does not promise that.

Each request gets two lines of its own: an entry line when it arrives and a
`request completed` line when it closes, both under its `traceId`. A request
cut before its response ends gets `request aborted` in place of
`request completed`.

## The entry line

pino-http writes it at arrival, through `customReceivedMessage` and
`customReceivedObject`, at `info`:

- the message is `<METHOD> <path> received`, such as `GET /orders/o-1
  received`, where the path is `req.originalUrl` (else `req.url`) cut at the
  first `?`;
- `ip` is `req.ip`;
- `ua` is the `user-agent` header, and is left out when the request has none;
- `headers` is what the core's `requestHeaderFilter(config.requestLog)` keeps
  of the request's headers. The filter is built once per `applyMiddleware`
  call. With no `requestLog`, it keeps `user-agent`, `content-type`,
  `content-length` and `accept`; `requestLog.headers.allow`, `deny` and
  `prefixes` change that. The `authorization`, `proxy-authorization`,
  `cookie`, `set-cookie` and `x-api-key` headers are always kept as
  `'[redacted]'`, whatever the lists say;
- `query` is the list of the query string's keys, each once, read with
  `URLSearchParams`. It never holds a value, and it is left out when the URL
  has no query string or an empty one.

The entry record has no `req` key.

## Request ids

`genRequestId(req, res)` picks each request's id: the `x-request-id` header
when the core's `isTraceId` accepts it (`[A-Za-z0-9._:-]{1,64}`, the core's
`TRACE_ID_PATTERN`), else a new `randomUUID()`. A header that is missing,
empty, holds a space or runs past 64 characters is replaced, never logged as
`traceId`.
It sets the id it chose on the response's `x-request-id` header, so a caller
whose id was refused reads the replacement there.

pino-http stores the id as `req.id` and runs with `quietReqLogger: true` and
`customAttributeKeys: { reqId: TRACE_ID_FIELD }`. So the `req.log` it sets
binds only `traceId` (the core's `TRACE_ID_FIELD`): a crumb a route writes
through `req.log` carries `traceId` and not the whole request. The entry line
is written through that same logger. The `request completed` line is written
through a child of it, and carries `req`, `res` and `responseTime` with
`traceId` once.

## entryAt

`entryAt(req, res, next)` is mounted straight after pino-http, with nothing
between them. It replaces `req.log` with a child binding `entryAt` (the
core's `ENTRY_AT_FIELD`) to `Date.now()`, so beside the logger's own bindings
`req.log` binds `traceId` and `entryAt` and nothing else. Every record
written through `req.log` afterwards, a route's crumbs among them, carries
the time the request reached the stack, and the terminal format draws it as
`+Nms`. The entry line was written inside pino-http before `entryAt` ran, and
the closing line goes through the logger pino-http built for it then, so
neither of them carries `entryAt`.

## Security headers

helmet sets its default headers on every response, with one change that
depends on how the client connected. The content security policy's
`upgrade-insecure-requests` directive makes the browser rewrite the page's
`http` requests to `https`. WebKit, the engine of Safari and of every iOS
WebView, does that on `localhost` too. So over plain http a page would ask
for its scripts and styles at an `https` address with nothing behind it, and
render blank. A response to a plain http client leaves the directive out;
every other directive and header stays as helmet sets it.

A client counts as https when `req.secure` is true, or when the first
`X-Forwarded-Proto` value, the one a TLS proxy in front of the service sets,
is `https`. The header counts even without Express's `trust proxy`, because
it decides only whether the response it asks for carries the directive.
Every response names `X-Forwarded-Proto` in `Vary`, so a shared cache keeps
the two policies apart and never hands the plain http one to an https client.

## The closing record

The `serializers` option slims the closing record: `req` becomes
`{ method, url }`, with the query string cut from `url`, and `res` becomes
`{ statusCode }`. Its keys are those two, `responseTime`, pino's `level`,
`time` and `msg`, the logger's bindings (`service` and `instanceId` under
`createService`) and `traceId`. It carries no headers, so no credential
reaches it.

## The closing record of a failed request

pino-http treats a request as failed when the response is a 5xx or it saw an
error, and by default closes it with `request errored` and an `err` key.
`applyMiddleware` sets `customErrorObject` to drop that `err` and
`customErrorMessage` to return `request completed`, so a failed request closes
with the same line a successful one does: `info`, `request completed`, `req`,
`res` with the status, `responseTime` and `traceId`. The error is logged once,
by the error handler, and its line is the only record of a request that
carries `err`. An error after the response has started gets its line from the
handler too, but Express then closes the connection, and pino-http closes the
request with `request aborted`; see `error-handler.md`. A successful request's
closing record is unchanged.

## Tests

`src/middleware.test.ts` runs the stack under supertest over a real pino
logger writing into memory. It reads that the request log goes through the
given logger, that a valid `x-request-id` is echoed and logged as `traceId`,
that a missing, empty, spaced or 65-character one is replaced by a fresh
UUID the response echoes, that a crumb through `req.log` holds `traceId` and
no `req`, and that the `request completed` record holds `req`, `res` and
`responseTime`, with the `"traceId"` key once in its raw JSON line.

Its first block reads that building the stack with the default rate limit
emits no `WRN_ERL_DEPRECATED_DEFAULT_EXPORT` process warning, with a warning
raised by the test as the control that the listener hears one. Node reports a
deprecation code once per process, so the block has to stay ahead of every
other build in the file.

For the entry line it reads the failures first: a route that throws has its
entry record before every other record of its trace id; a malformed JSON
body and a request over `rateLimit: { max: 1, windowMs: 60000 }` each get an
entry record and a closing record (`400`, `429`) under the same `traceId`;
with `requestLog.headers.allow: ['authorization']` and `deny:
['x-internal']`, `authorization`, `cookie` and `x-api-key` read
`'[redacted]'`, `x-internal` is absent and no line holds a credential's
value, with an `allow: ['x-internal']` run as the control that keeps it; and
`/orders?token=fake-abcd` gives `query: ['token']` and a closing `url` of
`/orders`, with no line holding `fake-abcd`. Then the rules: the entry record
is `info`, `GET /orders/o-1 received`, with `ip`, `ua` and `headers` and no
`req`; and the closing record's keys are exactly `req`, `res`,
`responseTime`, pino's own and the logger's bindings, with `req` equal to
`{ method, url }` and `res` to `{ statusCode }`.

For `entryAt` it reads the failure first: neither the entry record nor the
closing record holds an `entryAt` key, with the route's crumb holding one as
the control. Then a record a route writes through `req.log` holds a number
`entryAt` no later than its `time` and the request's `traceId`, and
`req.log`'s bindings, beside the logger's own, are exactly `traceId` and
`entryAt`.

For a route answering 500 it reads that no record carries `err` or the
message `request errored` (with the logged 500 status as the control), that
the closing record is `info`, `request completed`, with the status and
`responseTime`, and that a 200's closing record holds exactly the keys it
held before.

For the security headers it reads the failure first: a plain http response's
policy holds no `upgrade-insecure-requests`, and neither does one whose first
`X-Forwarded-Proto` value is `http`. Then a TLS connection with no
`X-Forwarded-Proto` (the request object's `secure` set to true, since
supertest speaks plain http) keeps the directive, and so do
`X-Forwarded-Proto: https`, `https, http` and `HTTPS , http`. Both kinds of
response name `X-Forwarded-Proto` in `Vary`, and a plain http response holds
every other directive of the https one, `default-src 'self'` as the control,
and the same value for each of helmet's other headers.

`tests/breadcrumb.integration.test.ts` reads the same through
`scoped(inDomain(req.log, 'Users'), 'create')`, concurrent requests included,
and that the closing `req` and `res` are exactly `{ method, url }` and
`{ statusCode }`.
`tests/terminal-lines.integration.test.ts` runs the stack under the `terminal`
format and checks that each request draws four short lines, its entry line
first and its one `POST /users → 201 Nms` tail last, with no `req=` or `res=`.
