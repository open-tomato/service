# switch/cut-over

The third phase of the switch: it makes the file of the new version the app's
`compose.yaml`, so that any later start lands on the new version. It touches no
container.

It moves no traffic. The proxy sends requests to every healthy container of the app, so
the new slot already serves beside the old one when this phase begins.

## What it does

One sftp batch, with a limit of 30 seconds:

1. `compose.yaml` becomes `compose.previous.yaml`, over the one of the deploy before.
2. `compose.next.yaml` becomes `compose.yaml`.

On a first deploy there is only the second rename. What counts as one is that the folder
had no `compose.yaml`. An app that was stopped by hand still has its file, and keeps it as
`compose.previous.yaml`.

**The drain comes only after the batch ended with 0.** With any other end the old slot
keeps running, also when the files turn out to be in place.

## What the caller gives

`cutOver(run, { input, slot, folder })` trusts what it gets. `slot` is the new slot, from
the stage phase. `folder` is the reading of `src/switch/folder.ts` from before the stage
phase: its `slot` is the old one, and `running` says whether that one had containers.

## The result

- `ok` says whether the drain phase is next.
- `finding` is one finding with the name `cut-over`: `ok` or a `gap`.

It never rejects. No finding quotes what a program printed.

## When it fails

sftp stops at the first rename that fails, so the files can be in more than one state. The
phase lists the folder and reads the state from the names. The gap says which files are
there, that both slots still run, and how to finish by hand:

| The folder holds | What happened | By hand |
|---|---|---|
| `compose.yaml` and `compose.next.yaml` | nothing was renamed | both renames, then stop the old slot |
| `compose.next.yaml`, and no `compose.yaml` | the second rename failed | the second rename, then stop the old slot |
| `compose.yaml`, and no `compose.next.yaml` | both worked, and the answer was lost | stop the old slot |
| neither | something else removed the new file | go back: put `compose.previous.yaml` back, stop the new slot, deploy again |
| not known | the listing failed too | repair the connection, then the renames that the files there call for |

**The old slot is stopped last**, and only once the first line of `compose.yaml` names the
new slot. The order holds by hand as it does here: until then a restart by hand could
bring back a version that nothing else runs.

On a first deploy there is no old slot, so the gap names the new one alone. The same holds
when no container of the old slot ran before the switch.

Nothing is renamed back and nothing is tried again. Both versions answer, so there is time
to look. Until the files are in order, `check` stops the next deploy.

## Weaker than it looks

- **Two renames are not one.** Between them there is no `compose.yaml`. The containers run
  on, but a `docker compose` command by hand finds no file in that moment.
- "Still run" is what the verify phase and the reading before the stage phase saw. The
  containers are not asked again.
- The files are told apart by name. What they hold is not read, so the fix has the
  operator look at the first line.

## Tests

`src/switch/cut-over.test.ts` runs over the fake host, with both slots up. It fails each
rename in turn, loses the answer of a batch that worked, and fails the listing. The helper
that calls the phase also checks what holds however it ends: only sftp was used, the
containers are as they were, no other file changed, and no output is quoted.
