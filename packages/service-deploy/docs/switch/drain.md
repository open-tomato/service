# switch/drain

The last phase of the switch: it stops the old slot. The new version is healthy by then,
and its file is `compose.yaml`. It works over ssh, and on the host itself when there is no
alias.

## What it does

1. It waits 5 seconds, one interval of the verify phase.
2. It stops the containers of the old slot with one `docker stop`, with a limit of 120
   seconds.

**Which containers** is settled before the stage phase, when nothing of the new version is
on the host. The phase gets those IDs and asks for no list of its own, so it cannot stop a
container of the new version.

When no container of an old version ran, as on a first deploy, there is neither a wait nor
a command.

The containers are stopped and not removed. They stay in the slot until a later deploy
uses it.

## What a stop does

Docker sends each container `SIGTERM`, and `SIGKILL` when its `stop_grace_period` is over.
The template may set that; the test fixture sets 30 seconds. The base image passes the
`SIGTERM` on to the service.

- **`serve`** takes no new connection and finishes the requests it has. After
  `shutdown.drainTimeout`, 10 seconds by default, it closes what is left. A longer drain
  needs a longer `stop_grace_period`, or Docker cuts it short.
- **`mcp`** ends its sessions and closes its connections at once. A tool call that is
  still running gets no answer.

## Requests in the drain window

From the `SIGTERM` until the proxy drops the container from its pool, **a new request can
still be sent to a container that no longer takes it**. The client then gets an error from
the proxy, though the new version is healthy.

The 5 seconds do not close this window. They give the proxy time to find the new
containers before the old ones go. How long the window is depends on the proxy, and it was
not measured.

What covers it today is a retry in the proxy: a retry middleware on the app's router, in
the host's `compose.override.yaml`, sends such a request to another container. This
package does not write that file, so the operator adds it.

## MCP sessions end

An MCP session lives in the memory of one `mcp` container, and nothing moves it to another.
**Every session on the old slot ends with a deploy.**

A client that goes on with its old session ID reaches the new container, which does not
know it and answers `404` with `Session not found`. In the MCP specification that is the
sign to open a new session. A client that does not do so by itself has to be connected
again.

This can begin before the drain. While both slots are in the proxy's pool, a request can
reach the container that did not open its session, unless the proxy keeps each client on
one container.

## What the caller gives

`drain(run, { input, slot, folder, wait })` trusts what it gets, and **does not check that
the cut-over passed**. The caller runs it only then. `slot` is the new slot, and `folder`
the reading of `src/switch/folder.ts` from before the stage phase. `wait` is given, so a
test does not sleep.

## The result

- `ok` says whether the old slot is stopped.
- `finding` is one finding with the name `drain`: `ok` or a `gap`.

It never rejects. No finding quotes what a program printed.

## When it fails

The gap is the same in both modes. It says that the new version serves, names the old slot
that may still run, and gives the command that lists what to stop. There is no way back to
take: the deploy did its work, and only the old containers are left.

They have to be stopped before the next deploy. Its `check` finds containers that run in a
slot `compose.yaml` does not name, and stops.

## Weaker than it looks

- **"May still run" can mean that nothing does.** `docker stop` fails when one of the
  containers is gone, though it stopped the others. After the time limit Docker on the host
  may still be at work. The phase does not look again. The command in the fix shows it.
- A container that something else started in the old slot after the reading is not stopped.
  The next `check` finds it.

## Tests

`src/switch/drain.test.ts` runs over the fake host in both its modes. Only the given `wait`
moves its clock. A journal of waits and commands shows the 5 seconds before the one stop.
The old slot also holds a container that keeps restarting, which has to be stopped, and one
that ended long ago, which has not. On the host itself no result may name ssh, sftp or
`package.json`.

The last cases run the cut-over and this phase one after the other. The stop comes 5
seconds after the renames, both slots serve until then, and a failed rename sends no stop.
