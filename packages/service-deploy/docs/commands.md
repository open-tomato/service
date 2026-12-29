# commands

Builds the commands a deploy runs. It is the one place that names `docker`,
`ssh`, `sftp` and `git`, so what holds for every call of a program is set once.
The functions are pure: they return a `Command` and start nothing.

They do not check their values. The alias, the paths and the image names come
from the checked input.

## Which take free arguments

`dockerCommand` and `gitCommand` take an argument array, because no shell reads
it. `ssh` and `sftp` read their input as a language, so for them there is no
free text:

- **ssh** runs one of `REMOTE_COMMANDS`, picked by name. A shell on the host
  reads the text, so each is a constant in the source and takes no value.
- **sftp** has one function per batch. In a batch, a line that opens with `!`
  runs a command on this machine, and a newline starts another command. A step
  passes a path, never a line.

A new command for the host is a new constant or a new function here.

| Remote command | What it is for |
|---|---|
| `composeVersion` | whether the host has Docker Compose |
| `appAccount` | the name of uid 1000, since an sftp listing shows owners by name |
| `daemonConfig` | the daemon's settings, for the build cache's limit |
| `dockerConfigKeys` | which registries the host's login has stored |

`dockerConfigKeys` prints the key names of `~/.docker/config.json`, one
`"<key>":` per line, so the credentials beside them never leave the host. The
names come as one flat list, without the object each belongs to. It does not
follow a `DOCKER_CONFIG` set on the host.

`daemonConfig` prints the whole file. A daemon's settings can hold a proxy's
password, so no part of it belongs in a record.

`sshConfigCommand` prints what the alias stands for in this machine's ssh
config. It opens no connection.

## Prompts

A prompt would hang a deploy that nobody watches.

- `ssh` and `sftp` get `BatchMode=yes`, so they fail instead of asking.
- `git` gets `GIT_TERMINAL_PROMPT=0`, and an empty `GIT_ASKPASS`, since git
  still runs an askpass program when only the first is set.
- Docker opens its own `ssh` for `DOCKER_HOST=ssh://<alias>`, with no batch
  mode, so that one can still ask on the terminal. A Docker command that only
  asks something should get `QUICK_TIMEOUT_MS`.

Every `ssh`, `sftp` and `git` command stops after `QUICK_TIMEOUT_MS`. A Docker
command has no limit unless given one, since a build or a push can take long.

## Environment

With a host, `dockerCommand` sets `DOCKER_HOST` and removes `DOCKER_CONTEXT`
and `BUILDX_BUILDER`, so the operator's own choice of context or builder does
not apply to the deploy. Without a host, this machine's Docker settings hold.

`GIT_AUTH_TOKEN` is removed from every command. Only two kinds carry it, and
never in an argument: a `docker` command given `gitAuthToken`, which carries
the token in its environment, and a `git` command given a `login`, which
carries it there as base64 in a header setting. See git's login below.

## git's login

`gitCommand` with a `login` logs in to one repo with the operator's
`GIT_AUTH_TOKEN`. An argument shows in the process list, so the login goes to
git as settings in the environment: `GIT_CONFIG_COUNT`, and a
`GIT_CONFIG_KEY_n` and a `GIT_CONFIG_VALUE_n` for each. git reads these from
2.31 on; an older one ignores them, and so the token.

| Setting | Value | What it does |
|---|---|---|
| `credential.helper` | empty | drops the stored logins, so a refused token is not made up for by one of them |
| `http.<repoUrl>.extraHeader` | empty | drops the headers already set for this URL, a login among them |
| `http.<repoUrl>.extraHeader` | `Authorization: Basic …` | logs in as `x-access-token` with the token, as BuildKit does |

The header's key holds the repo's URL, so git does not send it to another server
that an `insteadOf` rule names. A redirect is different: when the repo's server
sends git on to another one, git's later requests there carry the header. The
value is the token in base64, which hides nothing: it is as secret as the token.

A command's environment is laid over the operator's own, so a
`GIT_CONFIG_COUNT` here replaces theirs. The numbers therefore start at the
operator's count, which keeps their settings, or at 0 when it is not a whole
number. Without a token, or with an empty one, the command is the plain one.

## Tests

`src/commands.test.ts` compares each command whole, removed variables included,
and git's login with and without settings of the operator's own.
It runs one constant, `dockerConfigKeys`, in `/bin/sh` over a scratch home, and
expects the key names and none of the values, some of which hold quotes and
colons made to look like a key.
