# steps/build

The third step of a deploy. It builds the app's image on the host, from the
app's repo at the tag, on top of the base image.

`build(run, source)` takes the runner and what `validateInput` reads: the tag,
the app's parsed `package.json` and the operator's environment. The input is
checked as strictly as in `check`, before any command, so the step can be run
alone.

The host's Docker is reached over ssh. When `source` has `onHost`, this machine is the
host: the build has the same arguments and goes to this machine's own Docker, whatever
`DOCKER_HOST`, `DOCKER_CONTEXT` and `BUILDX_BUILDER` say. The tag's clone is not used.

## The record

| Status | When | `images` |
|---|---|---|
| `done` | the image was built on the host | the app's image |
| `failed` | an input value cannot be used, or the build failed | none |

It is never `skipped`: the step does not look for an earlier build of the tag.
The one finding is `app-build`, or the input's problems.

## What is built

The host's Docker fetches `<repository>.git#refs/tags/<tag>` itself and builds
the `Dockerfile` at the root of the repo. No local folder is sent to it, so
a local change that was not committed and pushed under the tag is not in the
image.

The tag goes in as its full ref. Given the bare tag, BuildKit builds a branch of
the same name when the repo has one, and the image would then hold the branch's
code under the tag's name.

| Build argument | Value |
|---|---|
| `BASE_IMAGE` | `<registry>/open-tomato/service-base:<version>`, which `build-base` names |
| `APP_VERSION` | the tag |

The app's `Dockerfile` has to declare both and build `FROM` the first. The
image is named `<registry>/open-tomato/<APP_ID>:<tag>`. It is not pushed here:
that is for `publish`.

`--builder default` is the builder that belongs to the host's Docker, so it
finds a base that is only in that Docker's own store.

## A private repo

When `GIT_AUTH_TOKEN` is set, it goes in as the build secret of that name,
which BuildKit uses to log in to the repo. The argument is only
`--secret id=GIT_AUTH_TOKEN`; the value is in the environment of the `docker`
command. An empty variable counts as not set.

BuildKit takes no setting against redirects, so a build can follow one with the
token. A deploy runs `check` first and stops there when the tag's lookup refuses
a redirect, so the build is not reached in that case. `service-deploy build` on
its own runs no `check`, and builds from whatever the redirect leads to.

The app's `Dockerfile` can mount the same secret, so use a token that can only
read what the build needs.

## When the build fails

The finding's `detail` quotes the end of the output: at most 30 lines and 4000
characters of stderr, where BuildKit writes its progress, or of stdout when
stderr is empty. The `detail` then has more than one line.

The token is replaced by `***` before the cut, so no half of it is left. That
covers the token as it is, percent-encoded, and in the login header that
BuildKit gives git. Nothing else is removed:

- The quote can hold lines of the `Dockerfile` and whatever a command in it
  printed, another credential included. A `Dockerfile` should print none.
- The output also goes to the terminal while the build runs, unchanged.

A lost ssh connection and a missing Docker are named. Any other failure is only
called a failed build, and the quote says the rest.

On the host itself there is no ssh connection to lose, so an exit status of 255 in the output is
a failed build, and no fix names ssh. After an unexpected error the fix there is to start
the deploy again, since the step has no command of its own.

## Tests

`src/steps/build.test.ts` runs in both modes. It compares the build command
whole, with and without a token, removed variables included. A fake token is put
in the output in each form and across the cut, and no argument or record may
hold it. Each input value is made unusable in turn, with no command recorded. No
test runs a real build.
