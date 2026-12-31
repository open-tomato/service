# switch/folder

Reads where an app stands on the host before a switch: which slot runs, which hooks
the host has, and every reason a switch cannot start. It writes nothing, and runs
before anything of the new version is on the host. It works over ssh, and on the host
itself when there is no alias.

## What it asks

| Read | Over ssh | On the host | When |
|---|---|---|---|
| the app's folder | an sftp listing | `ls -lan` | always |
| the app's containers | `docker ps --all`, by the label `open-tomato.app` | the same | always |
| the hooks | an sftp listing of `hooks` | `ls -lan` | when the folder holds `hooks` |
| the header of `compose.yaml` | `cat compose.yaml` over ssh | `cat compose.yaml` in the folder | when the folder holds it |

The first two run at once, then the last two, each under a limit of 30 seconds. So
there are never more than two commands at once, and a host that does not answer is asked
nothing more after the first two.

## The answer

- `slot` is the one the header of `compose.yaml` names. It is `undefined` before
  the first deploy, and when `compose.yaml` cannot be used.
- `running` holds the IDs of the containers that run in that slot. They are what a
  drain stops later, so they are read before a new container exists.
- `hooks` holds `pre-switch` and `start`, each when `hooks` has an entry of that
  name.
- `gaps` holds every reason not to start, each with its fix.
- `findings` holds the gaps and, in the same order, an `ok` line for the folder, its
  two files and `unfinished-deploy`. The `check` step reports them.
- `listing` is what the folder holds. The `check` step reads the owner of `data` from it.

**Read `gaps` first.** With a gap, no slot can also mean that the slot is not known.
Only with no gap does it mean a first deploy.

A container counts as running when it is `running`, `restarting` or `paused`. One
that keeps exiting is `restarting` between two tries, and Docker would start it
again if a drain left it out.

The slot can have no running container, on a host where the app was stopped by
hand. That is no gap: a deploy is then the way to bring the app back.

## The gaps

They come in this order.

| Gap | Reason |
|---|---|
| `app-folder` | the folder is missing, cannot be listed, or the host cannot be reached |
| `env-file`, `compose-override` | `.env` or `compose.override.yaml` is missing |
| `hooks` | `hooks` is there and cannot be listed as a folder |
| `unfinished-deploy` | `compose.next.yaml` is left |
| `compose-file` | `compose.yaml` cannot be read, has no header, or its header names another app |
| `containers` | they cannot be read, or some run where the files say that none does |

The `check` step reports the same gaps in the same words. When the folder cannot be listed, nothing is said about the files in it.

No gap quotes what the host printed.

The gaps are the same in both modes, and so are most fixes. On the host itself a fix
names the command to run there, such as `docker ps`, where the other one goes through
ssh. It also says to start the deploy again in place of "check again": nothing else
checks there, and a deploy stops before it changes anything while a gap is left.

A hook that is there and cannot run, such as one without the execute permission, is
no gap here. It fails when the switch runs it.

## An unfinished deploy

What `compose.next.yaml` means depends on the files beside it.

| Beside it | What happened | The fix |
|---|---|---|
| a `compose.yaml` with a header | the deploy ended before it renamed the files | remove the second slot's containers, then the file |
| a `compose.yaml` without one | not known: nothing says which slot serves | repair `compose.yaml`, then check again |
| `compose.previous.yaml`, and no `compose.yaml` | the renaming stopped halfway | put `compose.previous.yaml` back, then check again |
| neither | a first deploy did not finish | remove its containers and the file, unless they serve |

The gap names the second slot's project, such as `orders-b`, when there are
containers of it, stopped ones included. They can be from the version before the
one that runs. Removing those stops nothing, since they no longer serve.

**After a rename that stopped halfway both slots can run**, and the old one may be
the one to keep. So that fix comes first and names no container. The next check has a
`compose.yaml` to go by.

With a `compose.next.yaml` there is no gap for containers that run out of place. The
unfinished deploy explains them, and a second fix could have the operator stop the
slot that serves.

## Containers out of place

- **They run and there is no `compose.yaml`.** Someone removed the file, or
  `DEPLOY_ROOT` points to another folder. Taken for a first deploy, the switch would
  use slot `a`, which may be the one that serves.
- **They run in the slot `compose.yaml` does not name.** An old slot was not stopped
  after its switch. The next deploy would start in that slot and replace them.

Stopped containers are no gap in either case. Each drain leaves some in the other
slot.

One container that has the app's label and does not read as a deploy's makes the
whole list unusable, which is a gap too.

## Weaker than it looks

- It reads one moment, and holds no lock. Two deploys at once can both find a clean
  folder.
- The header is trusted for the slot. That the containers of that slot come from the
  deploy the header names is not compared.
- What `.env`, `compose.override.yaml` and `compose.next.yaml` hold is not read.

## Tests

`src/switch/folder.test.ts` runs over the fake host in both its modes and seeds its
files, hooks and containers. Each case expects its gap to be the only one, and the
clean cases expect none, so a gap too many fails as one too few does. Every reading is
searched for a fake credential that stands in the files and in the errors, and its
commands for one that would change the host. On the host itself, only `ls`, `cat` and `docker` may run,
and no reading may name ssh, sftp or `package.json`.
