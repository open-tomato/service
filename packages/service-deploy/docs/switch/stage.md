# switch/stage

The first phase of the switch: it puts the new version on the host and starts it in
the other slot, beside the one that runs. It does not say whether the new version is
healthy. That is for the verify phase. It works over ssh, and on the host itself when
there is no alias.

## What it does

In this order, one command at a time:

| Step | With | Output | Limit |
|---|---|---|---|
| run the host's own hook, when there is one | `hooks/pre-switch` | streamed | none |
| fill the template for the new slot | no command | | |
| upload it as `compose.next.yaml` | sftp, or `cp` on the host itself | kept | 30 s |
| pull the images | `docker compose pull` | streamed | none |
| start the slot | `hooks/start compose.next.yaml` when there is one, otherwise `docker compose up -d` | kept | 3 min |

The pull and `up -d` read `compose.next.yaml` and `compose.override.yaml`. The new
slot is the one that does not run, and `a` on a first deploy.

`hooks/pre-switch` is the place for a database dump, which can take long. So it has no
limit, and it comes before anything is written.

The file is uploaded from a temporary folder on this machine that only the operator
can open. The folder is removed before the next command, also when the upload failed.
Only a process that is killed leaves it behind. The file in it holds no secret. It has
the mode of any new file and not 600, since sftp and `cp` give the host's copy the same
mode.

## What the caller gives

`stage(run, { input, template, deploy, folder, random })` trusts what it gets. The
input is checked, and `folder` is a reading of `src/switch/folder.ts` **without a
gap**: there, no slot means a first deploy.

## The result

- `ok` says whether the verify phase is next.
- `slot` is the new slot, and `suffix` the end of the new instance names, as in
  `orders-serve-k3f9a2`. Both are there after a failure too, for the deploy's log.
- `finding` is one finding with the name `stage`: `ok`, a `warning` to go on with, or
  a `gap`.

It never rejects. No finding quotes what a program printed.

## When something fails

| What failed | What is left on the host |
|---|---|
| `hooks/pre-switch` | nothing of the new version; what the hook did stays |
| filling the template | the same |
| the upload | `compose.next.yaml` is removed, since half of it may be there |
| the pull | `compose.next.yaml` is removed, and nothing was started |
| the start, with no container | `compose.next.yaml` is removed |
| the start, with a container | everything stays, and verify is next |

The cases are the same in both modes. An exit code of 255 is a lost connection only over
ssh. On the host itself a `hooks/pre-switch` that ends with 255 has failed like one that
ends with 1, and so has any other command. No finding there names ssh or sftp.

When the removal fails too, the gap names the file. If it is still there, `check` stops
the next deploy on it.

## A start command that fails

`up -d` and `hooks/start` can wait until `serve` is healthy, and end with an error when
it is not. That error alone is no failed deploy: the app may need a little longer. So
the phase asks Docker for the containers with this deploy's label:

- **There is one.** It goes on with a warning.
- **There is one that cannot be read**, because a label has a value no deploy gives. It
  goes on too, since removing the file would hide what runs.
- **There is none.** It fails.
- **Docker does not answer.** It fails, and the gap says that it is not known whether a
  container is there.

A stopped container that an earlier deploy left in the slot has another label, and does
not count.

The output of the start command is not shown, neither streamed nor quoted. A
`hooks/start` can print a container's log, and that can hold a secret.

`startSlot` is the start command alone. The verify phase uses it to start a container
again.

## The running version

No command names the running slot, its containers or `compose.yaml`. What
`hooks/pre-switch` and `hooks/start` do is up to the host.

## Weaker than it looks

- **The limit ends the command on this machine.** The host may still be at it. A
  container that comes up after the phase looked for one is left there, with no
  `compose.next.yaml` beside it. The gap tells the operator how to find it. When it
  runs, the next `check` stops on it as a container out of place.
- After a lost connection `hooks/pre-switch` can also run on.
- On the host itself the limit ends `docker compose` or `hooks/start`, and not what that
  has started, so the same holds there.

## Tests

`src/switch/stage.test.ts` runs over the fake host in both its modes. The helper that
calls the phase also checks what holds however it ends: the old containers run at every
command, no command names one of their IDs, no other file changed, and the temporary
folder is empty. `TMPDIR` points to a folder of the test's own for that. One case looks
into it at every command, so an empty folder at the end is not one that was never used.
On the host itself no result may name ssh, sftp or `package.json`.

A start that runs out of time does its work on the fake host and then answers with exit
code 124.
