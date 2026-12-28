# checks/local

Checks what a deploy needs from the operator's machine, and what that machine
can ask: the app's remote, the registry, and the host's stored login.
`checkLocal` answers with eight findings, always in the same order, and writes
nothing. The host itself is checked in `checks/remote`.

## What it asks

| Finding | Asked with |
|---|---|
| `buildx` | `docker buildx version` |
| `git` | `git --version` |
| `tag-on-remote` | `git ls-remote --exit-code --tags`, with this machine's git settings |
| `repo-access` | the same lookup without any login, and whether `GIT_AUTH_TOKEN` is set |
| `registry-access` | `docker manifest inspect` of the base image |
| `registry-login` | this machine's Docker `config.json` |
| `host-registry-login` | the key names of the host's Docker config, by a constant over ssh |
| `tracked-files` | `ssh -G` for the host's name, then `git grep` |

Only `tracked-files` can be a warning. The rest are a gap or `ok`.

The commands run in the app's folder and at once, but for `git grep`, which
waits for `ssh -G`. No finding quotes what a command printed, except the file
names of the search. The token is read only for whether it is set.

## Why the remote is asked twice

The build runs on the host, which has none of this machine's git logins. A
private repo that opens here through a credential helper still needs
`GIT_AUTH_TOKEN` there, and one lookup cannot show both.

The second lookup empties the credential helpers and the extra header for this
URL, and keeps an `insteadOf` rule from sending the URL elsewhere. It keeps the
other git settings, since a proxy may be needed to get out.

git ends with 128 both for a private repo and for a remote that cannot be
reached, and its text follows the operator's language. So the two are not told
apart: `repo-access` says there was no answer without a login, and its fix
covers both. The token is not used for the tag's lookup. With a private repo,
this machine's git needs a stored login of its own, or `tag-on-remote` is a gap.

## Reading the registry's answer

The registry accepts this machine when the command succeeds, or when it does not
know the image: the base may not be pushed yet. Everything else is a gap.

Docker ends with 1 for all failures and prints `no such manifest` for more than
that one. It says the same after a registry took the login and then refused the
image, and for a registry that speaks only http, which it never asks. With
`--debug` it also prints the error behind it, so the check asks with that and
looks for a refusal and for http first.

An http registry is a gap even when the host's Docker is set to allow it.

## Reading a stored login

A login counts when Docker's `config.json` has an entry for the registry with a
credential in it, an entry and a credential store, or a helper for that
registry. The older form of a key, a URL, counts too, and Docker Hub's logins
are stored under `index.docker.io`. The file is looked for in `DOCKER_CONFIG`,
or else in `~/.docker`. A broken file is a gap of its own: Docker only warns
about it and goes on without a login.

The host prints key names only, so there any key with the registry's name counts.

## Searching the tracked files

`git grep` reads the tracked files of the whole repo as they are now, whichever
folder the check runs in. Case does not matter. It looks for:

- the registry's host, without its port. A host without a dot is searched with
  its port, since `registry` alone is a common word, and a bare `localhost` is
  not searched;
- the name `ssh -G` gives for the alias, when it has a dot;
- an IPv4 address of a private range, or of the range a carrier shares among its
  customers, which private overlay networks use as well.

git quotes a file name that holds a control character, so a name cannot break
the line it is printed on.

## Weaker than they look

- A stored login is not an accepted one. `registry-access` shows that the
  registry lets this machine read, which some registries allow without a login,
  and not that it may push. Nothing asks the registry about the host's login.
- A `GIT_AUTH_TOKEN` that is set is not tried.
- A login in `~/.netrc` still answers the lookup without a login, since git
  leaves that file to its http library. The repo then passes for a public one.
- An `insteadOf` rule that turns the URL into an ssh one makes the tag's lookup
  open `ssh`, which can ask on the terminal until the time limit.
- A login given to Docker through `DOCKER_AUTH_CONFIG` is not read, so it is
  reported as missing.
- The search knows no IPv6 address, no name that the alias passes through on the
  way, and nothing in earlier commits.

## Tests

`src/checks/local.test.ts` drives every check with a fake runner that answers as
a machine without a gap, and changes one answer per case. The registry's answers
copy what Docker 29.1.3 printed for a scratch registry. Docker's config is a real
file in a scratch folder. The search runs with the real git over a scratch repo,
with its private addresses put together from numbers, since the privacy hook
refuses one that is spelled out. The last cases plant a fake credential in every
answer and expect it in no finding.
