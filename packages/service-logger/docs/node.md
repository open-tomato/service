# node

The Node entry: `createLogger` builds a pino logger, and `createHttpLogger`
wraps pino-http around one.

## The destination

Without `channels`, the `destination` option, `'stdout'` (the default) or
`'stderr'`, names the process stream every record goes to, in both
formats. It is read once when
the logger is built and also decides the last rung of the format pick. A
stdio MCP server uses `'stderr'`, because its stdout carries the protocol.
The browser entry ignores the option.

## The format pick

Without `channels`, `createLogger` writes every record through one of two
channels, picked once when the logger is built. The first rung that gives an answer wins:

1. the `format` option, `'terminal'` or `'json'`;
2. `LOG_FORMAT`, when it is exactly `terminal` or `json`. Any other value,
   `JSON` or `pretty` included, is ignored and the pick goes on;
3. the `pretty` option, a deprecated alias: `true` is `terminal`, `false`
   is `json`;
4. the `isTTY` of the destination stream, `process.stdout` or
   `process.stderr`: `true` is `terminal`, anything else, a pipe or a file,
   is `json`. With `destination: 'stderr'`, a TTY stderr gives `terminal`
   even when stdout is a pipe.

`NODE_ENV` takes no part. A child logger writes through its parent's
channel.

## The channels

Without the `channels` option, both formats hand pino one synchronous
stream over the destination. Each line pino writes goes to the
destination's `write` before the log call returns:

- `json` passes pino's record through unchanged, one JSON object per line.
- `terminal` passes it through the `terminal` decorator
  (`docs/decorators.md`) and writes the text it returns.

The stream looks up `process.stdout` or `process.stderr`, and its `write`,
on every write rather than capturing them when the logger is built, so a
`write` swapped later is honoured.

Colour on the terminal channel is the decorator's: off when `NO_COLOR` is
set to a non-empty value.

## Several channels

The `channels` option writes every record to several places at once, each
`LogChannel` naming its own `stream`, `format` and optional `level`:

- `stream` is `'stdout'` or `'stderr'`, looked up on every write as above,
  or any object with a `write(line)`, called once per record it receives.
- `format` is `'terminal'`, `'json'`, or a `Decorator` function, which gets
  pino's JSON line and returns the text written.
- `level` is the least level the channel writes.

pino's `multistream` carries them. Each entry's level is set explicitly,
the channel's `level` or else the logger's, because `multistream` would
put a level-less entry at `info` and a `debug` logger's level-less channel
would lose its `debug` records. The logger itself runs at the least of
those levels, so a `level: 'debug'` channel on an `info` logger receives
`debug` while a level-less one stays at `info`, and `logger.level` reads
`debug`. An empty list writes nothing.

`channels` describes every channel the logger has, so `channels` with
`destination` or `format` throws a `TypeError` saying to pass one or the
other. With `channels`, neither `LOG_FORMAT` nor `pretty` is read. The
browser entry ignores the option.

```ts
import { createLogger } from '@open-tomato/service-logger';

const lines: string[] = [];
const logger = createLogger('orders', {
  channels: [
    { stream: 'stderr', format: 'terminal', level: 'warn' },
    { stream: { write: (line: string) => lines.push(line) }, format: 'json' },
  ],
});
logger.info('kept in memory only');
```

## Errors

`createLogger` sets `serializeError` as the `err` serializer. It runs
pino's `errWithCause`, so an error's `cause` chain survives as nested
objects, each with its own `type`, `message`, `stack` and `cause`, and then
walks the live error's chain beside the serialized one, setting `text` on
each serialized link from the live error while it is still an object:

- `text` is the error's own `toString()`. When that throws or returns
  something other than a string, `Error.prototype.toString` gives
  `<name>: <message>` instead. `text` is cut to 1000 characters.
- An `AppError` from `@open-tomato/service` prints its code and leaves its
  details out, so a `NotFoundError` with details carries `text`
  `NotFoundError: order not found (NOT_FOUND)` while `details` stays a
  field of its own.
- A thrown value that is not an object, such as a string, becomes
  `{ message, text }`, both `String(value)`.
- An object pino does not treat as an error, one without a string
  `message`, is copied before `text` is set, so the logged object is never
  written to.

The `json` record carries that shape, `text` included, and the terminal
decorator draws one line per link of it, the link's `text` in place of
`<type>: <message>`.

## The root filter

The `filter` option takes a `LogFilter` from `@open-tomato/service`. With a
rule or an allow list in it, `createLogger` wraps the pino logger with the
core's `withFilter`, so every call's fields and message, and every child's
bindings, pass through it, and a scope's own filter from `scoped` or
`inDomain` stacks on it rather than replacing it. Without `filter`, or with
one holding neither a rule nor an allow list, `createLogger` returns pino's
own logger, unwrapped. A malformed filter throws the `TypeError`
`compileFilter` throws.

The wrapper's `level` reads and writes pino's own, and its `child` binds
the filtered bindings on pino's child and wraps that child the same way, so
a child keeps a settable `level` of its own. A child made by a scope with
its own filter is the core's wrapper, whose `level` reads and writes that
pino child's too.

`withFilter` passes a live `Error` through untouched, so the root filter's
rules also run inside the `err` serializer: after `serializeError` has set
`text`, they act on `{ err: <serialized> }`. A pattern such as
`/Bearer \S+/` thus reaches `err.message`, `err.stack` and `err.text`, on
every link of the cause chain, and a path such as `err.details.token`
reaches the key it names. The allow list is skipped there, as `err` is
never dropped by one. A scope's own rules do not reach `err`, since the
serializer is pino's and is set once, for the root.

```ts
import { createLogger } from '@open-tomato/service-logger';

const logger = createLogger('orders', {
  filter: { rules: [{ pattern: /Bearer \S+/, action: 'redact' }] },
});
logger.error({ err: new Error('auth failed: Bearer abc') }, 'failed');
// err.message: 'auth failed: [redacted]', and the same in err.stack and err.text
```

## The request logger

`createHttpLogger` gives each request an id: its `x-request-id` header when
`isTraceId` from `@open-tomato/service` accepts it, one to 64 characters of
`[A-Za-z0-9._:-]`, else `randomUUID()`. A header with a space, of 65
characters or empty is replaced, not trimmed. The id is `req.id`, and
pino-http runs with `quietReqLogger: true` and
`customAttributeKeys: { reqId: TRACE_ID_FIELD }`, so `req.log` binds only
`traceId`. A crumb logged through `req.log` carries `traceId` and no `req`.
The completion line is a child of that logger with `req` bound, so it
carries `traceId` once, beside `req`, `res` and `responseTime`. No
`requestId` field is written; it was the `customProps` binding before, and
would have put a second id key on the completion line.
A `logger` passed in that already binds `traceId` keeps that binding, and
pino-http adds its own under the same key, so its lines carry `"traceId"`
twice and a JSON parser reads the request's id, the last one. Bind the id
through `x-request-id`, not on the logger.

## How it is tested

`src/__tests__/node-format.test.ts` fakes `process.stdout.isTTY` with
`Object.defineProperty`, sets and restores `LOG_FORMAT`, `NODE_ENV`,
`NO_COLOR` and `LOG_LEVEL` by hand, and spies on `process.stdout.write`.
Each rung of the pick is set against the
rungs below it, so a test fails when a rung is skipped or two swap; a
decorated line is checked to not parse as JSON, and a JSON one to parse.
It also checks that `NODE_ENV=development` on a pipe still gives JSON, that a
child keeps the terminal channel and writes before the call returns, and the
`err` chain in both formats.

`src/__tests__/node-destination.test.ts` spies both `process.stdout.write`
and `process.stderr.write`, and fakes and restores both `isTTY`
descriptors. It checks that a `json` and a `terminal` record with
`destination: 'stderr'` reach stderr while stdout receives nothing; that a
TTY stderr with a piped stdout gives `terminal` for `'stderr'` and `json`
for the default; that `LOG_FORMAT` and the `format` option still outrank
that rung; and that a `process.stderr.write` assigned after `createLogger`
ran still receives the line.

`src/__tests__/node-channels.test.ts` checks first that `channels` with
`destination` and with `format` each throw a `TypeError`, then that a
logger with neither `channels` nor `destination` writes one JSON record to
stdout. Against in-memory streams it checks that a `Decorator` function as
a channel's format draws the line, that a `level: 'warn'` channel receives
no `info` record while a level-less channel beside it does, that a `debug`
logger's level-less channel receives `debug`, that a `level: 'debug'`
channel lowers a `warn` logger's level, and that a `terminal` and a `json`
channel each draw the same record their own way. A `process.stderr.write`
swapped after `createLogger` ran still receives a `'stderr'` channel's line.

Inside a vitest worker `process.stdout.isTTY` is `undefined` whether or not
the run sits in a terminal, so a test that reads stdout as JSON pins
`format: 'json'` rather than relying on the worker's stdout; the tests in
`src/__tests__/node.test.ts` do.

`src/__tests__/node-serializer.test.ts` logs through one in-memory `json`
channel and reads `err` back. It checks first the fallbacks: a `toString()`
that throws and one returning a number both give `<name>: <message>`; then
that a 5000-character `toString()` is cut to 1000, that a thrown string
gets `text` and `message` from `String`, that a plain object logged as
`err` is not written to, that both links of a two-link cause chain carry
`text`, and that a `NotFoundError` with details carries
`NotFoundError: order not found (NOT_FOUND)` beside its `details`.

`src/__tests__/node-filter.test.ts` logs through one in-memory `json`
channel. It checks first that a logger with no filter, or one holding
nothing, is pino's own (it carries pino's stream symbol, which the
filtered wrapper does not), that no filter leaves `err` as it is, and that a
malformed filter throws; then that a root `/Bearer \S+/` redact rule leaves
`[redacted]` and no `abc` in `err.message`, `err.stack` and `err.text`,
that an `err.details.token` path rule redacts that key, that the allow
list drops a field and not `err`, that a field rule masks a call's field
without changing the caller's object, that a child's bindings, fields and
message are filtered, and that a scope's own pattern hides a field but not
the text of `err`. The `level` case writes to a spied `process.stdout`,
since a channel's level is fixed when the logger is built: lowering the
wrapper's `level` from `warn` to `info` lets an `info` record through, and
a child's `level` is set apart from its parent's.

`src/__tests__/node-piped.test.ts` fakes `process.stdout.isTTY` both ways. A
piped stdout gets JSON with `traceId`, `domain` and `scope` as plain fields,
through `createLogger` and through `createHttpLogger` alike; a TTY gets a
decorated line, and a TTY with `LOG_FORMAT=json` gets JSON.

`src/__tests__/node.test.ts` also drives `createHttpLogger` with a fake
request and a response that emits `finish`. It checks that a valid
`x-request-id`, 64 characters included, is kept; that one with a space, of
65 characters or empty is replaced by a UUID; that a crumb through `req.log`
has `traceId` and no `req` or `requestId`; and that the raw completion line
holds the `"traceId"` key once, with `req`, `res` and `responseTime`.

## Exports

Besides `createLogger` and `createHttpLogger`, the entry re-exports the
`terminal` and `json` decorators with their `Decorator` type, and the
`LogChannel` type, so a channel's format can wrap a built-in one.
