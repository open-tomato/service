# steps/publish

The fourth step of a deploy. It pushes the base image and then the app's image
to the registry, from the host that built them.

`publish(run, source)` takes the runner and what `validateInput` reads: the tag,
the app's parsed `package.json` and the operator's environment. The input is
checked as strictly as in `check`, before any command, so the step can be run
alone.

The host's Docker is reached over ssh. When `source` has `onHost`, this machine is the
host: a push has the same arguments and goes to this machine's own Docker, whatever
`DOCKER_HOST`, `DOCKER_CONTEXT` and `BUILDX_BUILDER` say.

## The record

| Status | When | `images` |
|---|---|---|
| `done` | everything that had to be pushed was pushed | the images pushed |
| `failed` | an input value cannot be used, or a push failed | the images pushed before the failure |

It is never `skipped`: the app's image is always pushed. The step stops at the
first push that fails, and the summary names that image by its full name.

| Finding | What it says |
|---|---|
| `base-in-registry` | whether the registry holds the base; a warning when it could not be asked |
| `base-push`, `app-push` | that the image was pushed, or a gap with the reason |
| `publish` | a gap: the runner threw, which one that keeps its contract does not do |

## The base

The registry is asked for the base first, as in `build-base`. A base it holds is
not pushed: `build-base` did not build it then, so the host may have no copy and
the push would fail.

After any other answer it is pushed. When the registry could not be asked, the
host may still have no copy. The push then fails and says so in its output; run
`build-base` again, or publish again once the registry answers.

The base goes first, so an app is never in the registry before its base is.

## Whose login

The host's Docker sends the layers, but with the login of this machine: Docker's
client reads it here and passes it along. A refused push therefore asks for
`docker login` on this machine. `GIT_AUTH_TOKEN` is removed from the environment
of every command.

## Why a push failed

Docker ended with 1 for every failure tried, so the reason is read from stderr. The
first row that fits is used.

| What Docker says | What the fix names |
|---|---|
| nothing, since it did not start or did not reach the host | Docker on this machine and ssh |
| `413`, or `Request Entity`, `Payload` or `Content Too Large` | the proxy's upload size limit |
| a reset, a broken pipe or an `EOF` in a `Put` or `Patch` of a layer | the same, then the proxy's time limits |
| `denied`, `unauthorized`, `401`, `403` or no credentials | the login |
| `unexpected EOF` on a line of its own | ssh first, then the proxy's size limit |
| anything else | the output, the image on the host, and the way to the registry |

A proxy that refuses a large body can answer `413` or just close the connection,
so a cut upload names the limit as the likely cause and not as a fact. The same
cut in any other request says nothing about size.

On the host itself no fix names ssh. After a lost connection it names Docker and whether it
was restarted during the push, then the proxy's size limit. Every "publish again" is "start
the deploy again" there, since the step has no command of its own.

An `unexpected EOF` alone is what the client prints when it loses the host's
Docker in the middle of a push, so it is kept apart from a cut upload.

A `413` only counts as a number of its own. Digests, ports and tags can hold the
same digits.

The output goes to the terminal while a push runs and is not quoted in the
record, since the URL of an upload can hold a token of the registry.

## Tests

`src/steps/publish.test.ts` runs in both modes. It compares each push command
whole, removed variables included, and changes one answer per case. The failure
texts copy what Docker 29.1.3 printed for a scratch registry that refused, reset
or closed an upload. Those marked as unseen are written after known texts, and
no push gave them. No test runs a real push.
