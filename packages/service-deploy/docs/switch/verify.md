# switch/verify

The second phase of the switch: it waits until the containers of the new version are
healthy, and says which one is at fault when they are not. The version that runs is
not touched. It works over ssh, and on the host itself when there is no alias.

## What it does

It polls the host up to 12 times and waits 5 seconds before each poll. A poll is one
`docker ps` for the containers with this deploy's label, and one `docker inspect` for
all of them.

| What a poll finds | What happens |
|---|---|
| `serve` and `mcp` both run and are `healthy` | the phase passes, at once |
| a container with 3 or more restarts | it is removed by its ID, the start command runs again, and 12 new polls begin |
| a container that a removal made, or one removed and still listed, with 3 restarts | the phase fails, at once |
| a container with the label of another app | the phase fails, at once |
| a container that is `starting`, `unhealthy`, missing or never started | the next poll |
| no answer from the host, or none that can be read | the next poll |

After the last poll, everything that is not healthy fails.

- **Restarts** are Docker's own count. Docker's restart policy starts a container again
  only when it has ended. One that is `unhealthy` keeps running, so this phase neither
  restarts nor removes it.
- **Once for each container.** Each container can be removed and started anew one time, so
  each container of a service that the host's override scales has its own. A container
  that a removal made gets none, and one first seen after a removal in its service counts
  as made by it. When two reach 3 restarts at the same poll, they are removed together and
  the start command runs once.
- **The start command** is `startSlot` of `src/switch/stage.ts`, so a `hooks/start` is
  used here too. When it fails, the containers are judged all the same.
- **A removal that fails** is tried again at the next poll. Nothing is started before it
  has worked.
- The first row comes first: two healthy containers pass, whatever their restart counts.
  A healthy one with 3 restarts is still removed while the other is not healthy.

Another service of the template, such as a worker, is not judged.

## What the caller gives

`verify(run, { input, deploy, suffix, hooks, wait })` trusts what it gets. `suffix` comes
from the stage phase, and makes the name of an instance that has no container. `wait` is
given, so a test does not sleep.

## The result

- `ok` says whether the cut-over is next.
- `failed` has an entry for each instance that failed: its name, why, and its last state,
  health and restart count. The last three are absent when no container was seen.
- `finding` is one finding with the name `verify`: `ok`, a `warning` when a container had
  to be started again, or a `gap`.

It never rejects. After an unexpected error `failed` is empty. No finding quotes what a
program printed.

A failed phase leaves the containers as they are, so that their logs can be saved.

When Docker on the host did not answer, the fix of remote mode is to log in with ssh. On
the host itself it is to run the `docker ps` of this deploy there, as the user that
deploys.

## How the times fit

The health check of the base image runs every 15 seconds, after a start period of 30
seconds. The numbers below follow from Docker's source, where a container is checked
every 5 seconds in the start period and `unhealthy` takes 3 failed checks after it. They
were not measured.

- A container that never becomes ready turns `unhealthy` about 75 seconds after its
  start. The 12 polls take 60 seconds, so it is often still `starting` at the last one.
  Both fail.
- After the start period, up to 15 seconds pass until Docker sees that a service is
  ready. So a service has **about 45 seconds** from the first wait to be ready.

How much time `serve` has depends on the start command:

- **`docker compose up -d` waits.** `mcp` depends on a healthy `serve`, so the command
  ends only when `serve` is healthy, and the polls begin after that. The 45 seconds are
  then for `mcp` alone.
- **A `hooks/start` that does not wait** ends at once. The polls begin while `serve` is
  still starting, and the 45 seconds are for everything: a long migration, the start of
  `serve` and, if it comes after that, the start of `mcp`. An app that needs longer fails
  here though nothing is wrong with it. **Let such a hook wait** until `serve` is
  healthy, as `up -d` does. It has 3 minutes for that.

`up -d` gives up as well, once `serve` is `unhealthy`. It then leaves `mcp` created and
never started. If `serve` gets healthy after all, the phase still fails, because nothing
starts `mcp`. An app whose migration takes more than about a minute needs a longer
`start_period` in the health check of its `serve`, within the same 3 minutes.

## Another app's label

Compose fills `open-tomato.app` from `APP_ID` in the host's `.env`. When that names
another app, the containers are healthy and no later deploy would find them by their
label. So the phase fails, and the fix names the file.

The Compose project is named after `APP_ID` too. If the host has an app with that name,
the start may have replaced its containers, and the fix says to look.

## Weaker than it looks

- **The log of a container that is removed here is gone.** Only the one that took its
  place still has a log to save.
- A container that ends slowly can stay below 3 restarts through all polls. It then fails
  as not healthy, and is not started again.
- A host that does not answer takes up to 30 seconds more for each poll.

## Tests

`src/switch/verify.test.ts` runs over the fake host in both its modes. Only the given
`wait` moves its clock. The helper that calls the phase keeps a journal of waits and
commands, so a case compares the whole order, for example 3 polls, a removal, a start
and 3 polls. It also checks what holds however the phase ends: each wait is 5 seconds,
the old containers run at every command and none is named by its ID, no file changed,
and no output is quoted. On the host itself no result may name ssh, sftp or
`package.json`.
