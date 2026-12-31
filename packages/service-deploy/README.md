# @open-tomato/service-deploy

[![npm](https://img.shields.io/npm/v/@open-tomato/service-deploy?label=npm&color=cb3837)](https://www.npmjs.com/package/@open-tomato/service-deploy)
[![CI](https://github.com/open-tomato/service/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/open-tomato/service/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/open-tomato/service/blob/main/LICENSE)

Deploy tooling for apps built on the
[@open-tomato/service](https://github.com/open-tomato/service) stack. It runs
outside the app's image, decides which image a container is made from, and has
no dependencies.

```sh
bun add -d @open-tomato/service-deploy
```

> **Status: in development.** `deploy` runs the five steps `check`,
> `build-base`, `build`, `publish` and `switch`, and ends once the new version
> serves and the old one is stopped. The live run is still open: the switch has
> only been run against a fake host, so none of it has been seen on a host.
> `deploy:rollback` goes back to the version before, by the same switch.

## The app's package.json

A deploy from a clone runs in the app's own folder, so the command reads three
fields from the app's `package.json`. A deploy on the host reads its app from
the host's apps file instead, as
[Deploying on the host](#deploying-on-the-host) says.

```json
{
  "name": "@acme/orders",
  "repository": "https://git.example.com/acme/orders-app.git",
  "scripts": {
    "deploy": "service-deploy deploy",
    "deploy:rollback": "service-deploy deploy:rollback"
  }
}
```

| Field | What the command takes from it |
|---|---|
| `name` | the app's ID: the name without its scope, so `orders`. It holds at most 63 lowercase letters, digits and `-`, and opens and closes with a letter or a digit |
| `repository` | the app's repo, as a plain `https:` URL. A `git+` prefix is dropped and `.git` is added when it is missing. A user name or a password in the URL is refused |
| `scripts.deploy` | the script `bun run deploy <tag>` runs |

The `deploy:rollback` script runs `service-deploy deploy:rollback`, so that
`bun run deploy:rollback` goes back to the version before. The command takes
nothing from that script, and it takes no tag.

## Environment settings

The operator sets these in their own environment, never in a tracked file. A
setting that is missing or unusable stops `check` before any command runs.

| Variable | Set it to | Required |
|---|---|---|
| `DEPLOY_SSH_HOST` | the ssh alias of the deploy host, with its user and port in the ssh config | yes, except on the host, which does not read it |
| `DEPLOY_REGISTRY` | the registry's lowercase `host[:port]`, with no scheme and no path, such as `registry.example.com:5000`. A bare name is refused | yes |
| `DEPLOY_ROOT` | the host directory that holds one folder per app, such as `/srv/apps`. The app's folder is `<DEPLOY_ROOT>/<APP_ID>` | yes |
| `DEPLOY_PROXY_NETWORK` | the name of the proxy's Docker network on the host | yes |
| `GIT_AUTH_TOKEN` | a token that reads a private app repo. It is passed to the build as a secret, and `check` looks the tag up with it, which refuses a redirect: a moved or renamed repo needs its new URL as `repository` in `package.json`, or in the apps file on the host | no |

## Deploying on the host

A deploy on the host itself is for a locked command on the host that names the
app, the tag and who asks for the deploy. The host's locked deploy command runs:

```sh
service-deploy deploy orders v1.4.0 --apps-file=/etc/deploy/apps.json --actor=octo
```

and the deploy record in `deploy-logs/` says `octo` started it. This machine is
the deploy host, so nothing goes through ssh or sftp, and no `package.json` is
read. The apps file takes its place: it holds each app under its ID, where the
app's ID meets its repo. The smallest one is:

```json
{
  "orders": {
    "repository": "https://git.example.com/acme/orders.git"
  }
}
```

The command reads only the `repository` of the app's entry, with the same rules
as the `repository` in `package.json`, and takes the app's ID from its key.

The four values have these rules:

- `<app>` is the app's ID, the key in the apps file: at most 63 lowercase
  letters, digits and `-`, opening and closing with a letter or a digit.
- `<tag>` is the git tag: at most 128 letters, digits, `_`, `.` and `-`, and it
  does not open with `.` or `-`.
- `--apps-file=<path>` is an absolute path to the apps file. A link is followed.
  The file has to be a regular file that the user who runs the deploy can read.
- `--actor=<name>` is who asked for the deploy: at most 40 letters, digits, `_`,
  `.` and `-`, opening with a letter or a digit. It goes into the deploy record.

Both flags are needed, each given once, and `deploy` takes no other flag.

Only the owner of the apps file may write it. The file decides which repo each
app is built from, and the host builds and runs what that repo holds, so
whoever can write the file can choose the code that runs on the host. The
command refuses a file that its group or others can write, and the owner clears
that with `chmod go-w`.

`DEPLOY_REGISTRY`, `DEPLOY_ROOT` and `DEPLOY_PROXY_NETWORK` apply as in
[Environment settings](#environment-settings), and so does `GIT_AUTH_TOKEN` for
a private repo. `DEPLOY_SSH_HOST` is not read at all: the host is this machine,
so the variable is not needed, and setting it changes nothing.

`check` leaves out two findings, which are about the operator's machine and not
the host. `host-registry-login` would read the same Docker login as
`registry-login`, and `tracked-files` keeps private names out of the operator's
clone. The clone on the host holds one tag for one deploy, so there is nothing
for that scan to read.

The tag is fetched first, into a new folder under the system's temporary
folder (`TMPDIR`, or `/tmp`). The folder is named `service-deploy-` and made
with mode 700. The fetch is shallow, with `--depth 1`, asks for that one tag
only and has 3 minutes. A fetch that fails does not stop the command: `check`
reports it as the `compose-template` gap. The folder is removed when the deploy
ends, whether it is done or failed. When it cannot be removed, one line on
stderr gives its path, to remove by hand.

A crash can leave the folder behind. It then holds the shallow fetch of the tag
and no secret: `GIT_AUTH_TOKEN` reaches only the fetch, as git settings in its
environment, and is written nowhere in the folder.

Every variable of the process reaches `hooks/pre-switch`, `hooks/start` and the
Compose commands. Compose fills each `${NAME}` it reads from the app's `.env`
with the process's own variable of that name when there is one, so a variable
in the environment that starts the deploy wins over the host's `.env`. The
locked command therefore starts with a clean environment, such as
`env -i PATH=<path> HOME=<home> <the settings it needs>`, and sets nothing else.

The Docker commands on the host drop `DOCKER_HOST`, `DOCKER_CONTEXT` and
`BUILDX_BUILDER`, so no variable picks the daemon. Docker takes it from the
`config.json` of the user who runs the deploy, in `DOCKER_CONFIG` or
`~/.docker`, and from the current context in that file. With no context set,
that is the default daemon. A rootless Docker is chosen by making its context
the current one for that user, with `docker context use <name>`, and not by a
`DOCKER_HOST` in the locked command, which is removed.

`deploy:rollback` takes no apps file and no actor. It still runs from a clone of
the app, in its folder, and reaches the host over ssh with `DEPLOY_SSH_HOST`, as
[Restarting and rolling back](#restarting-and-rolling-back) says.

## The steps

A deploy runs the steps in this order and stops at the first one that fails.
Each step can also run alone, as `service-deploy <step> [<tag>]`. Every step
checks its input before its first command, so a step run alone is as strict as
`check`. None of the steps is part of an image: they run outside it.

`check` writes nothing, on this machine, in the registry or on the host. It
names every gap and warning in one report, each with its fix. It never skips.
A tag like `v1.4.0; rm -rf /` is refused here, before any command reaches
ssh, and so is any other value that does not fit its rule.

`build-base` needs no tag, since the base does not depend on the app's version.
It builds the base from this repo's release tag on the host, under the version
pinned in this package. It skips when the registry already holds that version.
It refuses an input value that cannot be used, and a build that fails. It does
not push: `publish` does.

`build` needs a tag. It builds the app's image on the host, from the app's repo
at that tag, on top of the base. It never skips, since it does not look for an
earlier build of the tag. It refuses an input value that cannot be used, and a
build that fails. The app's `Dockerfile` has to declare the build arguments
`BASE_IMAGE` and `APP_VERSION`, and build `FROM` the first. It does not push.

`publish` pushes the base and then the app's image, so the app is never in the
registry before its base is. It skips the base when the registry already holds
it, and never skips the app's image. It refuses an input value that cannot be
used, and stops at the first push that fails, naming that image.

`switch` puts the tag's version in place of the one that runs. It needs a tag,
and it reads the app's folder on the host and the template at the tag before
its first command, and stops with every gap it names. The four phases it runs
are in [Switching a version](#switching-a-version).

`deploy` names its ID as it starts, `<app>-<YYYYMMDD>-<HHMMSS>` in UTC, and
prints one record per step that ran, then the ID and the outcome.

## Switching a version

A deploy starts the new version beside the old one, and stops the old one only
when the new one is healthy and has taken its place. The images are built and
pushed by the earlier steps. `switch` then runs four phases, one after the
other, and stops at the first that fails:

1. **stage** runs the host's `hooks/pre-switch` when the folder has one. It
   writes the template for the other slot as `compose.next.yaml`, pulls its
   images and starts it. The old containers keep running.
2. **verify** polls the host up to 12 times, five seconds apart, until the
   `serve` and `mcp` containers of this deploy are both `healthy`. A container
   that Docker has restarted 3 times is removed, and the start command runs
   again for it, once for each container. When a poll finds a container whose
   app label is another app's ID, the phase fails at once.
3. **cut-over** renames `compose.yaml` to `compose.previous.yaml`, and then
   `compose.next.yaml` to `compose.yaml`, in one sftp batch. From then on the
   new version is the app's. On a first deploy there is no old file to rename.
4. **drain** waits five seconds, so that the proxy can find the new containers,
   and then stops the old slot's containers with one `docker stop`. Docker sends
   each one its stop signal and kills it once its grace period is over. The
   template may set `stop_grace_period`, and Docker's default is 10 seconds.
   The stop has a limit of 120 seconds.

Until the renames, no command of the package touches the old slot or its files.
A failure in stage or verify leaves the old version answering. When verify
fails, the new slot is cleared before anything else: the logs of its containers
are saved in `deploy-logs/`, its containers are removed, and `compose.next.yaml`
is removed. The old slot has not been touched by then.

A failed rename or cut-over removes nothing. The record names which files are
there and how to finish by hand. When the old slot had containers, it still
runs as well. A failed drain makes
the step `failed`, though the new version serves: the old slot may still run,
and it has to be stopped before the next deploy.

### The two slots

The slots are `a` and `b`, and each deploy takes the one that does not run. A
first deploy takes `a`. Each slot is a Compose project named `<app>-<slot>`, and
each container carries labels that say which app, role, slot, instance and
deploy it belongs to. To find the containers of an instance, list them by their
labels on the host:

```sh
docker ps --all --filter label=open-tomato.app=orders --filter label=open-tomato.slot=a
```

To find the containers of one deploy, filter by `open-tomato.deploy` with its
ID. A stopped container is listed too, with `--all`. Instance names look like
`orders-serve-k3f9a2`: the role, then the six characters that the deploy adds.

## What deploy/compose.yaml has to hold

The template is the app's `deploy/compose.yaml` at the tag, read with `git show`
from the operator's clone, or on the host from the temporary clone of the tag.
`check` fills it in as a test, and names what keeps it from being filled. It has
to hold:

- a top-level `name: ${APP_ID}-${APP_SLOT}`, written once, at the start of a
  line. The two slots are two projects only when the name is that line;
- each of the five blanks `${APP_TAG}`, `${APP_SLOT}`, `${INSTANCE_SUFFIX}`,
  `${DEPLOY_ID}` and `${APP_REPO}` at least once, with the braces and no
  default. `switch` fills them. Every other `${...}` stays for Compose to read
  from the host's `.env`, such as `${APP_ID}` and `${REGISTRY}`;
- the labels `open-tomato.app`, `open-tomato.role`, `open-tomato.slot`,
  `open-tomato.instance` and `open-tomato.deploy` on each service, with the
  instance as `${APP_ID}-<role>-${INSTANCE_SUFFIX}`. `check` looks for all
  five, but not at their values or at which service sets them. See the limits;
- both services built from the base image, which carries its health check:
  `service-health`, every 15 seconds after a start period of 30 seconds. Verify
  counts only `healthy`, and a container without a health check never gets it.
  `check` does not see this. For `mcp`, a `depends_on` with
  `condition: service_healthy` on `serve` makes `up -d` wait for it.

## The files on the host

Besides `.env`, `compose.override.yaml` and `data`, which the operator writes
and the package never touches, the app's folder holds these, in
`<DEPLOY_ROOT>/<APP_ID>`:

- `compose.yaml` is the version that runs. `switch` writes it, and its first
  line is a header that names the app, tag, slot and deploy, such as
  `# service-deploy app=orders tag=v1.4.0 slot=a deploy=orders-20261116-143552`.
  The running slot and the rollback's tag are read from that line. A
  `compose.yaml` without it was not written by a deploy, and is refused.
- `compose.next.yaml` is the version that is starting. It becomes `compose.yaml`
  at the cut-over, and is removed when the deploy fails. A deploy that did not
  finish leaves it behind, and `check` then stops the next deploy until it is
  removed by hand.
- `compose.previous.yaml` is the file the last cut-over replaced.
  `deploy:rollback` reads its tag.
- `deploy-logs/` holds two kinds of file. `<deploy id>.json` has the deploy, the
  app, the tag, the slot, the instances, each phase's result and the actor. The
  actor is the `--actor` of a deploy on the host, and otherwise the login name
  of the operator's machine, or `unknown` when it has none. The file is written
  once the stage phase has begun, so also when a `hooks/pre-switch` fails.
  `<deploy id>-<instance>.log` is the log of each container that a failed verify
  left, and it is saved before the container is removed. The log of a container
  that verify removed and started again is not saved. **A container log can hold
  a secret.** Read it on the host, and keep it out of anything shared. The
  package never cleans up `deploy-logs/`, so remove the files by hand when they
  are no longer needed.
- `hooks/pre-switch` is a program the host runs first, before the new version
  is written. Its output is streamed and it has no time limit. It is the place
  for a database dump, which must be taken before the new version can migrate
  the data. When it fails, the deploy stops with nothing of the new version
  written.
- `hooks/start` starts the new slot in place of `docker compose up -d`, with
  `compose.next.yaml` as its argument. It has 3 minutes. Verify runs it again
  when it recreates a container. Let it wait until `serve` is healthy, as
  `up -d` does, or verify starts its polls too early.

## Restarting and rolling back

To start the deployed version by hand, run `docker compose up -d` in the app's
folder. It reads `compose.yaml`, `compose.override.yaml` and the host's `.env`.
The project name is in `compose.yaml`, so it lands on the deployed version and
leaves the other slot's project alone. It needs `COMPOSE_PROJECT_NAME` to be
unset in the host's `.env`; see the limits.

`service-deploy deploy:rollback` goes back to the version before the one that
serves. It takes no argument, and prints `going back to <tag>` before anything
starts. It reads the tag from the header of `compose.previous.yaml`, and runs
`switch` alone at that tag, so the four phases are the same. It builds nothing,
pushes nothing and asks neither git's remote nor the build tools. The template
is still read from the clone, so the old tag has to be in that clone, fetched
with `git fetch --tags`, and its image has to be in the registry. The version it
replaces is written to `compose.previous.yaml`, so a second rollback goes
forward again, not one version further back.

A rollback that cannot start prints one failed `switch` and nothing is started.
That happens when `compose.previous.yaml` is missing, does not open with the
header, names another app, or the host cannot be reached. A leftover
`compose.next.yaml` stops it, as it stops a deploy. A rollback changes no data.
A release that dropped or renamed a column cannot be rolled back by tag.

## Limits

- **A request in the drain window can fail.** From the stop signal until the
  proxy drops the old container, a new request can still be sent to it, and the
  client gets the proxy's error. The five seconds do not close this window. What
  covers it is a retry in the proxy, on the app's router in the operator's
  `compose.override.yaml`. The package does not write that file. The length of
  the window was not measured.
- **MCP sessions end with a deploy.** A session lives in one `mcp` container.
  Every session on the old slot ends when it stops, and a client that keeps the
  old session ID gets `404` from the new container. It has to open a new
  session.
- **Both slots run against one schema.** Until the cut-over, the old version
  keeps answering on the same database that the new one has started against. A
  release has to work with the schema as the version before it left it.
- **A start slower than the polls fails.** A service has about 45 seconds from
  the first poll to be `healthy`. The 12 polls take 60 seconds, and Docker's
  health timings, worked out from its source and not measured, leave about 45
  seconds for a service to be ready. After `up -d`, which waits for
  `serve`, `mcp` has those 45 seconds alone. After a `hooks/start` that does not
  wait, `serve` has them too. An app with a longer start has to lengthen its
  health check's `start_period`, within the 3 minutes of the start.
- **`COMPOSE_PROJECT_NAME` never goes in the host's `.env`.** The package clears
  it for its own Compose commands. A plain `docker compose` reads the `.env`
  and would give both slots one project, so the new version would replace the
  old one in place.
- **A label is checked as text.** `check` finds each label once in the
  template and does not read its value, so a label set on `serve` and not on
  `mcp` passes. The listing reads five labels: `app`, `role`, `slot`,
  `instance` and `deploy`. A container that lacks one, or holds a value that
  does not fit, is left out of a listing that filters on that label, as most
  do on `deploy`. Any other listing it is in cannot be used. So an `mcp`
  without `deploy` fails `verify` as having no container, and one without
  `instance` leaves no poll able to judge the deploy. Set each label on each
  service, as the template above says.
- **Nothing stops two deploys of one app at once.** Two deploys that read the
  folder at the same moment both find it clean. Only a `compose.next.yaml` that
  is already there stops the second. Run one deploy of an app at a time.
- **A registry is needed for the pull.** `switch` pulls the images from
  `DEPLOY_REGISTRY` with the host's stored login. When the registry cannot be
  reached, or the image is gone, stage fails and removes `compose.next.yaml`.
  A rollback needs the image of the old tag as well.

## An example check report

Here is what `check` prints for an app whose host folder is empty: the folder
exists, and holds neither `.env`, `compose.override.yaml` nor `data`. It is the
output of a run of the command over a fake runner, so no host was touched:

```text
check failed: 3 gaps to close before orders can be deployed at v1.4.0, and 1 warning
  ok       buildx: this machine has docker buildx
  ok       git: this machine has git
  ok       tag-on-remote: the tag v1.4.0 is on the app's remote
  ok       compose-template: the tag v1.4.0 holds a deploy/compose.yaml that can be filled in
  ok       repo-access: the app's repo answers without a login
  ok       registry-access: the registry answers this machine, and does not hold the base image yet
  ok       registry-login: this machine holds a stored login for the registry
  ok       host-registry-login: the host holds a stored login for the registry; whether the registry accepts it was not checked
  ok       tracked-files: no tracked file names the registry, the host or a private address
  ok       docker: Docker on the host answers
  ok       compose: the host has Docker Compose
  ok       proxy-network: the network proxy-net exists
  ok       app-folder: the app's folder /srv/apps/orders exists
  gap      env-file: the app's folder has no .env
           fix: create the file /srv/apps/orders/.env on the host, with the app's settings
  gap      compose-override: the app's folder has no compose.override.yaml
           fix: create the file /srv/apps/orders/compose.override.yaml on the host, with what is particular to this host
  ok       unfinished-deploy: no unfinished deploy is left
  gap      data-folder: the app's folder has no data
           fix: create the folder /srv/apps/orders/data on the host, then run "sudo chown -R 1000:1000 /srv/apps/orders/data" on the host
  warning  build-cache: the host's Docker sets no build cache size, so the cache can fill the disk
           fix: set "builder": { "gc": { "enabled": true, "defaultKeepStorage": "20GB" } } in /etc/docker/daemon.json on the host, with a size that fits its disk, and restart Docker
```

Each finding is `ok`, `gap` or `warning`. A gap ends the step as `failed`; a
warning does not. `done` means that no gap was found, not that the deploy will
work: a stored login can have expired, and the files are only checked to exist.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | the command is done, or `--help` printed the usage |
| `1` | a step failed, or a rollback could not start. Its record is printed, and its outcome is named on stderr. A failed drain is one of these, though the new version serves |
| `2` | no step could start: no command or an unknown one, a missing or extra tag, an argument to `deploy:rollback`, or no readable `package.json` in the folder, one that is not valid JSON or not an object included. On the host it is also a flag or value of the line that does not fit its rule, and an apps file that cannot be used or has no entry for the app |

## Without a registry

`check`, `publish` and `switch` need the registry, and `deploy` stops at `check`
when the registry cannot be asked, since that is a gap. Without one, run the two
steps that build, alone. The host builds both images and keeps them in its own
Docker store, under the same names the registry would give them:

```sh
service-deploy build-base
service-deploy build v1.4.0
```

The environment settings are still needed, since each step checks its input,
and `DEPLOY_REGISTRY` names the two images. Nothing is pushed, so `publish`
has no part in this fallback. `switch` pulls its images from the registry, so
it has no part in it either.

## What the operator's machine needs

- Node.js 22 or later, or Bun, to run the command.
- git, and read access to the app's remote, where the tag has been pushed.
- In remote mode, a clone of the app's repo that holds the tag, to run the
  command in. `check` reads `deploy/compose.yaml` at the tag from it, and so do
  `switch` and `deploy:rollback`, so the old tag of a rollback has to be fetched
  there too. A deploy on the host fetches its own temporary clone.
- Docker with buildx. In remote mode the command reaches the host's Docker over
  ssh by setting `DOCKER_HOST=ssh://<alias>` in the child's environment, and
  drops `DOCKER_CONTEXT` and `BUILDX_BUILDER` from it.
- In remote mode, ssh, with the alias in its config. Logins must not need a
  password, since the command asks for none.
- A stored Docker login for the registry. `publish` pushes with this machine's
  login, and `check` reads it from Docker's config.
- For a private app repo, `GIT_AUTH_TOKEN` in the environment. The tag lookup
  and the build both log in with it, so git needs no login stored on this
  machine, but has to be 2.31 or later. When the variable is set, the lookup
  uses no stored login, so a token the remote refuses is a gap. The lookup also
  refuses a redirect, so a moved or renamed repo needs its new URL as
  `repository` in `package.json`, or in the apps file on the host. BuildKit takes
  no setting against redirects, so the build can follow one.

## What the host needs

- Docker, with Docker Compose, which `check` runs as `docker compose version`.
- A stored Docker login for the registry, which `check` looks for. `switch`
  pulls with it.
- An account with uid 1000, where the app's data is written.
- The proxy's Docker network, named by `DEPLOY_PROXY_NETWORK`.
- The app's folder, `<DEPLOY_ROOT>/<APP_ID>`, with a `.env` and a
  `compose.override.yaml`, and a `data` folder that uid 1000 can write. A
  `compose.next.yaml` left by a deploy that did not finish is a gap, and so are
  a `compose.yaml` that no deploy wrote and containers of the app that it does
  not account for. The files that a deploy writes are in
  [The files on the host](#the-files-on-the-host).
- Access to the app's git remote and to the registry, since Docker fetches the
  repo and pulls the base itself.
- A build cache size limit in `/etc/docker/daemon.json`, which is a warning
  only.

The command never writes the host's `.env` nor its `compose.override.yaml`. The
operator creates both, and `check` names each one that is missing. The command
writes `compose.yaml`, `compose.next.yaml` and `compose.previous.yaml` in the
app's folder, and the logs in `deploy-logs/`, through `switch` only.

## Requirements

Node.js 22 or later, or Bun. ESM only.

## Links

- [The stack's README](https://github.com/open-tomato/service#readme)
- [Issues](https://github.com/open-tomato/service/issues)

Licensed under Apache-2.0.
