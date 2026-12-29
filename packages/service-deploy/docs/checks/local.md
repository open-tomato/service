# checks/local

Checks what a deploy needs from the operator's machine, and what that machine
can ask: the app's remote, its clone here, the registry, and the host's stored
login. `checkLocal` answers with nine findings, always in the same order, and writes
nothing. The host itself is checked in `checks/remote`.

## What it asks

| Finding | Asked with |
|---|---|
| `buildx` | `docker buildx version` |
| `git` | `git --version` |
| `tag-on-remote` | `git ls-remote --exit-code --tags`, logged in with `GIT_AUTH_TOKEN` when it is set, or else with this machine's git settings |
| `compose-template` | `git rev-parse --verify --quiet refs/tags/<tag>`, then what `git show refs/tags/<tag>:./deploy/compose.yaml` prints |
| `repo-access` | the same lookup without any login, and whether `GIT_AUTH_TOKEN` is set |
| `registry-access` | `docker manifest inspect` of the base image |
| `registry-login` | this machine's Docker `config.json` |
| `host-registry-login` | the key names of the host's Docker config, by a constant over ssh |
| `tracked-files` | `ssh -G` for the host's name, then `git grep` |

Only `tracked-files` can be a warning. The rest are a gap or `ok`.

The commands run in the app's folder and at once, but for `git grep`, which
waits for `ssh -G`. No finding quotes what a command printed, except the file
names of the search. The token is in the environment of the tag's lookup and
in no other command, and no argument holds it.

## Why the remote is asked twice

The build runs on the host, which has none of this machine's git logins. A
private repo that opens here through a credential helper still needs
`GIT_AUTH_TOKEN` there, and one lookup cannot show both.

The first lookup, for the tag, logs in with `GIT_AUTH_TOKEN` when it is set. It
then uses no login git has stored and no header already set for this URL, so a
token the remote refuses is a `tag-on-remote` gap, as it would fail the build,
and the fix names the variable. That holds for a public repo too, when its
remote refuses a wrong token rather than ignore it. The operator's other git
settings still apply. Without a token, or with an empty one, git logs in with
what this machine has stored.

The second lookup empties the credential helpers and the extra header for this
URL, and keeps an `insteadOf` rule from sending the URL elsewhere. It keeps the
other git settings, since a proxy may be needed to get out.

git ends with 128 both for a private repo and for a remote that cannot be
reached, and its text follows the operator's language. So the two are not told
apart: `repo-access` says there was no answer without a login, and its fix
covers both. `tag-on-remote` does the same for a remote that gave no answer and
one that refused the login.

## Reading the template

The switch fills in `deploy/compose.yaml` as it is at the tag, which can differ from
the file in the folder. So the check reads it from the tag too, and a template that
the switch would refuse stops a deploy before the builds.

`git show` ends with 128 for a tag that is not in the clone and for a file that is not
in the tag, and its text follows the operator's language. `git rev-parse` ends with 1
for a missing tag alone, so it tells the two apart. Both run at once.

| Gap | Fix |
|---|---|
| the tag is not in this clone | `git fetch --tags` |
| the tag holds no such file | add it, and deploy a tag that holds it |
| `fillTemplate` refuses it | the fix that `host-file` gives |
| git could not read the repo, or did not end by itself | run the check inside a clone |

The path starts at the folder the check runs in, so an app in a subfolder of its repo
has its template in that subfolder. The template is filled with a made-up slot, deploy
ID and suffix, and the result is thrown away.

## Reading the registry's answer

The registry accepts this machine when the command succeeds, or when it does not
know the image: the base may not be pushed yet. Everything else is a gap.

How Docker's answer is told apart is in `checks/registry`.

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

- `compose-template` reads the tag of this clone. A tag that was moved on the remote
  and not fetched again gives the older file, while the build takes the newer one.
- Docker Compose does not read the template here. One that is no valid Compose file
  passes when its name, blanks and labels are right.
- A stored login is not an accepted one. `registry-access` shows that the
  registry lets this machine read, which some registries allow without a login,
  and not that it may push. Nothing asks the registry about the host's login.
- `repo-access` only looks that `GIT_AUTH_TOKEN` is set. The tag's lookup tries
  it, but from this machine and for the list of tags only, while the build
  fetches the repo from the host.
- An `insteadOf` rule that turns the URL into one on another https server leaves
  the token out, since its header is for the app's URL. The stored logins are
  dropped all the same, so a server that asks for one gives a gap.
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
file in a scratch folder. The template's three cases also run with the real git,
over a scratch repo with tags. The search runs with the real git over a scratch repo,
with its private addresses put together from numbers, since the privacy hook
refuses one that is spelled out. The last cases plant a fake credential in every
answer, plain and in the header's form, and expect it in no finding.

One case runs both lookups with the real git against a server on `localhost`
that lists the tag only to the right login. It passes with the token and is a
gap with a wrong one, although git has a stored login there that works.
