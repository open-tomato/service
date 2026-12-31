# @open-tomato/service-express

[![npm](https://img.shields.io/npm/v/@open-tomato/service-express?label=npm&color=cb3837)](https://www.npmjs.com/package/@open-tomato/service-express)
[![CI](https://github.com/open-tomato/service/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/open-tomato/service/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/open-tomato/service/blob/main/LICENSE)

An Express 5 service in one call. `createService` builds the app with
security middleware, starts your dependencies and clients in order, mounts
a health route and an optional operator control plane, registers your
routes, listens, and shuts down gracefully on `SIGTERM` and `SIGINT`.

Part of the [@open-tomato/service](https://github.com/open-tomato/service)
stack; dependencies and HTTP clients come from
[`@open-tomato/service`](https://www.npmjs.com/package/@open-tomato/service),
re-exported here.

```sh
npm install @open-tomato/service-express
```

## A service

```ts
import { createDependency, createService } from '@open-tomato/service-express';

const cache = createDependency({
  name: 'cache',
  onStart: async () => { /* open the connection */ },
  onStop: async () => { /* close it */ },
});

await createService({
  serviceId: 'orders',
  port: 3000,
  dependencies: [cache],
  register(app, { logger }) {
    app.get('/orders', (_req, res) => {
      logger.info('listing orders');
      res.json({ orders: [] });
    });
  },
});
```

Dependencies start before `register` runs; if one fails to start, the
service does not come up. On shutdown, the server stops taking requests,
drains the open ones, and stops the dependencies in reverse order.

## Clients, auth and the control plane

```ts
import { createHttpClient, createService, getSession } from '@open-tomato/service-express';

class InventoryApi {
  async stock(sku: string): Promise<number> {
    const res = await fetch(`http://inventory:3000/stock/${sku}`);
    const body = await res.json() as { count: number };
    return body.count;
  }
}

const inventory = createHttpClient(new InventoryApi(), { name: 'inventory', retry: { attempts: 3 } });

await createService({
  serviceId: 'orders',
  port: Number(process.env['PORT'] ?? 3000),
  clients: [inventory],
  auth: {
    introspectUrl: 'http://auth:3000/introspect',
    introspectSecret: process.env['INTROSPECT_SECRET'] ?? '',
  },
  cors: { origins: ['https://app.example.com'] },
  control: { enabled: true, secret: process.env['CONTROL_SECRET'] ?? '' },
  register(app, { requireAuth, clients }) {
    const api = clients.get(inventory);
    app.get('/stock/:sku', requireAuth, async (req, res) => {
      const session = getSession(res);
      res.json({ user: session?.sub, count: await api.stock(String(req.params['sku'])) });
    });
  },
});
```

`requireAuth` reads `Authorization: Bearer <token>`, checks it against
`introspectUrl`, and answers `401` when it is missing or invalid;
`optionalAuth` lets the request through either way. `getSession(res)`
returns the verified claims. Without `auth`, both are no-ops.

## What every service gets

| Piece | Behaviour |
|---|---|
| `helmet` | secure response headers; on plain http the content security policy leaves out `upgrade-insecure-requests`, see [docs/middleware.md](docs/middleware.md#security-headers) |
| CORS | denies cross-origin requests unless `cors.origins` lists them |
| rate limit | 100 requests per 60 s by default; set `rateLimit` |
| body parsing | JSON and URL-encoded, up to `1mb` by default; set `body.limit` |
| request log | pino-http: an entry line on arrival and a closing line at the end, credential headers redacted; `req.log` carries the request's `traceId` and `entryAt`, see [The request trail](#the-request-trail) |
| error handler | answers `{ code, message, details? }`, a `5xx` without the error's own text; one log line per error, also once the response has started, when no body can be sent; see [Errors](#errors) |
| `GET /health` | `200 {"status":"ok"}`, or `503` once a dependency or client is in `error` |
| `GET /health/ready` | runs the dependencies' and clients' checks; `200` when ready, `503` when not, with `Cache-Control: no-store` |
| `GET /health/live` | `200 {"live":true}`, whenever the process answers |
| shutdown | on `SIGTERM`/`SIGINT`, drains for 10 s by default, then closes stuck connections; set `shutdown.drainTimeout` |

## Ports and the banner

The server listens on `port`. When that is not set, the `PORT` environment
variable is read, then 3000. A taken port is not an error by default: the
service takes the first free port of the next 20, and logs a `warn` record
before it listens, such as:

```text
port 3000 is taken, falling back to 3001; set strictPort or PORT_STRICT=true to fail instead
```

A fallback can hide two copies of a service that both look healthy: the
second one quietly takes 3001 while the first holds 3000. For deploys, set
`strictPort: true`, or `PORT_STRICT=true` in the environment, so a taken port
stops the service instead. The error is a `PortInUseError` with the code
`PORT_IN_USE`, and its message names the port and the key that sets it.

Under `NODE_ENV=test`, a service that names no port binds one the system
picks, so parallel tests do not collide; a named port is used as given.

Once it listens, the service logs one `info` record with the message
`started`, the startup banner:

- `service`, the `serviceId`;
- `instanceId`, the identity's, which the service logger binds on every
  line it writes, request lines included;
- `version`, the identity's: `identity.version`, `SERVICE_VERSION`, a
  detector's answer, the config's `version`, then the service's
  `package.json`, or `unknown`;
- `revision`, `deployId` and `environment`, the identity's, each only when a
  source answered it;
- `transport`, which is `http`;
- `url`, `http://localhost:<port>`;
- `features`, the object from the config, `{}` by default;
- `fallbackPort`, the port that was asked for, present only after a fallback.

The handle that `createService` resolves to carries the bound `port`, which
differs from the asked one after a fallback, and the `url`:

```ts
import { createService } from '@open-tomato/service-express';

const { port, url } = await createService({
  serviceId: 'orders',
  register(app) {
    app.get('/orders', (_req, res) => res.json({ orders: [] }));
  },
});

console.log(`orders is at ${url} (port ${port})`);
```

A web app that the same server serves calls relative paths, so it follows
whatever port it gets. A separate dev server reads `url` from the handle
rather than assuming 3000.

## The request trail

Each request leaves a trail under one id, its `traceId`. The trail starts with
an entry line, written the moment the request arrives and before any route
runs; goes on through the lines the route writes; and ends with a closing line
when the response ends. Think of it as a breadcrumb path: the entry point
first, then the trail the trace id leaves. Filtering the terminal by that id
follows one request through the interleaved ones, from its entry line to its
closing line.

Because the entry line is written at arrival, a request that crashes the
process already has its entry line on record.

### The id

Each request gets an id: its `x-request-id` header when it matches
`[A-Za-z0-9._:-]{1,64}`, else a new UUID. A header outside that rule, such as
one with a space or one longer than 64 characters, is replaced by a new UUID,
and the response's `x-request-id` echoes the id chosen, so a caller can tell
which id its lines carry. `req.log` binds only that id, as `traceId`, so a
crumb a route writes through it is one short line with no request in it. A
terminal line shows the first 8 characters of the id.

### The entry line

pino-http writes the entry line at `info`, as `<METHOD> <path> received`, such
as `GET /orders/o-1 received`. Beside the message it carries:

- `ip`, the caller's address;
- `ua`, the `user-agent` header, when the request has one;
- `headers`, the headers that `requestHeaderFilter(config.requestLog)` keeps,
  set by the `requestLog` config below;
- `query`, the query string's keys only, never their values: a token in
  `?token=` logs the key `token`, and the value never appears.

### requestLog

With no `requestLog`, the entry line keeps the default allow list:
`user-agent`, `content-type`, `content-length` and `accept`. Nothing needs
writing for that.

To keep a different set, name it with `allow`. The list replaces the default,
so `accept` and `content-length` no longer appear:

```ts
import { createService } from '@open-tomato/service-express';

await createService({
  serviceId: 'orders',
  requestLog: {
    headers: { allow: ['user-agent', 'content-type', 'x-tenant'] },
  },
  register(app) {
    app.get('/orders', (_req, res) => res.json({ orders: [] }));
  },
});
```

Add `deny` and `prefixes` when a list cannot name the whole set. `deny` drops
a header even when `allow` or a prefix would keep it. `prefixes` keeps every
header whose name starts with one of them, so the team's own `x-orders-`
headers reach the entry line without being listed one by one:

```ts
import { createService } from '@open-tomato/service-express';

await createService({
  serviceId: 'orders',
  requestLog: {
    headers: {
      allow: ['user-agent', 'content-type', 'x-tenant'],
      deny: ['x-orders-debug'],
      prefixes: ['x-orders-'],
    },
  },
  register(app) {
    app.get('/orders', (_req, res) => res.json({ orders: [] }));
  },
});
```

Names are matched without regard to case. The credential headers,
`authorization`, `proxy-authorization`, `cookie`, `set-cookie` and `x-api-key`,
are never shown: whenever a request carries one, the entry line keeps it as
`'[redacted]'`, whatever the lists say.

### The closing line

pino-http writes `request completed` at `info` when the response ends, under
the same `traceId`. It carries `req: { method, url }`, with the query string
cut from `url`, `res: { statusCode }` and `responseTime`. It has no headers,
so no credential reaches it. The terminal draws it as a tail such as
`GET /orders/o-1 → 404 43ms`. A request that fails, with a 5xx or with an
error, closes with the same `info` line; its error has its own one line from
the error handler, see [Errors](#errors). A request whose connection closes
before its response ends, a client disconnect included, closes with
`request aborted` in place of `request completed`.

### +Nms on a route's lines

`entryAt` is mounted straight after pino-http. It binds the time the request
reached the stack on `req.log`, so every line a route writes through `req.log`
carries it, and so does the error handler's line for that request. The
terminal draws the time since arrival as `+Nms`. The entry and closing lines
do not carry it: pino-http built their loggers before `entryAt` ran.

```text
12:04:01.120 INFO  orders  7f3a91c2  GET /orders/o-1 received  ua=curl/8.4
12:04:01.131 DEBUG orders  7f3a91c2  Orders:get:lookup  cache miss  key=order:o-1  +11ms
12:04:01.162 WARN  orders  7f3a91c2  order not found  status=404  code=NOT_FOUND  +42ms
12:04:01.163 INFO  orders  7f3a91c2  request completed  GET /orders/o-1 → 404 43ms
```

The first line is the entry line, the two middle lines are a route's, drawn
with `+Nms`, and the last is the closing line.

### 429s and malformed bodies

pino-http is mounted first, so the requests the later middleware refuses keep
their lines too. A malformed JSON body answered `400` and a caller over the
rate limit answered `429` each get an entry line and a closing line under the
same `traceId`. These are logged now.

### What changed for readers

Three things change in the logs. Each request gets one more line, its entry
line. The closing line no longer dumps the whole `req` and `res`; it carries
the slim `req` and `res` above. And 429s and malformed bodies are logged.

### Format and level

The logger reads `LOG_LEVEL` (default `info`). Its format is picked once:
`LOG_FORMAT=terminal` or `LOG_FORMAT=json` picks one outright. Without it, a
terminal on stdout gets readable, coloured lines, and anything else gets
pino's JSON records. Piped output stays JSON on purpose: whatever takes the
records into a logging system should get the raw records and decorate them
itself, since pino's JSON is not readable by a person. `NODE_ENV` plays no
part, so a service run by hand in a terminal prints readable lines whatever
its environment.

### Lines from your code

A logger from `scoped(inDomain(logger, 'Orders'), 'create')`, with both
imported from `@open-tomato/service` (this package does not re-export them),
adds `domain: 'Orders'` and `scope: 'create'` to each record it writes, so a
line names the code that wrote it. Each step goes in the context object of its
call, `{ step: 'insert' }`, and is never bound: a step bound on a child would
stick to every later record. The `debug` and `info` steps below follow the level
rule of the service logger's README:

```ts
import { inDomain, scoped } from '@open-tomato/service';
import { createService } from '@open-tomato/service-express';

await createService({
  serviceId: 'orders',
  register(app, { logger }) {
    const log = scoped(inDomain(logger, 'Orders'), 'create');
    app.post('/orders', (req, res) => {
      req.log.info('order request received');
      log.debug({ step: 'validate', orderId: 'o-1' }, 'order input checked');
      log.info({ step: 'insert', orderId: 'o-1' }, 'order created');
      res.status(201).json({ orderId: 'o-1' });
    });
  },
});
```

The `validate` record draws `Orders:create:validate` and the `insert` record
draws `Orders:create:insert`, so each line says which call wrote it.

## Errors

Throw one of the core's error classes from a route, and the error handler
answers with its status and body. This package re-exports them.

```ts
import { createService, NotFoundError } from '@open-tomato/service-express';

await createService({
  serviceId: 'orders',
  register(app) {
    app.get('/orders/:id', (req) => {
      throw new NotFoundError('order not found', { orderId: req.params['id'] });
    });
  },
});
// GET /orders/o-1 → 404 {"code":"NOT_FOUND","message":"order not found","details":{"orderId":"o-1"}}
```

Anything else thrown goes through the core's `toErrorResponse`, which
uses what the error carries and falls back to a generic message and code;
the core's README has the full rule. A 4xx thrown by a method of a
`createHttpClient` client answers a generic 502, since the peer refused this
service and not its caller. Each error the handler answers writes
one log line through the request's logger, `req.log`, so it carries the
request's `traceId` and `entryAt` (the service logger on a bare app with no
pino-http), with the error under `err` and the `status` and `code` it
answered with: a warning for a `4xx`, and an error for
a `5xx`, whose hidden name, message and stack stay in `err`.

A request body that cannot be read is reported without its text. The body
parsers put the raw body on the error they raise, so the handler reports a
replacement without it, and the log line, `errors.onError`, `errors.format`
and a host app all get that one. A body that does not parse answers `400` with
the message `The request body could not be parsed`, since the parser's own
message can quote the body. The replacement is still a `SyntaxError` with the
parser's `type`, `entity.parse.failed`, and its `status`.

The `errors` option sets what the service does with an error. `errors.format`
sends a body of your own; `formatError` is its alias until the next major, and
`errors.format` wins when both are set. A formatter that throws gives the
default rule's answer for that error. `errors.onError` is called once per
error the handler reports, with its trace id, identity, transport, entry point,
status and code. A promise it returns is not awaited, and a throw or a
rejection writes one `onError failed` line; the client still gets its answer.

```ts
import { createService } from '@open-tomato/service-express';

await createService({
  serviceId: 'orders',
  errors: {
    onError: (error, ctx) => {
      if (ctx.status >= 500) {
        /* send the error to your tracker, tagged with ctx.traceId */
      }
    },
  },
  register(app) {
    app.get('/orders', (_req, res) => res.json({ orders: [] }));
  },
});
```

### Escalating to a host app

With `errors.throwOnError: true`, the service writes one line for the error,
`escalating as configured`, and passes the same error object on to the next
error middleware. Mount the host's handler on the app `createService`
resolves to, not in `register`, which runs before the service's handler. The
host reads `isEscalated` from `@open-tomato/service` to skip a second line:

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
  if (!isEscalated(err)) console.error('not reported by the service', err);
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'orders failed' });
};
service.app.use(teamErrors);
```

Three cases need care. A thrown string cannot be marked, so `isEscalated`
reads `false` for it and a host that logs on `false` writes a second line.
An error after the response has started is reported once like any other, but
no body can be sent: it is passed on whatever `throwOnError` says, and is
marked only when that is `true`. And with no host handler, Express's own final
handler answers the error: with the status it carries when that is a 4xx or
5xx, and with its stack in the body unless `NODE_ENV` is `production`. Once
the response has started, it closes the connection instead. Either way it also
prints the error to stderr, unless `NODE_ENV` is `test`.

## The control plane

With `control.enabled`, operator routes mount under `/_control`. Each
request needs the header `x-control-token: <control.secret>`, compared in
constant time.

| Route | What it does |
|---|---|
| `GET /_control/status` | the service, its identity, its dependencies and clients |
| `GET /_control/dependencies` | each dependency's status and health detail |
| `POST /_control/dependencies/:name/pause` | pauses a dependency that supports it |
| `POST /_control/dependencies/:name/resume` | resumes it |
| `POST /_control/dependencies/:name/restart` | stops and starts it |
| `POST /_control/clients/:name/reset` | stops and starts a client |
| `POST /_control/stop` | shuts the service down gracefully |

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `serviceId` | required | names the service in logs and health |
| `register(app, ctx)` | required | mounts your routes; `ctx` has `logger`, `identity`, `requireAuth`, `optionalAuth`, `deps`, `clients` and `config` |
| `port` | `PORT`, else `3000` | the port to listen on; a taken one falls back, see [Ports and the banner](#ports-and-the-banner) |
| `strictPort` | `PORT_STRICT`, else `false` | a taken port rejects with `PortInUseError` instead of falling back |
| `identity` | none | identity fields set by hand and the detectors to run, such as `git` from this package in `identity.detectors`; see [Ports and the banner](#ports-and-the-banner) |
| `features` | `{}` | feature flags or settings, strings, numbers or booleans, shown in the `started` banner |
| `dependencies` | `[]` | started in order before `register`, stopped in reverse |
| `clients` | `[]` | HTTP clients, read with `ctx.clients.get(client)` |
| `plugins` | `[]` | `ServicePlugin`s registered before `register` |
| `auth` | none | `{ introspectUrl, introspectSecret }`; the secret must be at least 32 characters |
| `cors` | deny | `{ origins: string[] }` |
| `rateLimit` | 100 / 60 s | `{ max, windowMs }` |
| `body` | `1mb` | `{ limit }` |
| `shutdown` | 10 s | `{ drainTimeout }` in milliseconds |
| `control` | off | `{ enabled, secret }` |
| `errors` | none | the core's `errors` option: `{ onError, format, throwOnError }`; see [Errors](#errors) |
| `formatError` | the core's `toErrorResponse` | `(error) => { status, body }`, for an error body of your own; the alias of `errors.format`, which wins when both are set |
| `requestLog` | the default allow list | `{ headers: { allow, deny, prefixes } }`, which headers the entry line keeps; `allow` replaces the default list, `deny` wins over both others, `prefixes` keeps any header starting with one; see [The request trail](#the-request-trail) |
| `health` | `{ checkTimeoutMs: 2000, checkCacheMs: 5000 }` | `checkTimeoutMs`, above 0, is the time each check gets on `/health/ready`; `checkCacheMs`, 0 or more, is how long a run is shared with later polls; either field may be omitted |

`createService` resolves to `{ app, port, url, identity, stop() }`, see
[Ports and the banner](#ports-and-the-banner); the logger and the request
trail are described under [The request trail](#the-request-trail).

## Requirements

Node.js 22 or later, or Bun. ESM only. Express 5.

## Links

- [The stack's README](https://github.com/open-tomato/service#readme)
- [Changelog](https://github.com/open-tomato/service/blob/main/packages/service-express/CHANGELOG.md)
- [Issues](https://github.com/open-tomato/service/issues)

Licensed under Apache-2.0.
