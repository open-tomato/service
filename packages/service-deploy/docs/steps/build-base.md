# steps/build-base

The second step of a deploy. It makes sure the base image that the app is built
on exists: in the registry, or else on the host, built there.

`buildBase(run, source)` takes the runner, the app's parsed `package.json` and
the operator's environment. It needs no tag, since the base does not depend on
the app's version, so the step can be run alone. A tag in `source` is not read.
Everything else is checked as strictly as in `check`, before any command.

The host's Docker is reached over ssh. When `source` has `onHost`, this machine is the
host: the build has the same arguments and goes to this machine's own Docker, whatever
`DOCKER_HOST`, `DOCKER_CONTEXT` and `BUILDX_BUILDER` say.

## The record

| Status | When | `images` |
|---|---|---|
| `skipped` | the registry already holds this version | the base |
| `done` | the base was built on the host | the base |
| `failed` | an input value cannot be used, or the build failed | none |

`skipped` lets a deploy go on. The summary says why the base was built: the
registry does not hold it yet, or could not be asked, and then for what reason.

| Finding | What it says |
|---|---|
| `base-in-registry` | whether the registry holds the base; a warning when it could not be asked |
| `base-build` | a gap: the build failed |

## What is built

The version is `BASE_VERSION`, pinned in this package, so an app takes a newer
base by updating it. The source is the folder `images/service-base` of this
repo at the release tag `@open-tomato/service-base@<version>`.

The tag goes in as its full ref, `refs/tags/@open-tomato/service-base@<version>`.
Given the bare tag, BuildKit builds a branch of the same name when the repo has
one.

The host's Docker fetches that from GitHub itself. No local folder is sent to it,
so the app's folder and its local changes cannot end up in the base.
The image gets its registry name at once, which `build` then names as its base.
It is not pushed here: that is for `publish`.

`--builder default` is the builder that belongs to the host's Docker, so the
image ends up in that Docker's own store.

## When the registry cannot be asked

An unreachable registry, a refused login and a timeout all mean: build it. The
base can then be built and used on the host with no registry at all. The cost
is a build that may not have been needed.

`check` treats the same answers as gaps, so in a full deploy they stop it
before this step.

## No token

This repo is public, so the build needs no login. The step never passes
`GIT_AUTH_TOKEN`, and removes it from the environment of its commands, since
the token is for the app's repo.

## When the build fails

The summary names the release tag, because a version that was never released
fails here. The output goes to the terminal while the build runs and is not
quoted in the record. A lost ssh connection and a missing Docker are named; any
other failure is only called a failed build, and the fix lists what to look at.

On the host itself there is no ssh connection to lose, so an exit status of 255 in the output is
a failed build, and no fix names ssh. After an unexpected error the fix there is to start
the deploy again, since the step has no command of its own.

## Tests

`src/steps/build-base.test.ts` runs in both modes. It compares the build command
whole, removed variables included, and changes the registry's answer per case. A
fake token is in the environment and in the failed build's output, and no
command or record may hold it. No test runs a real build.
