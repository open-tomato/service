# create-mcp

`createMCP(config)` starts the MCP server in the background: it returns its
handle at once, then wires the transport and, in HTTP mode, starts the
health server.

## Identity

`start()` resolves the service's identity once, at its top, before the
transport is wired: the core's `resolveIdentity` takes `config.identity`
(hand-set fields and detectors, such as the package's `git`) and the
identity variables, with `config.version` as the fallback version, so
`SERVICE_VERSION` or `identity.version` wins over `version`. The logger is
then replaced by `logger.child({ instanceId })`, so the banner and every
later line carry the `instanceId`, and `setup` gets that child. A line
written before identity resolves, such as a detector's `warn`, comes from
the root logger and carries none.

The one frozen identity then goes to each place that shows it:
`MCPContext.identity` in `setup`, the health body's `identity`
(`health.md`), the `started` banner, and `MCPAddress.identity` from
`ready()`. `identity.version` is the version each `McpServer` reports to
clients.

## When `setup` runs

`setup` runs against a fresh `McpServer` each time one is built. In HTTP
mode that is once per client session, when the client's `initialize`
arrives, because a stateful transport serves one session and an
`McpServer` connects to one transport (`http-sessions.md`). A `setup` that
throws there answers that client `500`, is logged, and leaves the server
up. In `stdio` mode it runs once, before the transport is wired, and a
`setup` that throws fails the start.

## What the handle reports

- `ready()` resolves once the transport, and in HTTP mode the health
  server, listen, with an `MCPAddress`: `transport` and `identity`, and in
  HTTP mode the bound `port`, `url`, `healthPort` and `healthUrl`. In
  `stdio` mode it resolves with `{ transport: 'stdio', identity }` once the
  transport is connected.
  It rejects with the error that stopped the start, such as a
  `PortInUseError` under a strict port.
- `healthUrl()` names the asked health port until `ready()` resolves, then
  the bound one, which differs after a fallback. Once started in `stdio`
  mode it returns an empty string.
- `stop()` closes the transport, which in HTTP mode ends every session,
  then the health server; `SIGTERM` calls it.

The transport and health ports come from `resolvePortConfig` (`listen.md`)
and are picked by `wireHttpTransport` (`transport.md`) and
`startHealthServer` (`health.md`), each of which logs its own fallback
warning. Each server also gets the `configKey` that call settled, so a
`PortInUseError` under a strict port names `PORT` or `HEALTH_PORT` when the
variable set the port, and `port` or `health.port` when the config did.
The health server also gets `health.checkTimeoutMs` and
`health.checkCacheMs` (defaults 2 000 and 5 000), which time the checks of
its `${health.path}/ready` route (`health.md`).

## The startup banner

Once both servers listen in HTTP mode, `createMCP` calls the core's
`logStarted` once, with the identity, which writes one `info` record with
message `started`: the identity's `version`, its `revision`, `deployId` and
`environment` when each is set, `transport` (`http`), `url`, `features` and
`healthUrl`, with `fallbackPort` and `healthFallbackPort`, the asked ports,
present only for a server that fell back. The line's `service` and
`instanceId` are the logger's own bindings, each written once; the record
never repeats them. With no identity source set, `version` is the
configured one, default `unknown`.

In `stdio` mode, once the transport is connected, `logStarted` writes the
same record, identity fields included, with `transport` `stdio`, no `url`
and no health fields, since no port is bound.

## Where the logs go

`createMCP` calls `resolveTransport()` once, before it builds its logger,
and `start()` wires the transport that one call picked. The pick also
picks the logger's `destination`: `stderr` on stdio, where stdout carries
the protocol and any other line on it breaks the session, and `stdout` on
HTTP. A `destination` in the `logger` config wins over the pick, so
`logger: { destination: 'stdout' }` puts a stdio server's logs back on
stdout. The logger `setup` receives is that same logger, so a tool's log
lines follow the pick too.

A `logger` config with `channels` gets no `destination`, since each
channel names its own stream and `createLogger` refuses `channels` beside
`destination`. On stdio, a channel whose `stream` is `'stdout'` makes
`createMCP` throw a `TypeError` at once, before the logger is built and
before `ready()` exists, because stdout carries the protocol there; a
`stderr` channel or a stream object is accepted. `MCPConfigSchema`'s
`logger` field hands the config through as it is, so `channels` and
`filter` reach `createLogger` unchanged.

## The `errors` option

`MCPConfig.errors` takes the core's `errors` option: `onError`, called once
per error, and `format`, which turns an error into its response.
`MCPConfigSchema` checks each for being a function and hands it through as
the same function. `throwOnError` is `false` at most, in the type and in
the schema: `true` makes `createMCP` throw at once, before the logger is
built, with

    throwOnError is not available in createMCP: the SDK is the only caller of a tool, so an escalated error would reach no team code, and onError already reports every error

A tool callback that throws or rejects is reported through the core's
`reportError` with this option, so `onError` runs once per throw, and the
client gets an `isError` result whose text is `<code>: <message>` (see
"Tool calls" below).

## The `authorize` option

`MCPConfig.authorize` is a check, `(req) => boolean` or a promise of one,
that decides whether an HTTP request may reach a session. `createMCP` hands
it to `wireHttpTransport` as the same function, and hands over no
`authorize` key when the option is unset, so every request is then served.
`transport.md` has what the transport does with it: it asks on every
request, only an answer of exactly `true` lets one through, any other gets
`401`, and a throw or a rejection gets `500`. The check reads headers and
never the body.

Two places never call it. In `stdio` mode there is no request to ask about,
since the client is the process that started the server. The health server
does not get it, so the `HEALTH_PORT` routes answer without a credential.

`MCPConfigSchema` refuses any value but a function, `null` included, with
`authorize must be a function`. `createMCP` then throws at once, before a
port is opened, so a wrong value never leaves the server open.
The exception is `undefined`, which counts as
unset: a check picked at start-up, such as one that depends on an
environment variable, must fall back to a function that refuses, not to
`undefined`.

## Tool calls

`createSessionServer` passes each new `McpServer` to `instrumentServer`
before `setup` runs, with the logger binding `instanceId`, `config.errors`
and the identity. Every tool `setup` registers through `registerTool` or
`tool` then gets a fresh `traceId` per call, an entry line, a closing line,
and a throw reported through `reportError`. Inside a tool callback,
`ctx.logFor(extra)` returns that call's logger, whose records carry the
`traceId`, the `sessionId` in HTTP mode and the `entryAt`; outside a call
it returns `ctx.logger`. `tool-calls.md` has the wrapper itself.

## When the start fails

A failed start rejects `ready()` and logs `Failed to start MCP server` at
`error`. Outside `NODE_ENV=test` it then exits the process with code 1;
under `NODE_ENV=test` the process stays up so a test can read the
rejection. A health server that cannot listen closes the already listening
transport first, so its port is not left held. The rejection is handled
inside `createMCP` too, so a caller that never calls `ready()` sees no
unhandled rejection.

## How it is tested

`tests/createMCP.test.ts` mocks the transport, the health server, the
logger and `McpServer`, and has the mocks report chosen picks. The mocked
root logger's `child` returns a separate mock, so a case can tell which of
the two a line reached. The identity variables but `NODE_ENV` are cleared
before each case, so `identity.environment` is `test`. It checks
the `ready()` address, identity included, in HTTP and `stdio` mode,
`healthUrl()` before and after `ready()`, the one `started` record with and without both
fallbacks, the `stdio` record with no `url` and its absence when the stdio
transport fails, that the transport is resolved once and before the
logger is built, the options `createLogger` receives on stdio, on HTTP
and on stdio with `logger: { destination: 'stdout' }`, the `version` and
`features` defaults, the version handed to `McpServer`, the exit outside
`NODE_ENV=test` and its absence under it, the `configKey` each server
receives with and without `PORT` and `HEALTH_PORT` set, the check timing
it receives by default and from the `health` config, that the transport
is closed when the health server fails, and that an unawaited failure
raises no `unhandledRejection`, and that `errors: { throwOnError: true }`
throws the refusal message before the logger is built. It also calls the session factory the
mocked transport received, to check that HTTP mode runs `setup` on a fresh
server per session and none at startup, that a failing `setup` there
leaves the server started, and that `stdio` runs `setup` once on the
server its transport gets. For tool calls it checks that a `setup` reading
`server.registerTool` sees a function other than
`McpServer.prototype.registerTool`, so the instance is instrumented before
`setup` runs, and that `ctx.logFor({})` returns `ctx.logger`. For identity it checks that the root logger's
`child` is called once with the resolved `instanceId` and that the banner,
the transport and the health server get the child, that identity resolves
before the transport is wired, that each start takes a fresh `instanceId`
when `INSTANCE_ID` is unset, that `McpServer` reports `SERVICE_VERSION` or
`identity.version` over `version` in both modes, that the banner carries
`revision`, `deployId` and `environment` and never `instanceId` in both
modes, and that the health server and `setup`, in both modes, get the
same frozen identity `ready()` resolves. Removing the rejection handler, the
test-mode guard, the transport close, the configured version,
`healthFallbackPort`, the bound `healthUrl`, the stderr pick, the config's
precedence over it, the absence of `url` on the stdio record or the
`configKey` handed on each fails at least one case, and so does removing
the `child` binding, handing `McpServer` the configured `version`, or
leaving `identity` off the health server, the `stdio` address or the
banner.
For `authorize` it checks that HTTP mode hands `wireHttpTransport` the same
function, that the key is absent when the option is unset, that the health
server never gets it, and that `authorize: null` throws with neither server
started.
`tests/schema.test.ts` checks that `MCPConfigSchema` refuses
`errors.throwOnError: true` with that message and a non-function
`errors.onError`, and keeps an accepted `onError` as the same function;
`tests/types.test.ts` checks that `MCPConfig` takes `errors: { onError }`
and refuses `throwOnError: true` in its type, and that
`MCPContext['logFor']` takes the SDK's `RequestHandlerExtra` and returns a
`Logger`. Widening `throwOnError` back
to the core's boolean fails both refusal cases.
For `authorize`, `tests/schema.test.ts` checks that `null`, `true` and a
string are refused with the message, that an accepted function is kept as the
same one and that the key is absent when it is not given;
`tests/types.test.ts` checks that `MCPConfig` takes a sync and an async check
over `IncomingMessage` and refuses one that answers a string in its type.
`tests/createMCP.authorize.integration.test.ts` starts real servers on ports
the system picks. It checks that the SDK's client connects and lists tools
with the credential and is refused with `401` without it, before `setup`
runs; that an open session's id with no credential gets `401`; that the
`HEALTH_PORT` routes answer `200` without asking the check; that a check
that throws leaves one record holding the error's name, not its message or
the header, and a server that still serves; and that with the option unset
an `initialize` opens a session, a `GET` with no session id gets `400` and
an unknown id gets `404`. Asking the check after the session table has had
the request fails every case but the unset one.
`tests/createMCP.ports.integration.test.ts` catches the logger where
`createMCP` builds it, holds both ports with real sockets, and checks the
fallback, the strict rejection, and the message of
that rejection: `health.port` when the config set the port, `HEALTH_PORT`
or `PORT` when the variable did.

`tests/http-server.integration.test.ts` starts a real server and checks
that its health body carries the identity `ready()` resolves.

`tests/createMCP.destination.test.ts` runs the start through the real logger
and checks which stream the `setup` line, the `started` banner and the
shutdown lines reach: stderr only on stdio, stdout on HTTP, and stdout on
stdio when `logger: { destination: 'stdout' }` names it. With `channels`,
it checks that a `stdout` channel on stdio, alone or beside a `stderr` one,
throws the `TypeError`, that a `stderr` channel on stdio carries the
`setup` line and the banner with nothing on stdout, that an in-memory
channel on HTTP gets those lines while stdout and stderr get none, so no
`destination` was set, and that a `filter` beside the channels removes its
field from the banner. Dropping the refusal fails the two refusal cases;
setting `destination` beside `channels` fails the other three.
`tests/stdio-logs.integration.test.ts` spawns `tests/fixtures/stdio-server.ts`
under `MCP_TRANSPORT=stdio` and `LOG_LEVEL=debug`, and checks that stdout
carries only JSON-RPC messages while the `debug` and `info` tool lines reach
stderr. The fixture's `authorize` writes a marker to stderr and answers
`false`, and the test checks that the tool call is answered all the same and
that the marker never appears.

## Usage

```ts
import { createConsoleLogger } from '@open-tomato/service';
import { createMCP } from '@open-tomato/service-mcp';

const handle = createMCP({
  serviceId: 'notes',
  version: '1.2.0',
  features: { search: true },
  setup: (server) => {
    server.registerTool('ping', { description: 'Answers pong' }, () => ({
      content: [{ type: 'text', text: 'pong' }],
    }));
  },
});

const { url, healthUrl, identity } = await handle.ready();
// the bound URLs, after any fallback, and the instance that answers on them
createConsoleLogger('probe').info({ url, healthUrl, instanceId: identity.instanceId }, 'notes is up');
await handle.stop();
```
