# steps/switch

The fifth step and the last of a deploy. It puts the new version in place of the running
one, and stops the old one only when the new one is healthy. `service-deploy switch <tag>`
runs it alone, for a tag whose image is in the registry.

`switchVersion(run, source, context)` takes the runner, what `validateInput` reads, and a
`StepContext`. The input is checked as strictly as in `check`, before any command, so the
step can be run alone.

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

No finding quotes what a program printed, nor an error. `hooks/pre-switch` and the pull are
streamed to the terminal.

## Weaker than it looks

- **Nothing keeps two deploys of one app apart.** Two that read the folder at the same
  moment both find it clean. Only a `compose.next.yaml` that is already there stops the
  second.
- **A process that is killed writes no log** and clears nothing. The next `check` finds the
  `compose.next.yaml` it left.
- The template is the one of this clone. A tag that was moved on the remote and not fetched
  again gives the older file.

## Tests

`src/steps/switch.test.ts` runs the real phases over the fake host. The helper that calls
the step also checks what holds however it ends: one healthy slot runs at every command, no
command names an old container before the renames, `.env` and `compose.override.yaml` keep
their text, and neither the record nor the log quotes an output. The cases on a refusal look
at the commands that were sent, and those on a failed phase at the ones that were not.
