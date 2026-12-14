# @open-tomato/service-logger

[![npm](https://img.shields.io/npm/v/@open-tomato/service-logger?label=npm&color=cb3837)](https://www.npmjs.com/package/@open-tomato/service-logger)
[![CI](https://github.com/open-tomato/service/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/open-tomato/service/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/open-tomato/service/blob/main/LICENSE)

A [pino](https://getpino.io) logger with one shape for Node.js and the
browser, and an HTTP request logger that keeps credentials out of the log.
The [@open-tomato/service](https://github.com/open-tomato/service) stack
logs through it, and it works on its own too.

```sh
npm install @open-tomato/service-logger
```

## A logger

```ts
import { createLogger } from '@open-tomato/service-logger';

const logger = createLogger('orders', { context: { region: 'eu-west-1' } });

logger.info('service started');
logger.info({ orderId: 'o-123' }, 'order created');

const requestLogger = logger.child({ traceId: '3f2a9c1e5d6b4a' });
requestLogger.warn({ attempt: 2 }, 'retrying the payment call');
```

Every record carries `service: 'orders'` and the `context` fields, so a log
aggregator can filter by service. The level comes from `options.level`,
then `LOG_LEVEL`, then `info`.

Records go to stdout by default. Pass `destination: 'stderr'` to send every
line to stderr instead, for a process whose stdout is a protocol channel:

```ts
import { createLogger } from '@open-tomato/service-logger';

const logger = createLogger('svc', { destination: 'stderr' });

logger.info('server listening on stdio');
```

The browser build has the same `createLogger(name, options)` and the same
`Logger` interface; bundlers pick it through the package's `browser` export
condition. It has no terminal format and no stream, so `format`, `pretty`,
`LOG_FORMAT`, `NO_COLOR` and `destination` do nothing there.

## Terminal or JSON

A record is written in one of two formats:

- `terminal` draws one readable line for a person, coloured by level:

  ```text
  12:04:31.250 INFO  orders  3f2a9c1e  Users:create:insert  user created  userId=42
  12:04:31.250 INFO  orders  3f2a9c1e  request completed  POST /users → 201 3ms
  ```

- `json` writes pino's record unchanged, one JSON object per line, for a log
  shipper, `jq` or any other program that reads the records.

The stream the records go to is for people when it is a terminal, so a terminal
gets `terminal`. A pipe or a file gets `json`, because whatever reads one is a
program that wants the raw records; pino's JSON is not meant for a person to
read, so the line is drawn on the way out and the record stays whole.

The format is picked once, when the logger is built. The first rung that
answers wins:

1. the `format` option, `terminal` or `json`;
2. `LOG_FORMAT`, when set to exactly `terminal` or `json`; any other value is
   ignored;
3. the deprecated `pretty` option: `true` is `terminal`, `false` is `json`;
4. whether the chosen `destination` stream is a TTY: stderr with
   `destination: 'stderr'`, stdout otherwise. A terminal gets `terminal`,
   anything else `json`.

`NODE_ENV` plays no part. A service run by hand in a terminal prints readable
lines whatever its `NODE_ENV`, and a piped one prints JSON.

Colour is on for `terminal`. Setting `NO_COLOR` to any non-empty value turns it
off, and the setting is read on every line. `json` never has colour.

An error passed as `err` keeps its `cause` chain. The `json` record carries it
as nested objects, each with its own `type`, `message`, `stack` and `cause`;
`terminal` draws one line per link, indented under the record, and at most ten
links: the link's `text`, the error's own `toString()`, when it has one, else
`<type>: <message>`.

## Channels

Without `channels`, a logger writes every record to one place, in the format
picked above. The `channels` option writes every record to several places at
once. Each channel names its own `stream`, its `format` and, optionally, its
`level`:

```ts
import { createLogger } from '@open-tomato/service-logger';

const logger = createLogger('payments', {
  channels: [
    { stream: 'stdout', format: 'terminal' },
    { stream: shipper, format: 'json' },
  ],
});
logger.info({ amount: 42 }, 'payment received');
```

Here `shipper` is any object with a `write(line)` method, such as a file
stream or a client of a log shipper.

- `stream` is `'stdout'` or `'stderr'`, looked up on every write, or an
  object with `write(line)`, called once for each record.
- `format` is `'terminal'`, `'json'`, or a decorator: a function that takes
  pino's JSON line and returns the text written.
- `level` is the least level the channel writes. It defaults to the logger's
  `level`. The logger runs at the least level of its channels, so every
  channel receives its own records.

`channels` describes every channel the logger has, so passing it together
with `destination` or `format` throws a `TypeError`. `LOG_FORMAT` and
`pretty` are not read either. The browser entry ignores `channels`.

### The decorators

The node entry exports the two decorators and their `Decorator` type. `json`
returns the line unchanged. `terminal` draws it for a person. A channel's
format can wrap either one:

```ts
import { createLogger, terminal } from '@open-tomato/service-logger';

const logger = createLogger('payments', {
  channels: [
    { stream: 'stderr', format: line => `[payments] ${terminal(line)}` },
  ],
});
logger.info({ amount: 42 }, 'payment received');
```

Each decorator returns text that ends in a newline.

### Under the instance monitor

Under the instance monitor the service's stdout is a pipe, so the default
format is `json`. The monitor draws each record with the exported `terminal`
decorator and forwards it. Do not add a shipping channel under the monitor:
a JSON channel to a shipper would ship the same records a second time.

Dropping channels for the monitor's sake is not the fix. Every user without
the monitor would lose a terminal and a JSON destination at once.

## Error text

An `err` keeps its `cause` chain, as described in
[Terminal or JSON](#terminal-or-json). Each link also carries `text`: the
error's own `toString()`, read from the live error. A class that overrides
`toString()` sets its own line, so an `AppError` keeps its code:

```ts
import { NotFoundError } from '@open-tomato/service';
import { createLogger } from '@open-tomato/service-logger';

const logger = createLogger('orders');

logger.error(
  { err: new NotFoundError('order not found', { orderId: 'o-1' }) },
  'order lookup failed',
);
```

The terminal line draws that text:

```text
12:04:31.250 ERROR orders  order lookup failed
  NotFoundError: order not found (NOT_FOUND)
```

The `details` stay in the `json` record, and the terminal line leaves them
out. Some cases fall back:

- When `toString()` throws, or returns something other than a string, `text`
  is `<name>: <message>`, from `Error.prototype.toString`.
- `text` is cut to 1000 characters.
- A thrown value that is not an object, such as a string, becomes
  `{ message, text }`, with both set to `String(value)`.
- An object with no string `message` is copied before `text` is set, so the
  object the caller logged is never written to.

## Filter rules

A logger can hide, mask or shorten what its records carry. The rules have
the same shapes as the core's filter rules in `@open-tomato/service`, and
there are two places to put them. `createLogger` takes a root filter, and
`scoped` or `inDomain` take one for their own scope.

The root filter runs on every call's fields and message, and on every child's
bindings:

```ts
import { createLogger } from '@open-tomato/service-logger';

const logger = createLogger('orders', {
  filter: { rules: [{ pattern: /Bearer \S+/, action: 'redact' }] },
});
logger.info({ header: 'Bearer abc' }, 'call sent');
// header is '[redacted]'
```

A pattern acts on the matched text inside string values, and on the message.
It never acts on the serialized line, so a rule cannot break the JSON.

A scope adds its own rules. A masked value keeps its last characters, so a
test or a support person can still match it:

```ts
import { scoped } from '@open-tomato/service';

const log = scoped(logger, 'charge', {
  filter: { rules: [{ path: 'card.number', action: { mask: 4 } }] },
});
log.info({ card: { number: '4111111111111111' } }, 'charged');
// card.number is '…1111'
```

A child's rules run after its parent's, and its allow list can only narrow
the parent's. A child cannot undo a rule: a child that allows a key its
parent hid still writes the key hidden. A shared package can scope its logger
with its own rules, and each service adds rules on top without removing the
package's.

Rules do not reach `err` through a scope. The error serializer is set once,
for the root, so only the root filter reaches `err`. The root's `/Bearer \S+/`
rule above therefore also redacts `err.message`, `err.stack` and `err.text`.

A path that names no key hides nothing, and it looks safe. To find a typo such
as `headers.authorisation`, run `explainFilter` from `@open-tomato/service`
over a sample record: it reports each rule by index, and whether it matched.

A malformed filter throws a `TypeError` when the logger or scope is made.

## Breadcrumbs

Four fields are drawn as slots rather than `key=value` pairs, so the lines of
one request read as a path through the code:

- `traceId` shows its first 8 characters, `3f2a9c1e` above;
- `domain`, `scope` and `step`, those present, are joined by `:` in that
  order into one signature slot: `Users:create:insert` for all three,
  `Users:create` for a domain and a scope, `Users` for the domain alone.

A record with none of the three draws no placeholder. Each level is set where
its value is known:

- the domain, when a domain's logger is made: `inDomain(logger, 'Users')`;
- the scope, at an entry point of a file's workflow: `scoped(log, 'create')`,
  with one argument. Scoping again replaces the scope and keeps the domain;
- the step, in the context object of each call: `{ step: 'insert' }`. It is
  never bound. A step bound with `child` would stick to every later record
  that child writes.

`inDomain` and `scoped` are the core's helpers, imported from
`@open-tomato/service`, and they bind `domain` and `scope` through `child`.
The example below imports them from there and the logger from this package:

```ts
import { inDomain, scoped } from '@open-tomato/service';
import { createLogger } from '@open-tomato/service-logger';

const logger = createLogger('orders').child({ traceId: '3f2a9c1e5d6b4a' });
const users = inDomain(logger, 'Users');

export function createUser(userId: number): void {
  const log = scoped(users, 'create');
  log.debug({ step: 'validate', userId }, 'user input checked');
  log.info({ step: 'insert', userId }, 'user created');
}
```

The `insert` record above draws `Users:create:insert`, so the line says exactly
which call wrote it. The `validate` record draws `Users:create:validate`.

Each step gets a level by one rule:

- `trace` or `debug` for a routine step, so most steps of a flow get one;
- `info` only for a key step on the use case's critical path: the records a
  persisted traceability destination keeps;
- `warn` or `error` for a step that failed.

Keeping `scope` as `<Module>:<action>` and adding `step` beside it was
rejected: it binds two levels at one moment, while the domain is known earlier
than the entry point.

## An HTTP request logger

`createHttpLogger` returns [pino-http](https://www.npmjs.com/package/pino-http)
middleware for Express or `node:http`. It redacts the `authorization`,
`cookie` and `x-api-key` headers, gives each request an id, and skips routes
under `/_health` and `/_control`.

The id is the `x-request-id` header when it matches `[A-Za-z0-9._:-]` at one
to 64 characters, else a new UUID; the response's `x-request-id` echoes the
id its lines carry. The id is written as `traceId`, on every line of the
request, in place of `requestId`.

`req.log` is quiet: it binds only `traceId`, so a crumb logged through it is
one short line, and the request's `req`, `res` and `responseTime` come once,
on the completion line, which the `terminal` format draws as
`POST /users → 201 3ms`. In `json` the completion line joins its crumbs by
`traceId`.

```ts
import { createServer } from 'node:http';

import { createHttpLogger, createLogger } from '@open-tomato/service-logger';

const httpLogger = createHttpLogger({
  logger: createLogger('orders'),
  redact: ['req.headers["x-session"]'],
  ignoreRoutes: ['/metrics'],
});

createServer((req, res) => {
  httpLogger(req, res);
  res.end('ok');
}).listen(3000);
```

With Express, pass it to `app.use(httpLogger)`.

## Options

| `createLogger` option | Default | Meaning |
|---|---|---|
| `level` | `LOG_LEVEL`, then `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |
| `context` | none | fields added to every record |
| `format` | `LOG_FORMAT`, then `pretty`, then `terminal` on a TTY destination and `json` otherwise | `terminal` for readable lines, `json` for pino's records; see [Terminal or JSON](#terminal-or-json) |
| `destination` | `stdout` | `stdout` or `stderr`, the stream every line is written to; the format pick reads this stream's TTY |
| `pretty` | none | deprecated: `true` is `format: 'terminal'`, `false` is `format: 'json'`, read only when neither `format` nor `LOG_FORMAT` is set |
| `channels` | none, so `destination` and `format` describe the one channel | the channels every record is written to, each with its own `stream`, `format` and `level`; beside `destination` or `format` it throws a `TypeError`; see [Channels](#channels) |
| `filter` | none | the root `LogFilter` from `@open-tomato/service`, applied to every call's fields and message and to every child's bindings; see [Filter rules](#filter-rules) |

| `createHttpLogger` option | Default | Meaning |
|---|---|---|
| `logger` | a new pino logger | the logger to write through |
| `redact` | the three headers above | more paths to redact, added to the defaults |
| `ignoreRoutes` | `/_health`, `/_control` | more route prefixes to leave unlogged |

`LOG_REDACT`, a comma-separated list of paths, adds redactions from the
environment.

## Requirements

Node.js 22 or later, Bun, or a browser bundler. ESM only.

## Links

- [The stack's README](https://github.com/open-tomato/service#readme)
- [Changelog](https://github.com/open-tomato/service/blob/main/packages/service-logger/CHANGELOG.md)
- [Issues](https://github.com/open-tomato/service/issues)

Licensed under Apache-2.0.
