# settings

Reads what the monitor runs on, once, at its start: the role from the command
line and the rest from the environment.

The module is pure. It reads no `process.env` and opens no port, so the caller
passes both values in. A setting the monitor cannot start on is a
`SettingsError`, whose message is one line, ready to print.

`readMonitorPort` stands apart from `readSettings` because the health command
needs that port and has no role to give.

## What is read

| Setting | Read from | Without it | A value it cannot use |
|---|---|---|---|
| `role` | the command line | an error | an error naming `serve` and `mcp` |
| `monitorPort` | `MONITOR_PORT` | 3900 | an error naming the variable |
| `servicePort` for `serve` | `PORT` | 3000 | 3000 |
| `servicePort` for `mcp` | `HEALTH_PORT` | 3001 | 3001 |
| `instance`, `deploy`, `version` | `INSTANCE_ID`, `DEPLOY_ID`, `SERVICE_VERSION` | `null` | |

A port is a whole number from 1 to 65535.

## Why the two ports differ on a bad value

`MONITOR_PORT` is the monitor's own, so nobody else would report a bad one.
The service's port belongs to the service: its adapter refuses a value that is
not a port and ends, and the monitor then records that end. A second error
here would hide the first.

Port 0 is the exception. The adapters accept it and listen on a port the
system picks, which the monitor cannot know, so it asks on the default port
and the service never turns ready.

## Agreeing with the service

The defaults are those of `service-express` and `service-mcp`, and outer
spaces are dropped from a port and from an identity value, as the core and the
adapters do. The monitor and its service then name the same port and the same
instance. The defaults are written out again here because the image holds no
`@open-tomato` package to read them from.

## Tests

`tests/settings.test.ts` covers both roles and the refused ones, the first and
last port, the values that are not a port, that each role reads its own port
variable and not the other's, and the identity set, padded, blank and unset.
