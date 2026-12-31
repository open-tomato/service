# checks/local

Checks what a deploy needs from the machine that runs it, and what that machine
can ask: the app's remote, its clone here, the registry, and the host's stored
login. `checkLocal` answers with nine findings, always in the same order, and writes
nothing. On the host itself it leaves out the last two. The host is checked in
`checks/remote`.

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
waits for `ssh -G`. On the host only the template's two commands need a folder, and
theirs is the clone's. No finding quotes what a command printed, except the file
names of the search. The token is in the environment of the tag's lookup and
in no other command, and no argument holds it.

## On the host

With a `TagClone` as its last argument, `checkLocal` takes this machine for the host.
The first seven findings keep their names and their order, and none of the commands
for the other two is sent:

- `host-registry-login` would read the login of the same Docker as `registry-login`.
- `tracked-files` keeps private names out of the operator's clone of an app. The host
  has none: the clone it is given holds one tag for one deploy.

`compose-template` is read in the clone, and is a gap with the clone's own reason when
there is none. `docs/checks/template.md` has the rest.

The fixes fit a reader on the host. The URL of the app's repo is corrected in the apps
file, and a tag is pushed from a clone of the app's repo, wherever that is. None of them
names ssh or `package.json`.

An input without an alias that comes without a clone is an error, thrown before any
command. The template would otherwise be read in whatever folder the deploy was
started in.

## Why the remote is asked twice

The build runs in the host's Docker, which has none of this machine's git logins, also
when this machine is the host. A
private repo that opens here through a credential helper still needs
`GIT_AUTH_TOKEN` there, and one lookup cannot show both.

The first lookup, for the tag, logs in with `GIT_AUTH_TOKEN` when it is set. It
then uses no login git has stored and no header already set for this URL, so a
token the remote refuses is a `tag-on-remote` gap, as it would fail the build,
and the fix names the variable. That holds for a public repo too, when its
remote refuses a wrong token rather than ignore it. The operator's other git
settings still apply, but for one on redirects. Without a token, or with an empty
one, git logs in with what this machine has stored.

With the token, the first lookup refuses every redirect, one within the same
server included, since git would send the token on to the server it leads to. So
the old URL of a repo that moved or was renamed is a `tag-on-remote` gap, and the
fix asks for the new one as `repository` in `package.json`, or on the host in the apps
file. git's exit code is the
one of any other failure, so the detail does not say that it was a redirect. A
lookup without the token, the first one when none is set and the second one
always, leaves redirects to git's own settings, which follow them by default.

The second lookup empties the credential helpers and the extra header for this
URL, and keeps an `insteadOf` rule from sending the URL elsewhere. It keeps the
other git settings, since a proxy may be needed to get out.

git ends with 128 both for a private repo and for a remote that cannot be
reached, and its text follows the operator's language. So the two are not told
apart: `repo-access` says there was no answer without a login, and its fix
covers both. `tag-on-remote` does the same for a remote that gave no answer and
one that refused the login.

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

`src/checks/local-on-host.test.ts` has the checks on the host. Its fake runner knows no
`ssh` and no `git grep`, so one that was sent would fail the case, and every case holds
all findings against a pattern of what has no place there. The rest of this section is
about the checks over ssh.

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

The redirect cases run one lookup with the real git, and the other with the fake
runner, against a server that redirects to a second one. The second speaks git's
protocol v2, where the refs are asked for in a `POST`: that is the request git
sends the header with, and v0 has none. With the token the second server gets no
request, also when the operator's settings follow redirects. The control is the
lookups without the token, which reach it and send it no header.
