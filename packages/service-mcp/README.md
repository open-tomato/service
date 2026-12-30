# @open-tomato/service-mcp

[![npm](https://img.shields.io/npm/v/@open-tomato/service-mcp?label=npm&color=cb3837)](https://www.npmjs.com/package/@open-tomato/service-mcp)
[![CI](https://github.com/open-tomato/service/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/open-tomato/service/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/open-tomato/service/blob/main/LICENSE)

A Model Context Protocol server in one call. `createMCP` builds an
`McpServer` from the [official SDK](https://www.npmjs.com/package/@modelcontextprotocol/sdk),
hands it to your `setup` to register tools, resources and prompts, picks
the transport from the environment, and serves a health endpoint beside it.

Part of the [@open-tomato/service](https://github.com/open-tomato/service)
stack; HTTP clients come from
[`@open-tomato/service`](https://www.npmjs.com/package/@open-tomato/service),
re-exported here.

```sh
npm install @open-tomato/service-mcp zod
```

## A server

```ts
import { z } from 'zod';

import { createMCP } from '@open-tomato/service-mcp';

createMCP({
  serviceId: 'notes',
  setup(server) {
    server.registerTool(
      'echo',
      { description: 'Echo a message', inputSchema: { message: z.string() } },
      async ({ message }) => ({ content: [{ type: 'text', text: message }] }),
    );
  },
});
```

By default the server listens over HTTP with the SDK's Streamable HTTP
transport, on `port`, else `PORT`, else `8080`; it answers on any path, so
clients can use `http://localhost:8080/mcp`. Each client gets its own
session: its `initialize` builds a fresh `McpServer`, runs `setup` against
it, and the `Mcp-Session-Id` header routes the client's later requests to
it. Several clients can be connected at once, and a client can reconnect
without a restart. A request with a session id the server no longer holds
gets `404`, the spec's signal to start a new session. `setup` runs once per
connecting client in this mode, so keep its side effects cheap; one that
throws answers that client `500` and leaves the server up. With
`MCP_TRANSPORT=stdio` it talks over stdin and stdout instead, which is how
desktop MCP clients start a local server, and `setup` runs once at startup.
Under stdio, anything on stdout that is not protocol breaks
the session, so the server's logger writes to stderr with nothing set, the
`logger` that `setup` receives included. A `destination` in the `logger`
config overrides that pick: `logger: { destination: 'stdout' }` puts the logs
back on stdout, which is only safe over HTTP. See [Logging](#logging).

## Who may call the server

Over HTTP, a server without `authorize` serves every caller that reaches its
port. `authorize` is a check on each request: only an answer of exactly
`true` lets the request reach a session. The first example takes an API key
from the environment and compares it in constant time. It refuses every
request while the key is unset or empty, so a header such as
`Bearer undefined` never passes:

```ts
import { createHash, timingSafeEqual } from 'node:crypto';

import { createMCP } from '@open-tomato/service-mcp';

const API_KEY = process.env['API_KEY'] ?? '';

// Hashing both sides gives equal lengths, which timingSafeEqual requires.
const digest = (text: string): Buffer => createHash('sha256').update(text)
  .digest();

createMCP({
  serviceId: 'notes',
  authorize(req) {
    if (API_KEY === '') return false;
    const header = req.headers.authorization ?? '';
    return timingSafeEqual(digest(header), digest(`Bearer ${API_KEY}`));
  },
  setup() {
    // register the tools here
  },
});
```

The second accepts that key, or a token the app minted at its own login:

```ts
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { createMCP } from '@open-tomato/service-mcp';

const API_KEY = process.env['API_KEY'] ?? '';

const digest = (text: string): Buffer => createHash('sha256').update(text)
  .digest();

// Tokens the app minted, each with its expiry in milliseconds.
const minted = new Map<string, number>();

export function mintToken(): string {
  const token = randomBytes(32).toString('base64url');
  minted.set(token, Date.now() + 60 * 60 * 1000);
  return token;
}

function isMinted(token: string): boolean {
  const expires = minted.get(token);
  return expires !== undefined && expires > Date.now();
}

createMCP({
  serviceId: 'notes',
  authorize(req) {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) return false;
    const token = header.slice('Bearer '.length);
    if (API_KEY !== '' && timingSafeEqual(digest(token), digest(API_KEY))) return true;
    return isMinted(token);
  },
  setup() {
    // register the tools here
  },
});
```

The check is asked on every HTTP request, whatever its method or path. A
request that carries an open session's id is asked too, before the session
table sees it. Anything but `true` is refused the same way: `401`, with
`WWW-Authenticate: Bearer` and the body `{"error":"unauthorized"}`, so a
missing or malformed header looks like a wrong key. A check that throws or
rejects answers `500` with `{"error":"internal"}`, opens no session, and
logs one `error` record, `MCP authorize check failed`. The record names the
error's `name` and nothing else of it: not its message, its stack, the
request's headers or a token.

Keep the check to a header read and a lookup. It must not read the body,
since the session table reads it next and would get an empty stream. The
check is awaited on every request, so a slow one slows every request. A
refused request's body is never parsed: the runtime throws it away.

The check runs once per request, so an event stream that is already open is
not asked again. Stdio never calls it, and neither does the health server,
so the health route answers without a credential.

## Calling other services from a tool

```ts
import { z } from 'zod';

import { createHttpClient, createMCP } from '@open-tomato/service-mcp';

class NotesApi {
  async search(query: string): Promise<string[]> {
    const res = await fetch(`http://notes-api:3000/search?q=${encodeURIComponent(query)}`);
    return await res.json() as string[];
  }
}

const notesApi = createHttpClient(new NotesApi(), { name: 'notes-api', retry: { attempts: 3 } });

const handle = createMCP({
  serviceId: 'notes',
  clients: [notesApi],
  health: { port: 3001, path: '/health' },
  setup(server, { logger }) {
    server.registerTool(
      'search_notes',
      { description: 'Search the notes', inputSchema: { query: z.string() } },
      async ({ query }) => {
        logger.debug({ query }, 'searching notes');
        const hits = await notesApi.search(query);
        return { content: [{ type: 'text', text: hits.join('\n') }] };
      },
    );
  },
});

console.log(handle.healthUrl()); // http://localhost:3001/health
```

The client retries and goes through a circuit breaker on every call; see
[`@open-tomato/service`](https://www.npmjs.com/package/@open-tomato/service)
for the options. Listing it in `clients` puts its breaker state in the
health response. `ctx.clients` also holds it, keyed by the client's name,
which is `http-client` for every client today, so call the client itself as
above.

## Ports and the banner

The HTTP transport listens on `port`, else `PORT`, else `8080`. The health
server does the same with `health.port`, else `HEALTH_PORT`, else `3001`. A
taken port is not an error by default: the server takes the first free port
of the next 20, and logs a `warn` record before it listens, such as:

```text
port 8080 is taken, falling back to 8081; set strictPort or PORT_STRICT=true to fail instead
```

The health server's record names `health.strictPort` and
`HEALTH_PORT_STRICT` the same way.

A fallback can hide two copies of a service that both look healthy: the
second one quietly takes 8081 while the first holds 8080. For deploys, set
`strictPort: true` (or `PORT_STRICT=true`), and `health.strictPort: true`
(or `HEALTH_PORT_STRICT=true`), so a taken port stops the server instead.
The error is a `PortInUseError` with the code `PORT_IN_USE`, and its message
names the port and the config key that sets it, such as
`port 8080 is taken; set port to a free port`. A `PORT` or `HEALTH_PORT` that
is not a whole number makes `createMCP` throw a `RangeError`.

Once both servers listen in HTTP mode, the server logs one `info` record
with the message `started`, the startup banner:

- `service`, the `serviceId`;
- `instanceId`, the identity's, which the server's logger binds on every
  line it writes after the identity resolves, tool lines included;
- `version`, the identity's: `identity.version`, `SERVICE_VERSION`, a
  detector's answer, the config's `version`, or `unknown`; `McpServer`
  reports the same version to clients;
- `revision`, `deployId` and `environment`, the identity's, each only when a
  source answered it;
- `transport`, which is `http`;
- `url`, `http://localhost:<port>`;
- `features`, the object from the config, `{}` by default;
- `healthUrl`, `http://localhost:<port>/health`;
- `fallbackPort`, the port that was asked for, present only after the
  transport fell back;
- `healthFallbackPort`, the health port that was asked for, present only
  after the health server fell back.

In `stdio` mode the same record is written once the transport is connected,
with `transport` `stdio` and no `url` or health fields. It goes through the
logger, so with nothing set it lands on stderr, and on stdout only when
`logger: { destination: 'stdout' }` overrides the pick.

`ready()` resolves with the bound address once the servers listen: the
`transport` and the resolved `identity`, and in HTTP mode the transport's
`port` and `url` and the health server's `healthPort` and `healthUrl`. These
are the bound ports, which differ from the asked ones after a fallback.
`healthUrl()` names the asked health port until `ready()` resolves, then the
bound one.

```ts
import { createMCP } from '@open-tomato/service-mcp';

const handle = createMCP({ serviceId: 'notes', setup() {} });

const { url, healthUrl } = await handle.ready();
console.log(`notes serves MCP at ${url}, health at ${healthUrl}`);
```

## Health

A small HTTP server, separate from the MCP transport, answers `GET` on
`health.path`:

```json
{
  "status": "ok",
  "serviceId": "notes",
  "clients": { "http-client": { "status": "running" } },
  "identity": { "version": "1.2.0", "instanceId": "orders-1", "environment": "production" }
}
```

`identity` is the one `createMCP` resolved at start-up.

It answers `200` while the status is `ok` or `degraded`, and `503` once it
is `error`. It runs no check, so a check's verdict never reaches it.

`${health.path}/ready` runs the clients' checks and answers the core's health
report: `200` when ready, `503` when not, with `Cache-Control: no-store`. A
client counts towards `ready` only when its `required` is `true`.
`health.checkTimeoutMs` and `health.checkCacheMs` time those checks; see the
config table. `${health.path}/live` answers `200 {"live":true}` while the
process answers, and runs no check.

`buildHealthResponse`, `startHealthServer` and
`createHttpSessions`, the per-client session table, are exported for custom
setups.

## Logging

The logger reads `LOG_LEVEL` (default `info`). Its format is picked once:
`LOG_FORMAT=terminal` or `LOG_FORMAT=json` picks one outright. Without it, the
logger looks at the stream it writes to: a terminal there gets readable,
coloured lines, and anything else gets pino's JSON records. A pipe stays JSON
on purpose: whatever takes the records into a logging system should get the
raw records and decorate them itself, since pino's JSON is not readable by a
person. `NODE_ENV` plays no part, so a server run by hand in a terminal prints
readable lines whatever its environment. Setting `NO_COLOR` to any non-empty
value turns colour off in the terminal format.

On stdio the logs go to stderr, because stdout carries the protocol, and with
nothing set the format follows stderr's TTY. Run by hand in a terminal, where
stdout is a pipe and stderr is the terminal, the server prints readable lines.
Spawned by an MCP client, stderr is a pipe, so the client gets JSON records.
`logger: { destination: 'stdout' }` overrides the pick, and the format then
follows stdout's TTY. Over HTTP the logs stay on stdout, so the same rule
picks the format there.

A tool's own lines come from `ctx.logFor(extra)`, which `setup` receives on
`ctx`. Called with the `extra` the SDK hands the tool callback, it returns the
logger of the call the tool runs in, so its lines join that call's entry and
closing lines; outside a call it returns `ctx.logger`, the server's logger. See
[Tool calls](#tool-calls). Chain `scoped(inDomain(ctx.logFor(extra), 'Notes'),
'search')` in the handler, with both helpers imported from
`@open-tomato/service` (this package does not re-export them), and each record
names the domain and the scope it was written under. A step goes in the context
object of its call, `{ step: 'fetch' }`, and is never bound: a step bound on a
child would stick to every later record. The `debug` step below follows the
level rule of the service logger's README: routine steps are `trace` or
`debug`, and only the key steps of the critical path are `info`.

```ts
import { z } from 'zod';

import { inDomain, scoped } from '@open-tomato/service';
import { createMCP } from '@open-tomato/service-mcp';

createMCP({
  serviceId: 'notes',
  setup(server, ctx) {
    server.registerTool(
      'search_notes',
      { description: 'Search the notes', inputSchema: { query: z.string() } },
      async ({ query }, extra) => {
        const log = scoped(inDomain(ctx.logFor(extra), 'Notes'), 'search');
        log.debug({ step: 'fetch', query }, 'notes requested');
        return { content: [{ type: 'text', text: '' }] };
      },
    );
  },
});
```

The `fetch` record draws `Notes:search:fetch`, so the line says which call
wrote it, and its trace id ties it to that call's entry and closing lines.

## Tool calls

Each tool call gets its own trace id. The server wraps every tool that `setup`
registers through `registerTool` or `tool`, so a tool needs no change to get
these lines. A call writes through the server's logger:

- the entry line at `info`, `tool <name> called`;
- the tool's own lines, when it writes them through `ctx.logFor(extra)`;
- the closing line at `info`: `tool <name> → ok <n>ms`, `→ isError <n>ms` when
  the tool's result has `isError: true`, or `→ error <n>ms` when the tool threw.

Every record of the call holds its `traceId`. Over HTTP it also holds the
`sessionId` of the client that made the call, so the session id says which
client and when, and the trace id says which call. Over stdio, and in memory,
there is no session, and the records hold no `sessionId` key. A tool's own
lines also hold `entryAt`, which the terminal format draws as `+<n>ms`, the
time since the call began. The entry and closing lines hold none, since the
closing line already says its time.

A call over HTTP in the terminal format, with the session id and the trace id
shortened:

```text
12:10:00.001 INFO  notes  4c1d9e02  tool search called  sessionId=5f0a…
12:10:00.019 DEBUG notes  4c1d9e02  index hit  hits=3  +18ms
12:10:00.020 INFO  notes  4c1d9e02  tool search → ok 19ms
```

To read one call, filter the records on its `traceId`; the entry line holds
it, and so do the other two.

A tool's own lines go through `ctx.logFor(extra)`, the `extra` the SDK passes
as the callback's last argument:

```ts
import { z } from 'zod';

import { createMCP } from '@open-tomato/service-mcp';

createMCP({
  serviceId: 'notes',
  setup(server, ctx) {
    server.registerTool('search', { inputSchema: { q: z.string() } }, async ({ q }, extra) => {
      const log = ctx.logFor(extra);
      log.debug({ q, hits: 3 }, 'index hit');
      return { content: [{ type: 'text', text: 'ok' }] };
    });
  },
});
```

A tool that throws, or rejects, is reported through the core's `reportError`
with the `errors` config. `errors.onError` runs once for the error, with the
context `transport: 'mcp'`, `entry: { tool }`, the call's `traceId` and the
service's identity, so a team's tracker gets one report per failing call that
matches the call's lines:

```ts
import { createMCP } from '@open-tomato/service-mcp';

createMCP({
  serviceId: 'notes',
  errors: {
    onError: (error, ctx) => tracker.report(error, ctx), // the team's own tracker
  },
  setup() {
    // register the tools here
  },
});
```

The client gets an `isError` result, not the raw error. Its text is
`<code>: <message>` from the core's formatted response. An error with a 4xx
status keeps its message, so a not-found error answers `NOT_FOUND: <message>`,
unless it is marked `expose: false`, which gives the status's own message.
A 4xx thrown by a method of a `createHttpClient` client answers
`BAD_GATEWAY: Bad gateway` instead. When the model should read that something
does not exist, return `undefined` from that method and throw a
`NotFoundError` in the tool.
An error with a 5xx status, or with no status, answers `INTERNAL_ERROR` with the
generic message, so the text of a `TypeError` never reaches the client, while
`onError` still receives the error itself.

The SDK raises some errors itself, outside the tool's callback: an unknown tool
name, arguments that fail the input schema, and output that fails the tool's
`outputSchema`. Those come back as the SDK's own `isError` results, and never
reach `onError`. Each has its own line, or none:

- an unknown tool name answers `MCP error -32602: Tool <name> not found`, and
  writes no line from the wrapper;
- arguments that fail the input schema write no line;
- output that fails the `outputSchema` closes `tool <name> → ok <n>ms`, since
  the tool itself returned, while the client gets the SDK's `isError` result
  naming the validation error.

A tool that returns `isError: true` on its own closes `→ isError` and does not
reach `onError`; the result passes on as the tool returned it. A callback
replaced later with `update({ callback })` is wrapped the same way, so its
lines and its throws behave as above.

The long-running tool calls spec is
[issue 25](https://github.com/open-tomato/service/issues/25). It fits this
wrapper once its `ctx.logger` is `ctx.logFor(extra)` and its `registerTools`
registers through the wrapped `registerTool`. Whichever of the two lands second
builds on the first.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `serviceId` | required | names the server in logs and health |
| `setup(server, ctx)` | required | registers tools, resources and prompts, once per HTTP session; `ctx` has `logger`, `identity` and `clients` |
| `clients` | `[]` | HTTP clients whose state the health response reports |
| `port` | `PORT`, else `8080` | the HTTP transport's port; a taken one falls back, see [Ports and the banner](#ports-and-the-banner) |
| `strictPort` | `PORT_STRICT`, else `false` | a taken transport port rejects with `PortInUseError` instead of falling back |
| `version` | `'unknown'` | the fallback version, taken when `identity.version`, `SERVICE_VERSION` and every detector leave it unset |
| `identity` | none | identity fields set by hand and the detectors to run, such as `git` from this package in `identity.detectors`; see [Ports and the banner](#ports-and-the-banner) |
| `features` | `{}` | feature flags or settings, strings, numbers or booleans, shown in the banner |
| `health.port` | `HEALTH_PORT`, else `3001` | the health server's port |
| `health.strictPort` | `HEALTH_PORT_STRICT`, else `false` | a taken health port rejects with `PortInUseError` instead of falling back |
| `health.path` | `'/health'` | the health route; `${health.path}/ready` and `${health.path}/live` sit beside it |
| `health.checkTimeoutMs` | `2000` | milliseconds each client check gets on `${health.path}/ready`, above 0 |
| `health.checkCacheMs` | `5000` | milliseconds a ready run is shared with later polls, 0 or more |
| `logger` | defaults | `LoggerOptions` for the server's logger, `format` included |
| `errors` | none | the core's `errors` option: `onError` and `format`, which a failing tool call reads (see [Tool calls](#tool-calls)); `throwOnError: true` is refused, as the paragraph below the variables table says |
| `authorize` | none | HTTP only: asked on every request, and only `true` lets one through; a throw answers `500`, see [Who may call the server](#who-may-call-the-server) |

| Environment variable | Default | Meaning |
|---|---|---|
| `MCP_TRANSPORT` | HTTP | `stdio` serves over stdin and stdout, and its logs go to stderr; see [Logging](#logging) |
| `PORT` | `8080` | the HTTP transport's port, read when `port` is unset |
| `PORT_STRICT` | `false` | `true` or `1` makes a taken transport port an error, read when `strictPort` is unset |
| `HEALTH_PORT` | `3001` | the health server's port, read when `health.port` is unset |
| `HEALTH_PORT_STRICT` | `false` | `true` or `1` makes a taken health port an error, read when `health.strictPort` is unset |
| `LOG_LEVEL` | `info` | the logger's level |
| `LOG_FORMAT` | by TTY | `terminal` or `json` picks the logger's format; see [Logging](#logging) |

`errors.throwOnError: true` is refused: `createMCP` throws at once, before
the logger is built, with the message `throwOnError is not available in
createMCP: the SDK is the only caller of a tool, so an escalated error would
reach no team code, and onError already reports every error`. An escalated
error exists to reach a team's code, and an MCP tool is called by the SDK
alone. `errors.onError` and `errors.format` are read by tool calls; see
[Tool calls](#tool-calls).

`createMCP` returns `{ ready(), stop(), healthUrl() }`. `ready()` resolves
with the bound address, see [Ports and the banner](#ports-and-the-banner),
and rejects with the error that stopped the start, such as a
`PortInUseError` under a strict port. A failed start also logs the error
and, outside `NODE_ENV=test`, exits the process with code 1, so a server
that never calls `ready()` still fails loudly. `stop()` closes every
session, the transport and the health server, and `SIGTERM` calls it for
you.

## Requirements

Node.js 22 or later, or Bun. ESM only. `zod` 4 for tool schemas.

## Links

- [The stack's README](https://github.com/open-tomato/service#readme)
- [Changelog](https://github.com/open-tomato/service/blob/main/packages/service-mcp/CHANGELOG.md)
- [Issues](https://github.com/open-tomato/service/issues)

Licensed under Apache-2.0.
