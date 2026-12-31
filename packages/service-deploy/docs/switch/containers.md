# switch/containers

The Docker side of the switch: it lists an app's containers, reads how they are
doing, reads a log, and removes and stops containers. It decides nothing. Which
containers to touch is for the phases that call it.

## The calls

| Function | Command | Limit |
|---|---|---|
| `listContainers` | `docker ps --all --no-trunc` with a label filter | 30 s |
| `inspectContainers` | one `docker inspect` for all IDs | 30 s |
| `readContainerLog` | `docker logs --timestamps` | 30 s |
| `removeContainers` | `docker rm --force` | 30 s |
| `stopContainers` | one `docker stop` for all IDs | 120 s |

Each goes through `hostDockerCommand`, to the Docker of an alias or, without one, to
that of the machine it runs on. No shell on the host reads an argument in either mode. An empty list of IDs runs no command and succeeds.

`listContainers` takes an app or a deploy, and filters by `open-tomato.app` or
`open-tomato.deploy`. It uses the value as given, so the caller checks it. Every
other function takes IDs, which come from a list.

## The answer

An answer is a value, or a reason with a kind:

- `unreachable`: the host said nothing. The connection failed, the time ran out,
  or `docker` could not be started on this machine. Only with an alias is there a
  connection that can fail; without one the same exit code or text is `failed`.
- `failed`: Docker on the host was reached and ended with an error.
- `unusable`: Docker answered, and the answer does not read as one.

So an app without containers is an empty list, and never looks like a host that is
down. No reason quotes what Docker printed.

## What the host answers is checked

One value that does not fit makes the whole answer `unusable`. Leaving out the one
container could hide a slot that runs.

- An ID is 64 hexadecimal digits.
- A state and a health are ones that Docker has.
- An app has the form of an `APP_ID`. It is the one the container's label names. In
  a list by deploy it can be another app than the deploy's, since Compose fills that
  label from the host's `.env`; `src/switch/verify.ts` compares the two.
- A role and an instance name are lowercase letters, digits and `-`. The instance
  name ends up in the name of a log file, so it can be no path.
- A slot is `a` or `b`, and a deploy ID ends in a date and a time.
- `docker inspect` answers for each ID that was asked for, once.

A container that has the app's label and lacks one of the others, such as one
started by hand, makes the list `unusable` too.

## When a container is gone

The commands differ. This was tried with the Docker 29.1.3 client against a stub of
Docker's API:

| Command | With one missing ID among others |
|---|---|
| `docker inspect` | fails, so the conditions of the others are not given either |
| `docker rm --force` | succeeds |
| `docker stop` | fails, after it stopped the others |

After a failed `stop`, list the containers again to see what still runs.

The format of `docker inspect` names `.ID` and not `.Id`. With `.Id` the client
reads the raw JSON, where a container without a health check has no `Health`, and
the command fails for all of them. With `.ID` such a container has the health
`none`.

## Stopping

`docker stop` carries no time, so each container keeps the `stop_grace_period` of
its Compose file. The limit of 120 seconds is there for a host that stops
answering, and is well above the 30 seconds that the test fixture sets.

## The log

Docker gives a container's stdout and stderr apart. `readContainerLog` merges them
by the time that opens each line, which has nine decimals.

- Neither output is sorted. When the host's clock went back, each keeps its own
  order.
- At the same time, stdout comes first.
- A line without a time stays behind the line before it.

A result of the runner keeps the last 1 MiB of each output, so a longer log loses
its beginning.

**A log can hold a secret.** The text is for `deploy-logs/` on the host. It goes
into no finding and is not printed.

## Tests

`src/switch/containers.test.ts` uses the fake runner, in both modes. Each of the five
calls gets the same answers: a failed connection, a timeout, a missing `docker` and a
refusal whose text must not come back. The list is read with one bad value at a time
beside a good container.

The fake runner cannot tell whether Docker takes a format. A change to one has to
be tried with the real client.
