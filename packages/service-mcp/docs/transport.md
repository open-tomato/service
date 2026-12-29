# transport

Picks and connects the MCP transport.

- `resolveTransport()` reads `MCP_TRANSPORT` at call time: `stdio` answers
  `'stdio'`, and any other value, or none, answers `'http'`.
- `wireHttpTransport(config)` starts a `node:http` server that hands each
  request to a session table from `createHttpSessions`
  (`http-sessions.md`), once `config.authorize`, when set, has let it
  through: each client's `initialize` gets its own stateful
  `StreamableHTTPServerTransport`, connected to a fresh server from
  `config.createSessionServer`. It resolves once the server listens, with
  the bound `port`, the `requested` port, `fellBack`, `sessionCount()`, and
  `close()`, which ends every session, then drops open connections and
  closes the server. A session that cannot be opened, and a request that
  fails, are logged at `error`.
- `wireStdioTransport(server)` connects a `StdioServerTransport` over the
  process's stdin and stdout.

## How it picks its port

The HTTP server listens through `listenOnPickedPort` (`listen.md`), the
same way as the health server (`health.md`). Without `config.strict`, a
taken port falls back to the first free one of the next 20, and
`warnOnFallback` logs a `warn` record naming the taken port, the bound one,
`strictPort` and `PORT_STRICT`. With `config.strict`, or when the whole
range is taken, the promise rejects with `PortInUseError`, which names
`config.configKey` (default `port`) and logs no warning. `requested` and
`fellBack` let the caller report the fallback it took.

Once the server listens it carries an `error` listener that logs at
`error`, so a later server error is reported instead of thrown as an
unhandled `error` event.

## Who may reach a session

`config.authorize` is an optional check, `(req) => boolean` or a promise of
one. The transport asks it about every request, whatever the method or path,
before the session table sees the request. A request that carries the id of an
open session is asked about too, so a leaked session id does not skip the
check. Left unset, each request goes straight to the table, with no wait
added.

| The check | The client gets | The log gets |
|---|---|---|
| answers exactly `true` | what the session table answers | nothing |
| answers anything else, such as `undefined`, `1` or `'true'` | `401`, `WWW-Authenticate: Bearer`, `{"error":"unauthorized"}` | nothing |
| throws or rejects | `500`, `{"error":"internal"}` | one `error` record |

Every refusal is the same, so it does not tell a caller why it was refused.
Neither a refusal nor a failed check opens a session or touches an open one,
and the server goes on to serve the next request.

The record of a failed check is `{ errorName }` with the message
`MCP authorize check failed`. `errorName` is the error's `name`, or the
`typeof` of a thrown value that is no `Error`. The error's message and stack
stay out of the log because either may hold the credential the check was
reading.

The check must read headers only: the session table reads the body after it.
It runs once per request, so an event stream that is already open stays open
after its credential is revoked. Its answer ties no session to a caller.

When a client drops its `GET` while the check waits, the request ends there.
An event stream opened on the closed response would never end, and the SDK
would answer the session's next `GET` with `409`.

### A body nobody read

The transport answers a refusal without reading the request body. The runtime
reads what the client still sends and throws it away, so nothing of it is
parsed or kept. Measured on Node 24.18.0 and Bun 1.4.4:

- A refused `POST` of 100 B, 1 MB and 20 MB, 20 times each: the client read
  the `401` and its body every time.
- A served request after a refused 1 MB `POST`, on the same keep-alive
  socket: it read its own body.
- A chunked body that never ends: the `401` came at once, and
  `requestTimeout` closed the socket. The transport leaves that at Node's
  default, 300 seconds.

So a refusal needs neither a drain nor a `Connection: close` of its own.

## How it is tested

`tests/transport.test.ts` covers `resolveTransport` for each value of
`MCP_TRANSPORT`, then wires real transports on port `0` so no test names a
fixed port. It checks that port `0` resolves with the system's port, that a
free asked port is used with no warning, that a port held by a real
`node:net` server falls back to a later port that the transport answers on
and logs the one warning with its fields and message, that `strict`
rejects with `PortInUseError` naming `port` (or the given key) and logs
nothing, and that an `error` emitted after listening reaches
`logger.error`. Removing the `onPicked` hook fails the fallback case, and
removing the `error` listener fails the last one, so both checks can fail.

The same file covers `authorize` on real servers at port `0`:

- An `initialize` refused with `false`, and with `undefined`, `1`, `'true'`
  and a promise of `'yes'`, gets the `401` and builds no session server.
- A refused `POST`, `GET` and `DELETE` with an open session's id leave the
  session counted. `OPTIONS` and a path other than `/mcp` are refused too.
- A missing and a malformed `Authorization` header get the same answer.
- `true` and a promise of `true` reach the table, and a 256 KiB `initialize`
  body arrives whole after a check that waits.
- A throw and a rejection get the `500`, open no session and leave one
  record, and the next request is served. Everything the logger received is
  searched for the error's message and the `Authorization` value.
- A client that leaves while the check waits does not block the session's
  next `GET`.
- A refused `POST` with a body of 1 MB gets its `401`.

Accepting any truthy answer, adding the error to the record, or dropping the
`await` on the check each fails at least three of these cases.

`tests/http-transport.integration.test.ts` runs the SDK's own client
against the transport with the `Bun` global removed: one client calls a
tool and the port is free again after `close()`, two clients connect at
once and each list tools on their own session, a client ends its session
and connects again without a restart, and `close()` ends every open
session.

## Usage

The package entry exports `resolveTransport` only; `wireHttpTransport` and
`wireStdioTransport` are internal to the adapter. `createMCP` calls
`wireHttpTransport` in HTTP mode with the port and strict flag from
`resolvePortConfig` and its own logger, and reads the bound port from the
handle it gets back:

```ts
import { createConsoleLogger } from '@open-tomato/service';
import { resolveTransport } from '@open-tomato/service-mcp';

const logger = createConsoleLogger('my-svc');
logger.info({ transport: resolveTransport() }, 'transport'); // 'http' unless MCP_TRANSPORT=stdio
```
