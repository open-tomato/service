# main

The entry of the monitor. `service-monitor <serve|mcp>` is what the image runs,
and it starts this file as `bun ./main.ts <app folder> <role>`.

It gives `supervise` the folder, the role, its own environment and its own two
streams, and exits with the code that comes back.

| What happened | stderr gets | Code |
|---|---|---|
| no role, or one that is neither `serve` nor `mcp` | the usage, as one line | 1 |
| `MONITOR_PORT` is no port, or cannot be listened on | one line naming the variable | 1 |
| anything else | what the supervisor and its children wrote | the supervisor's |

## Why a shell file starts it

Bun loads `bunfig.toml` and `.env` from the folder it starts in. In a container
that is the app's folder, so a `preload` of the app would run inside the
monitor, and its `.env` could set what the monitor reads. The shell file
`service-monitor` therefore changes to `/opt/service-monitor` before it starts
Bun, and hands over the folder it came from as the first argument.

The service still runs in the app's folder, where Bun loads both files for it
as usual. The monitor gives its children that folder as `PWD` too, since the
one it inherits names its own.

The shell file ends in `exec`, so the monitor takes the place of the shell and
a stop sent to the container's process reaches it.

What the container's environment sets reaches the monitor by design. That is
how its settings come in.

## Tests

`tests/commands.test.ts` starts this file and the shell file as real processes.
The shell file runs as it is, except that the monitor's folder in it is
replaced by the one of the checkout. Its app holds a `bunfig.toml` with a
`preload` and a `.env`, and a control starts `main.ts` in that same folder and
sees both of them reach it.

The suite also covers the usage and a taken port, each as the only output, the
folder and the `PWD` of the children, and a crash record many times the size of
a pipe, read by a slow reader.
