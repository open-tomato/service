# switch/discard

Clears a new slot that failed: it saves the logs, then removes the containers and the
file of the new version. The version that runs is not touched. It runs after a failed
verify phase, and is no phase of its own. It works over ssh, and on the host itself when
there is no alias.

## What it does

In this order, one command at a time:

| Step | Over ssh | On the host | Limit |
|---|---|---|---|
| list the containers of this deploy | `docker ps --all`, by the label `open-tomato.deploy` | the same | 30 s |
| read a log and save it, for one instance after the other | `docker logs`, then sftp | `docker logs`, then `mkdir -p` and `cp` | 30 s each |
| remove those containers | one `docker rm --force` with their IDs | the same | 30 s |
| remove `compose.next.yaml` | sftp | `rm` | 30 s |

**The logs come first**, since a log goes with its container. **The file comes last**,
since it marks an unfinished deploy: while a container may be left, the file stays, and
`check` stops the next deploy on it.

The IDs come from that one list. A stopped container that an earlier deploy left in the
same slot has another label, and stays.

## The logs

Each log becomes `deploy-logs/<deploy id>-<instance>.log` in the app's folder on the host,
such as `orders-20261116-143552-orders-serve-k3f9a2.log`. `deploy-logs` is made when it
is missing. On the host itself that takes a command of its own: when it fails, nothing is
copied, and the two count as one upload that failed. A container that never started gets
an empty file.

When the host's override scales a service, its containers share one instance name. Their
logs then go into one file, one whole log after the other, the oldest container first.

**A log can hold a secret.** So the temporary copy on this machine is a file of mode 600,
in a folder that only the operator can open, and is there only while it is uploaded. The
folder is removed on every path. If that fails, the finding says so. The file in
`deploy-logs` has mode 600 too, since the upload keeps it. No log line reaches a finding,
and nothing is streamed.

## What the caller gives

`discard(run, { input, deploy })` trusts what it gets. The input is checked, and `deploy`
is the ID the stage phase started the containers with.

## The result

- `ok` says whether the slot is clear.
- `finding` is one finding with the name `discard`: `ok`, a `warning` or a `gap`.

It never rejects. No finding quotes what a program printed.

## When something fails

| What failed | Result | What is left on the host |
|---|---|---|
| reading or saving a log | `warning`, and the removal goes on | nothing of the new version, and that log is lost |
| listing the containers | `gap`, and nothing is removed | the containers and `compose.next.yaml` |
| removing the containers | `gap` | `compose.next.yaml`, and the containers the gap names |
| removing `compose.next.yaml` | `gap` | the file, if the host did not do it after all |

After a failed removal the containers are listed again, so the gap names only those that
are left. When that list fails too, the gap names all of them as ones that may be left.
When it is empty, the file stays all the same: a removal that failed is for the operator
to look at.

A gap also tells of the logs that were lost.

The results are the same in both modes. On the host itself no finding names ssh or sftp:
where Docker did not answer, the fix is to run `docker ps` there as the user that deploys.

## Weaker than it looks

- **A log is the end of a log.** The runner keeps the last 1 MiB of each output.
- **The log of a container that verify removed and started again** went with it.
- **A start command that ran out of time can still be at work on the host.** A container
  it creates after the list is not removed. When it runs, the next `check` stops on it as
  a container out of place.
- An upload that breaks off can leave the beginning of a log under its name.
- A process that is killed during an upload leaves the temporary copy on this machine.
- Nothing removes old files from `deploy-logs`.

## Tests

`src/switch/discard.test.ts` runs over the fake host in both its modes, with a `serve`
that keeps exiting. The helper that calls the module also checks what holds however it
ends: the old containers run at every command, each ID in a command belongs to this
deploy, no other file changed, the temporary folder is empty, and no finding holds a line
of a log. On the host itself none may name ssh, sftp or `package.json`.

`TMPDIR` points to a folder of the test's own. One case reads the mode of the file at each
upload, so an empty folder at the end is not one that was never used.

The fake host keeps no modes. So one case runs the on-host file commands with the real
runner, over a scratch folder, and reads the modes in `deploy-logs`. It needs GNU's `cp`,
so it runs on Linux only.
