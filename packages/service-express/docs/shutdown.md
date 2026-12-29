# shutdown

`registerShutdown` ties the process's ending to one graceful shutdown.
`createService` registers its handlers once the server listens, except under
`NODE_ENV=test`. The handle's `stop()` runs the same shutdown through
`gracefulStop`.

## What a shutdown does

A shutdown works through three steps:

1. It closes the server, so no new connection is taken, and waits for the open
   ones to end. After `drainTimeout` milliseconds (`shutdown.drainTimeout`,
   10 s by default) it writes a `warn` line and closes what is left.
2. It stops the dependencies one at a time, in reverse of the order they were
   given. One whose `stop()` throws gets a `dependency stop failed` line, and
   the next one is stopped as usual.
3. It exits the process. `gracefulStop` exits with its `exitCode` argument, `0`
   when none is given. A shutdown that a signal or an exception started reads
   its code at this point, so what happened on the way counts.

A failed `stop()` never changes the exit code, on either path below.

## The two paths and their exit codes

| Trigger | First line | Exit code |
|---|---|---|
| `SIGTERM`, `SIGINT` | `shutdown initiated`, with the `signal` | 0, or 1 when an uncaught exception lands before the exit |
| an uncaught exception | `uncaught exception — shutting down`, at `error`, with `err` | 1 |
| the handle's `stop()` | `shutdown: stopping new connections` | 0 |

A signal is a request to stop, so a shutdown that finishes without a crash is a
success. A crash runs the same shutdown, so requests in flight still get their
answers when they finish within the drain timeout, but it exits 1: a supervisor
that restarts only on failure, such as systemd with `Restart=on-failure`, reads
0 as a clean stop and leaves the service down.

`POST /_control/stop` sends the process a `SIGTERM`, so it takes the signal
path.

## The crash line carries the error

The handler logs the thrown value itself under `err`, not its text. The
logger's `err` serializer then writes its type, message, stack and `cause`
chain, which `String(err)` would have cut down to `TypeError: boom`.

On Node, a promise rejection that nothing handles arrives as an uncaught
exception, and takes the crash path. Bun does not route it there: it prints
the error and exits 1 at once, with no shutdown.

## When triggers overlap

Only the first trigger starts a shutdown. The exit code is read when that
shutdown is done, and one uncaught exception at any point of it makes the code 1:

- An exception during a signal's shutdown is logged, the shutdown runs to its
  end, and the process exits 1.
- A signal during a crash's shutdown does not turn its 1 into a 0.
- A second exception is logged, and the process still exits 1.

The process waits one turn of the event loop before it reads the code. An error
raised in the last tick of the last `stop()` reaches the handler only after the
promise queue is empty, and an exit straight from that queue would lose both its
log line and its 1.

The rule covers the shutdowns that the handlers start. The handle's `stop()` is
not one of them: an exception during it starts the handlers' own shutdown
alongside, and the process exits with the code of whichever ends first, 0 for
`stop()` and 1 for the other.

Each signal handler runs once. The same signal sent a second time finds no
handler and ends the process at once, by the system's default for that signal,
without waiting for the drain.

## Under NODE_ENV=test

`gracefulStop` never calls `process.exit` when `NODE_ENV` is `test`, whatever
the exit code, so a suite can call `stop()` and carry on.

## How it is tested

`tests/shutdown.test.ts` covers the steps in process: the reverse order, a
`stop()` that throws, and the drain timeout with and without a connection left
open.

The exit codes need a process that really exits, so those cases spawn a child
with `NODE_ENV` unset. It registers the handlers over a listening server and
one dependency, then throws a `TypeError` or sends itself a signal. Its stub
logger notes whether `err` was an `Error` when it arrived, with its name,
message and stack, since a plain `JSON.stringify` writes an error as `{}`. The
last record must be the dependency's, which shows the exit came after the
shutdown and not before it. Logging `String(err)` again, or exiting 0 on a
crash, fails the crash cases.

The overlap cases put the second trigger inside the dependency's `stop()`, so it
cannot miss the drain:

- For an exception during a `SIGTERM` or `SIGINT` shutdown, `stop()` waits
  100 ms and a timer throws 50 ms into that wait. One `error` record, one
  `shutdown initiated` record and an exit code of 1 are expected. A code fixed
  when the shutdown starts fails these.
- For an exception in the last tick, `stop()` throws from a `process.nextTick`
  callback and returns at once. Exiting without the turn of the event loop
  fails it. Here the `error` record comes after the dependency's.
- For a signal during a crash's shutdown, `stop()` sends the signal and waits. A
  second listener in the child records that the signal arrived, so the 1 is not
  read from a signal that never came.

## Usage

The module is internal to the adapter and is not exported from the package
entry. A service sets the drain through `createService`:

```ts
import { createService } from '@open-tomato/service-express';

await createService({
  serviceId: 'orders',
  shutdown: { drainTimeout: 30_000 },
  register(app) {
    app.get('/orders', (_req, res) => {
      res.json([]);
    });
  },
});
```
