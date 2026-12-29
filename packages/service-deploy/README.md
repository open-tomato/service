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
> serves and the old one is stopped. The switch has only been run against a
> fake host so far. `deploy:rollback` goes back to the version before, by the same
> switch.

## The app's package.json

An app deploys from its own folder, so the command reads three fields from the
app's `package.json`:

```json
{
  "name": "@acme/orders",
  "repository": "https://git.example.com/acme/orders-app.git",
  "scripts": {
    "deploy": "service-deploy deploy"
  }
}
```

| Field | What the command takes from it |
|---|---|
| `name` | the app's ID: the name without its scope, so `orders`. It holds at most 63 lowercase letters, digits and `-`, and opens and closes with a letter or a digit |
| `repository` | the app's repo, as a plain `https:` URL. A `git+` prefix is dropped and `.git` is added when it is missing. A user name or a password in the URL is refused |
| `scripts.deploy` | the script `bun run deploy <tag>` runs |

## Environment settings

The operator sets these in their own environment, never in a tracked file. A
setting that is missing or unusable stops `check` before any command runs.

| Variable | Set it to | Required |
|---|---|---|
| `DEPLOY_SSH_HOST` | the ssh alias of the deploy host, with its user and port in the ssh config | yes |
| `DEPLOY_REGISTRY` | the registry's lowercase `host[:port]`, with no scheme and no path, such as `registry.example.com:5000`. A bare name is refused | yes |
| `DEPLOY_ROOT` | the host directory that holds one folder per app, such as `/srv/apps`. The app's folder is `<DEPLOY_ROOT>/<APP_ID>` | yes |
| `DEPLOY_PROXY_NETWORK` | the name of the proxy's Docker network on the host | yes |
| `GIT_AUTH_TOKEN` | a token that reads a private app repo. It is passed to the build as a secret, and `check` looks the tag up with it | no |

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

`deploy` names its ID as it starts, `<app>-<YYYYMMDD>-<HHMMSS>` in UTC, and
prints one record per step that ran, then the ID and the outcome.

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
| `1` | a step failed. Its record is printed, and its outcome is named on stderr |
| `2` | no step could start: no command or an unknown one, a missing or extra tag, or no readable `package.json` in the folder |

## Without a registry

`check`, `publish` and `switch` need the registry, and `deploy` stops at `check` when the
registry cannot be asked, since that is a gap. Without one, run the two steps
that build, alone. The host builds both images and keeps them in its own Docker
store, under the same names the registry would give them:

```sh
service-deploy build-base
service-deploy build v1.4.0
```

The environment settings are still needed, since each step checks its input,
and `DEPLOY_REGISTRY` names the two images. Nothing is pushed, so `publish`
has no part in this fallback.

## What the operator's machine needs

- Node.js 22 or later, or Bun, to run the command.
- git, and read access to the app's remote, where the tag has been pushed.
- A clone of the app's repo that holds the tag, to run the command in. `check`
  reads `deploy/compose.yaml` at the tag from it.
- Docker with buildx. The command reaches the host's Docker over ssh by setting
  `DOCKER_HOST=ssh://<alias>` in the child's environment, and drops
  `DOCKER_CONTEXT` and `BUILDX_BUILDER` from it.
- ssh, with the alias in its config. Logins must not need a password, since the
  command asks for none.
- A stored Docker login for the registry. `publish` pushes with this machine's
  login, and `check` reads it from Docker's config.
- For a private app repo, `GIT_AUTH_TOKEN` in the environment. The tag lookup
  and the build both log in with it, so git needs no login stored on this
  machine, but has to be 2.31 or later. When the variable is set, the lookup
  uses no stored login, so a token the remote refuses is a gap.

## What the host needs

- Docker, with Docker Compose, which `check` runs as `docker compose version`.
- A stored Docker login for the registry, which `check` looks for.
- An account with uid 1000, where the app's data is written.
- The proxy's Docker network, named by `DEPLOY_PROXY_NETWORK`.
- The app's folder, `<DEPLOY_ROOT>/<APP_ID>`, with a `.env` and a
  `compose.override.yaml`, and a `data` folder that uid 1000 can write. A
  `compose.next.yaml` left by a deploy that did not finish is a gap, and so are
  a `compose.yaml` that no deploy wrote and containers of the app that it does
  not account for.
- Access to the app's git remote and to the registry, since Docker fetches the
  repo and pulls the base itself.
- A build cache size limit in `/etc/docker/daemon.json`, which is a warning
  only.

The command never writes the host's `.env` nor its `compose.override.yaml`. The
operator creates both, and `check` names each one that is missing. `switch`
writes the other compose files.

## Requirements

Node.js 22 or later, or Bun. ESM only.

## Links

- [The stack's README](https://github.com/open-tomato/service#readme)
- [Issues](https://github.com/open-tomato/service/issues)

Licensed under Apache-2.0.
