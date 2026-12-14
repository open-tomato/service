# tool-calls

`instrumentServer(server, options)` gives every tool call on one
`McpServer` its own trace id, an entry line and a closing line, and reports
a tool's throw through the core's `reportError`. `logFor(extra, fallback)`
hands a tool the logger of the call it is running in.

## What a call writes

`options` is `{ logger, errors?, identity? }`. Each call of a wrapped
callback:

1. takes a fresh `traceId` from `crypto.randomUUID()`, and the
   `sessionId` from the SDK's `extra` when it is a string; an in-memory
   or stdio call has none, and its records hold no `sessionId` key;
2. builds a line logger, `logger.child({ traceId, sessionId? })`, and a
   call logger, the line logger's child binding `entryAt`, the time the
   call began, and keeps the call logger in a module-level `WeakMap` keyed
   by `extra`;
3. writes `tool <name> called` at `info` through the line logger, so the
   entry record has no `entryAt`;
4. awaits the tool and writes `tool <name> → ok <n>ms`, or
   `tool <name> → isError <n>ms` when the result has `isError: true`, and
   returns the result unchanged;
5. on a throw or a rejection, calls `reportError` with the call logger,
   `options.errors` and the context `{ transport: 'mcp', entry: { tool },
   traceId, identity }`, so `errors.onError` runs once and the error's one
   line carries the call's `traceId` and `entryAt`; then writes
   `tool <name> → error <n>ms` and answers
   `{ isError: true, content: [{ type: 'text', text: '<code>: <message>' }] }`
   from the formatted response. An unknown error answers
   `INTERNAL_ERROR` with the generic message, so its own message never
   reaches the client. An escalated outcome is answered the same way,
   since only the SDK would catch a rethrow.

`logFor(extra, fallback)` returns the call logger kept for `extra`, whose
records carry the call's `traceId` and `entryAt`, or `fallback` for an
object no call owns. A tool's own lines through it therefore join the
entry and closing lines of its call.

## Why the instance, and not the `tools/call` handler

`instrumentServer` replaces `registerTool` and `tool` on the server
instance. The `McpServer` prototype is never touched, so a second server
never passed to it keeps the SDK's methods. Each replacement wraps the last
argument when it is a function, as the tool's name is the first, then calls
the SDK's own method in the same synchronous call. Nothing is awaited
before that call, so `tools/list` keeps the order the tools were
registered in. The `RegisteredTool` comes back as the same object, with its
`update` wrapped, so `update({ callback })` installs a wrapped callback and
`update({ name })` renames the tool in its later lines.

Wrapping the `tools/call` request handler would mean replacing the SDK's
own handler, which also looks the tool up, checks its input, runs task
tools and checks its output. The wrapper would have to re-implement that
or sit outside it, where it sees no throw: the SDK's handler catches every
error and turns it into an `isError` result carrying the raw message. The
callback is the one place where the tool's own throw is still a throw.

## What stays with the SDK

- An unknown or disabled tool name never reaches a callback. For an
  unknown name the SDK answers an `isError` result,
  `MCP error -32602: Tool <name> not found`, with no `onError` call and no
  record from the wrapper.
- Input validation runs before the callback, so a call with bad arguments
  writes no line and runs no `onError`.
- Output validation runs after the callback has returned. A tool whose
  `structuredContent` fails its `outputSchema` writes
  `tool <name> → ok <n>ms`, since the tool itself returned, while the client
  gets the SDK's `isError` result naming the validation error.
- Tools registered with `registerToolTask`, and tools registered before
  `instrumentServer` ran, are not wrapped.

## How it is tested

`src/tool-calls.test.ts` runs a real `McpServer`, instrumented with a pino
logger from `service-logger` writing JSON into memory and a `vi.fn()`
`onError`, and a `Client` connected over the SDK's `InMemoryTransport`.
The negative cases come first: a throwing `registerTool` tool runs
`onError` once with the call's `traceId` and answers
`NOT_FOUND: <message>`; a `TypeError('fake-secret-abcd')` answers text
starting `INTERNAL_ERROR:` without the secret; a throwing callback
installed by `update({ callback })` runs `onError` once; an unknown name
answers the SDK's `Tool <name> not found` result with no `onError` and no
record; a tool's own `isError` result closes with `→ isError`; an output
that fails its `outputSchema` closes with `→ ok` while the client gets the
SDK's `isError` result; and a second `McpServer` keeps the prototype's
`registerTool` and `tool`. Then the rules: three tools registered as `c`,
`a`, `b` list in that order; the four callback shapes, with and without an
input schema through both `registerTool` and `tool`, get the call's logger
from `logFor`, whose record carries the call's `traceId` and a number
`entryAt`; `logFor` of an unknown object returns the fallback; the entry
record is at `info` with no `entryAt` and shares its `traceId` with the
closing record; two calls get two trace ids; and no record holds a
`sessionId` key.

Dropping the `WeakMap` write, the `entryAt` binding, the wrap in `update`,
the `isError` check, the `<code>: ` prefix or the per-call trace id, moving
the entry line onto the call logger, binding a `sessionId` that is not
there, or assigning the replacements on the prototype each fails at least
one case.

## Usage

The module is internal to the package: `src/index.ts` exports neither
function. Inside the package, `instrumentServer` is called on a new
`McpServer` before any tool is registered on it, and a tool callback reads
its call's logger with `logFor(extra, logger)`, where `extra` is the last
argument the SDK hands the callback.
