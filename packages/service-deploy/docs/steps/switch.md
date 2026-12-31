# steps/switch

The fifth step and the last of a deploy. It puts the new version in place of the running
one, and stops the old one only when the new one is healthy. `service-deploy switch <tag>`
runs it alone, for a tag whose image is in the registry.

`switchVersion(run, source, context)` takes the runner, what `validateInput` reads, and a
`StepContext`. The input is checked as strictly as in `check`, before any command, so the
step can be run alone.

The host is reached over ssh. When `source` has `onHost`, this machine is the host, and the
same phases run there with no ssh or sftp, and the template is read in the clone that
`onHost` holds. The record is the same in both modes.

## The context

| Field | What it is |
|---|---|
| `id` | the deploy's ID. It becomes a label of the containers and a file name on the host, so an ID that is not the app's ID with a date and a time is refused before any command |
| `actor` | who deploys, for the deploy's log. Any text will do |
| `wait` | waits for a number of milliseconds |
| `random` | picks the end of the instance names. `node:crypto` does without it |

They are given and not made here, so a test neither sleeps nor meets a chance name.

## What it does

1. **It reads** where the app stands on the host and the template at the tag, at once. A
   gap in either stops it, and all of them are reported. Nothing has changed by then, and
   `hooks/pre-switch` has not run. `check` looks at the same things, but time passes
   between the two.
2. **It runs the four phases**, one after the other, up to the first that fails.
3. **It writes the deploy's log** on the host, once the stage phase has begun, whether the
   step ends well or not.

| Phase | What it does | After a failure |
|---|---|---|
| `stage` | puts the file of the new version on the host and starts it in the other slot | nothing more |
| `verify` | waits until `serve` and `mcp` are healthy | the new slot is cleared: logs saved, containers and file removed |
| `cut-over` | makes the new file the app's `compose.yaml` | both slots stay, and the gap says how to finish by hand |
| `drain` | stops the old slot | the new version serves, and the old slot may still run |

Until the files are renamed, no command of the package touches the old slot. So a failure
up to there leaves the version that ran before as it was. What the host's own hooks do is
up to the host.

## The record

| Status | When | `images` |
|---|---|---|
| `done` | all four phases passed, with or without a warning | the app's image |
| `failed` | an input value or the ID cannot be used, or there was a gap before the first phase | none |
| `failed` | a phase failed | the app's image |

It is never `skipped`: the same tag again is a new deploy into the other slot.

| Finding | When it is there |
|---|---|
| `stage`, `verify`, `cut-over`, `drain` | one for each phase that ran, in this order |
| `discard` | after a failed `verify`: how the new slot was cleared. It is no phase |
| `deploy-log` | a warning, when the log could not be saved |
| `switch` | a gap: the step ended in an unexpected error |
| the names of `src/switch/folder.ts`, `compose-template`, `deploy-id` | the gaps that kept it from starting |

After a failed `verify` the summary names each instance and what is wrong with it, such as
`orders-serve-k3f9a2 did not get healthy within 12 polls`. When the phase could not say
which one failed, the summary has its reason. It also says when some of the new version may
be left on the host.

A failed `drain` makes the step `failed` although the new version serves. The old slot has
to be stopped before the next deploy, so the operator has to act.

After an unexpected error the fix is to run `service-deploy check <tag>`. On the host itself
it is to start the deploy again, since a deploy opens with the same check. No finding there
names ssh or sftp.

No finding quotes what a program printed, nor an error. `hooks/pre-switch` and the pull are
streamed to the terminal.

## Weaker than it looks

- **Nothing keeps two deploys of one app apart.** Two that read the folder at the same
  moment both find it clean. Only a `compose.next.yaml` that is already there stops the
  second.
- **A process that is killed writes no log** and clears nothing. The next `check` finds the
  `compose.next.yaml` it left.
- Over ssh the template is the one of the operator's clone. A tag that was moved on the
  remote and not fetched again gives the older file.

## The live run

Nothing on this page has been seen on a host. The live run is still open: the steps here
are what the operator does for it, and what it should show. Until its record is on the
issue, the switch is checked by the fake host of the tests only.

### What it needs

- A host that `service-deploy check <tag>` passes, for each tag the run deploys.
- An app with `deploy/compose.yaml` at two pushed tags, both fetched into the clone the
  deploy runs from. The template is read from that clone, so a tag moved on the remote
  and not fetched again gives the older file. Each tag's image is in the registry.
- Docker's buildx plugin on the machine that builds. `check` names it when it is missing.

### Poll the app once a second

Start the loop in its own terminal before the deploy, and stop it with Ctrl-C after the
drain. Give each deploy its own file, so that its answers can be counted alone:

```sh
FILE=poll-v1.5.0.txt
while :; do
  printf '%s %s\n' "$(date -u +%FT%T)" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 https://orders.example.com/health/ready)"
  sleep 1
done >> "$FILE"
```

Each line is the UTC time and the status code. `000` means that no answer came at all. The
path is one the proxy passes on to the app, and it answers `200` while the app serves.
The drain is the switch's last phase, so the loop stops when the switch has printed its
record.

### Deploy a tag that fails to start

With a loop running, switch to a pushed tag whose app does not get healthy:

```sh
service-deploy switch v1.6.0-broken
```

`verify` polls twelve times, five seconds apart, so the phase fails about a minute after
the containers start. The step then clears the new slot and prints its reason. Then check:

1. The record is `failed` at `verify`, and names the instance, such as
   `orders-serve-k3f9a2 did not get healthy within 12 polls`.
2. The saved logs are in `<DEPLOY_ROOT>/<APP_ID>/deploy-logs/`: `<deploy id>.json` holds
   the phases, and `<deploy id>-<instance>.log` holds the log of each container. A log can
   hold a secret, so read it on the host and keep it out of anything that is shared.
3. `compose.next.yaml` is gone from `<DEPLOY_ROOT>/<APP_ID>`, and
   `docker ps --all --filter label=open-tomato.deploy=<deploy id>` lists nothing.
4. The first line of `compose.yaml` still names the old slot, and the poll file should hold
   no failed answer: the old version keeps answering through the whole deploy. A failed
   answer there goes into the record.

### Roll back under the loop

Start a loop, then run the rollback. It goes back to the tag in `compose.previous.yaml`:

```sh
service-deploy deploy:rollback
```

It prints `going back to <tag>` before its phases, and `deploy <id>: <status>` at the end.
The ID on that line is the deploy's ID for the record. A second rollback goes forward
again, as `rollback` says.

### What to look at in the proxy

Look at the app's pool in the host's proxy while each deploy runs. The live run has to show
these, and has not yet:

- while the new slot's `verify` runs, the pool holds only the containers of the running
  slot;
- after the cut-over, the pool holds the containers of both slots, and a container that is
  not healthy is not in it;
- after the drain, the stopped containers are gone from the pool.

### What to record on the issue

Write the record in plain text, and keep out any host name, address or path. The app's ID,
the tags, the deploy IDs and `example.com` names are enough.

- Both tags, and the tag of each deploy and rollback, including the failing one.
- The deploy IDs. `deploy:rollback` prints its ID. For `switch` the ID is the name of the
  file in `deploy-logs/`, and the `deploy` field of its JSON.
- For each loop, the number of answers and the number of failed ones: any status but `200`,
  `000` included.
- The answers in the drain window of each deploy, with their times. The window runs from
  the rename that made the new file `compose.yaml` to the stop of the old containers.
- How long each phase took, by the operator's clock. The output has no time for a phase,
  and neither has the deploy log: the start of the command is the start of `stage`, and the
  first moment `docker ps --filter label=open-tomato.deploy=<deploy id>` shows both
  instances healthy is the end of `verify`.

## Tests

`src/steps/switch.test.ts` runs the real phases over the fake host in both its modes. The
helper that calls the step also checks what holds however it ends: one healthy slot runs at
every command, no command names an old container before the renames, `.env` and
`compose.override.yaml` keep their text, and neither the record nor the log quotes an
output. On the host itself neither may name ssh, sftp or `package.json`. The cases on a
refusal look at the commands that were sent, and those on a failed phase at the ones that
were not.
