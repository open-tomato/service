# steps/check

The first step of a deploy. It says whether an app can be deployed at a tag, and
names everything in the way at once, so the operator repairs it in one go. It
writes nothing on the host, the registry or this machine.

`check(run, source)` takes the runner and what `validateInput` reads: the tag,
the app's parsed `package.json` and the operator's whole environment. The
environment is also read for `GIT_AUTH_TOKEN`, which the tag's lookup logs in
with, for `GIT_CONFIG_COUNT`, and for where Docker's config is.

When `source` has `onHost`, this machine is the host and there is one set of checks:
nothing goes over ssh, and `host-registry-login` and `tracked-files` are left out. The
other findings keep their names and their order.

## The record

| Status | When | Summary |
|---|---|---|
| `failed` | an input value cannot be used | `2 input values cannot be used, so nothing was checked` |
| `failed` | a check found a gap | `3 gaps to close before orders can be deployed at v1.4.0, and 1 warning` |
| `done` | no gap, with or without warnings | `no gap found for orders at v1.4.0, but 1 warning` |

A gap and a warning each carry a fix. `images` is always empty and the step is
never `skipped`.

## Input comes first

A value that cannot be used stops the step before any command runs, this
machine's own included. A tag like `v1.4.0; rm -rf /` therefore never gets near
ssh. The findings are then the input's problems only, under the names `tag`,
`app-id`, `repo-url`, `ssh-host`, `registry`, `deploy-root` and `proxy-network`.
None repeats the value. On the host there is no `ssh-host`, since the alias is not read.

`proxy-network` is also the name of a check. The two never share a record: with
bad input it is about the setting, otherwise about the network on the host.

## What each finding means

After that every check runs, whatever the others found. The findings come in
this order.

| Finding | When it is not `ok` |
|---|---|
| `buildx` | this machine's Docker cannot run the build |
| `git` | this machine has no working git |
| `tag-on-remote` | the tag was not pushed, or the app's remote did not answer or refused `GIT_AUTH_TOKEN`, or, with the token set, redirected the lookup |
| `compose-template` | the tag is not in this clone, holds no `deploy/compose.yaml`, or holds one that cannot be filled in; on the host also when the tag could not be fetched |
| `repo-access` | the build would need a login for the app's repo, and `GIT_AUTH_TOKEN` is not set |
| `registry-access` | the registry refused this machine or gave no usable answer |
| `registry-login` | this machine has no stored login for the registry |
| `host-registry-login` | over ssh only: the host has no stored login for the registry |
| `tracked-files` | over ssh only, a warning: a tracked file names the registry, the host or a private address |
| `docker` | Docker on the host does not answer |
| `compose` | the host has no Docker Compose |
| `proxy-network` | the network in `DEPLOY_PROXY_NETWORK` is not on the host |
| `app-folder` | `<DEPLOY_ROOT>/<APP_ID>` is missing, unreadable or not a folder |
| `env-file` | the app's folder has no `.env` |
| `compose-override` | the app's folder has no `compose.override.yaml` |
| `hooks` | only as a gap: `hooks` in the app's folder cannot be listed |
| `unfinished-deploy` | `compose.next.yaml` is still there, so an earlier deploy did not finish; it names the second slot when that has containers |
| `compose-file` | only as a gap: `compose.yaml` cannot be read, or no deploy of this app wrote it |
| `containers` | only as a gap: the app's containers cannot be read, or some run where `compose.yaml` says that none does |
| `data-folder` | `data` is missing, or uid 1000 cannot write it; a warning when it is a link |
| `build-cache` | a warning: the host's Docker sets no size for its build cache |

When the host cannot be reached, each check that needs it is a gap that says so,
`build-cache` included. Of the folder's findings `app-folder` and `containers` are
then left.

`local-checks` and `host-checks` appear only when a group of checks throws, which
a runner that keeps its contract does not cause. The group's findings are lost,
the other group's are kept, and the error is not quoted, since its message can
hold an argument. The fix is to run the check again, or on the host to start the deploy
again: a deploy there opens with the check, which has no command of its own.

## Weaker than they look

`done` means that no gap was found, not that the deploy will work.

- **A stored login is not an accepted one.** `registry-login` and
  `host-registry-login` see that a login is there. It can have expired, or
  belong to an account that may not push. Nothing asks the registry about the
  host's login.
- **`registry-access` shows reading, from this machine.** Some registries let
  anyone read, and an unknown base image counts as an answer. It does not show
  that the host reaches the registry, or that a large layer gets through a proxy
  in front of it.
- **`repo-access` does not try the token.** A `GIT_AUTH_TOKEN` that is set but
  wrong passes there, and is a gap of `tag-on-remote`. That one tries it from
  this machine, while the build uses it from the host's Docker.
- **A redirect is a gap when the token is set.** The tag's lookup logs in with
  `GIT_AUTH_TOKEN` and refuses every redirect, even one within the same server,
  so a redirected lookup is a gap of `tag-on-remote`. That gap's fix names
  `repository` in `package.json`, or on the host in the apps file: a repo that
  moved or was renamed needs its new URL there. Without the token the lookup follows the redirect.
- **The files only have to exist.** What `.env` and `compose.override.yaml` hold
  is not read.
- **`data-folder` reads the folder itself.** A file inside it can belong to
  another account.
- **`proxy-network` finds the network, not the proxy.** Whether the proxy has
  joined it is not checked.
- **`tracked-files` reads the files as they are now**, not earlier commits.
- **The answers age.** A tag, a login or a file can go after the check has run,
  and nothing is locked between two deploys of one app.

## What it runs

Nineteen commands at most over ssh, and sixteen on the host, each of which only reads. Three of them wait for the
listing of the app's folder and are left out when it does not hold what they read:
the account of uid 1000, the hooks and `compose.yaml`.

Over ssh, the only value from the input in a command that a shell on the host runs is the
app's folder, which `validateInput` holds to plain characters: `compose.yaml` is
read there. Otherwise ssh gets the alias as its destination and a constant. The
folder also goes to sftp on stdin, and the network's name and the app's ID to the
host's Docker. On the host no shell reads any of them.

Both groups run at once. Over ssh that opens at most seven connections to the host, one for
this machine's group and six for the host's, below the ten logins at a time from
which sshd by default starts to drop some.

The step writes nothing itself, but ssh keeps its own `known_hosts`, and by
default adds further keys that a trusted host announces.

## Tests

`src/steps/check.test.ts` runs over both modes. It drives the step with one fake runner
that answers for this machine, the remotes and the host, and knows the commands of one
mode only. Docker's config is a real file in a
scratch folder. Each shell character is tried in the tag and in the app ID, with
no command recorded.

A table lists what a check may read, one pattern for each whole command. Every
recorded command has to match exactly one, so a new command fails the test until
it is added there. Commands that write, such as a login or an upload, are held
against the same table to show that it refuses them.

Over ssh, two cases hold every connection to the host open and end one at a time, the oldest
or the newest first. Both count seven at the most.
