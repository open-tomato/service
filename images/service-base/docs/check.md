# check

The entry of `service-health`, the command Docker runs as the image's health
check. It asks the monitor on `MONITOR_PORT` for `/health`, once, and never
asks the service: the monitor's answer already holds what the service said.

| What came back | stderr gets | Code |
|---|---|---|
| `200` | nothing | 0 |
| any other status, a redirect included | the status and the port | 1 |
| no answer, or none within 4 seconds | the reason and the port | 1 |
| `MONITOR_PORT` is no port | one line naming the variable | 1 |

Docker keeps what a health check prints, so the line shows in
`docker inspect`.

The limit of 4 seconds is for the status and leaves out the start of Bun. It is
below the 5 seconds the image gives the command, so that a monitor that hangs
is reported by this line and not by Docker ending the command.

The request is the one the monitor sends to its service, which goes through no
proxy of the environment. The command exits as soon as the status is read,
whether or not the rest of the answer comes.

The shell file `service-health` changes to the monitor's folder before it
starts Bun. An app's `.env` could otherwise name another port to ask, and its
`bunfig.toml` could run code in the check.

## Tests

`tests/commands.test.ts` starts this file under `bun` against real servers on
free ports: a `200`, other statuses, a refused connection, no answer, an answer
that never ends, a proxy in the environment and a port that is none. It runs
the shell file from an app's folder whose `.env` names a server that would
pass, and expects that server to get no request. A control starts `check.ts`
in that folder and sees the server asked.
