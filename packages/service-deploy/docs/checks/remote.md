# checks/remote

Checks the host a deploy goes to: its Docker, its Compose, the proxy's network,
the app's folder, where the app stands in it, and the build cache. `checkRemote`
answers with findings and writes nothing.

It works in both modes: over ssh, and on the host itself when there is no alias.
`host-commands` picks the shape of each command, and the findings and their order are
the same.

## What it asks

The table names what goes over ssh. On the host the same programs run without it, and
`ls -lan` takes the place of sftp.

| Finding | Asked with |
|---|---|
| `docker` | `docker version`, through `DOCKER_HOST` |
| `compose` | `docker compose version`, a constant over ssh |
| `proxy-network` | `docker network inspect`, through `DOCKER_HOST` |
| `app-folder`, `env-file`, `compose-override`, `unfinished-deploy`, `data-folder` | one sftp listing of `<root>/<app>` |
| `unfinished-deploy`, `containers` | `docker ps --all` by the app's label, through `DOCKER_HOST` |
| `hooks` | an sftp listing of `hooks`, when the folder holds it |
| `compose-file`, and the slot the two above go by | `cat compose.yaml` in the folder over ssh, when the folder holds it |
| `data-folder`, for an owner shown by name | `getent passwd 1000`, a constant over ssh, when the folder holds `data` |
| `build-cache` | the host's `/etc/docker/daemon.json`, by a constant over ssh |

That is nine questions at most, and never more than six at once. The listing of the
folder and the containers are asked for together with the other four. What the folder
holds is read only after it was listed, and the account after that. So a host that
never answers costs one time limit. The order of the findings does not depend on
which command ends first.

No finding quotes what a command printed. An error can name the host's address,
and `daemon.json` can hold a proxy's password, so even the reason a JSON parser
gives is left out: it quotes the text.

## A host that cannot be reached

Each check is then a gap that says it could not run, `build-cache` included. The
findings of the folder shrink to `app-folder` and `containers`, since nothing is
known about the files. A folder the login may not read is `app-folder` alone when
Docker still lists the containers.

A folder that does not exist is different: its files are known to be missing, so
each one is reported with its own fix.

ssh and sftp end with 255 when the connection fails. Docker's client ends with 1
for that and for a missing network alike, so only its text tells the two apart.

On the host there is no connection to lose, so a 255 is a failure like any other. A
check still gets no answer when the time runs out or a program is missing. Its fix
then names the command to run on the host, such as `docker version`, where over ssh it
names the login. No fix names ssh there, and none says to run the check again, since
only a deploy can: it says to start the deploy again, which opens with this check.

## Where the app stands

`switch/folder` reads that, for this check and for the switch itself, so a reason
the switch would not start is found before anything is built. `unfinished-deploy` is
always there when the folder was listed. It names a `compose.next.yaml` that is left,
with the second slot's project when there are containers of it.

`hooks`, `compose-file` and `containers` appear only as a gap. A host with nothing
wrong has no line for them.

## Who can write `data`

The app runs as uid 1000. sftp shows the owner by name when the host has an account for
it, even though the listing asks for numbers, and by number when it has none. `ls` on
the host always shows the number.
A number is compared with `1000`, and a name with the account `getent` gives for
that uid. On a host without such an account, no name is uid 1000.

The mode counts too. An owner is held to the owner's letters, so a folder of uid
1000 without them needs a `chmod` and not a `chown`. A folder everyone can write
passes whoever owns it.

## Weaker than they look

- The group is not read. A folder that uid 1000 can write only through its group
  is reported as a gap.
- What is inside `data` is not read. A file there can belong to another account,
  which is why the `chown` in the fix is recursive.
- A `data` that is a link is a warning. The listing shows the link's owner and
  not that of the folder it points to.
- `.env` and `compose.override.yaml` only have to exist. A dangling link passes,
  and what they hold is not read.
- With a relative `DEPLOY_ROOT`, the paths in a fix start at the login's home
  folder, and on the host at the folder the deploy was started in.
- `build-cache` reads one file. A Docker started with another file or other
  options is not seen, and neither is a change made since Docker last started.

## The build cache's size

A size counts when it is under `builder.gc`, as `defaultKeepStorage`,
`defaultReservedSpace` or `defaultMaxUsedSpace`, or in a rule of `policy`, as
`keepStorage`, `reservedSpace` or `maxUsedSpace`. Docker takes these as text and
reads the names in any case. `"enabled": false` cancels them; without `enabled`
the size counts. A minimum of free space alone is not a size, so it still warns.

## Tests

`src/checks/remote.test.ts` drives every check with a fake runner that answers as
a host without a gap, and changes one answer per case. Every case runs in both modes,
but for those that only one mode has. The cases of an unfinished
deploy are few here, since `src/switch/folder.test.ts` has them all. The listings copy what the
OpenSSH 10.2 client prints, and those on the host what `ls` does. A last case plants a fake credential in every answer
and expects it in no finding.
