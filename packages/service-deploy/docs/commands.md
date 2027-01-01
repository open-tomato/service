# commands

Builds the commands a deploy runs from another machine than the host. It is the
one place that builds a call of `docker`, `ssh`, `sftp` or `git`, so what holds
for every call of a program is set once. `host-commands` picks between these and
what runs on the host itself. The functions are pure: they return a `Command` and
start nothing.

They do not check their values, but for one. The alias, the folders and the
image names come from the checked input, and a file's name on the host is one the
caller chose. The one is the local path of an upload, which the operator's own
machine sets: see the sftp batches below.

## Which take free arguments

`dockerCommand` and `gitCommand` take an argument array, because no shell reads
it. `ssh` and `sftp` read their input as a language, so for them there is no
free text:

- **ssh** runs one of `REMOTE_COMMANDS` or of `FOLDER_COMMANDS`, picked by name.
  A shell on the host reads the text, so each is a constant in the source. The
  first set takes no value. The second runs in an app's folder, and that folder
  is the only value it takes: `sshFolderCommand` puts `cd <folder> &&` before the
  constant. `DEPLOY_ROOT` and the app ID are held to letters, digits, `_`, `.`,
  `-` and `/`, so the folder is one plain word to a shell.
- **sftp** has one function per batch. In a batch, a line that opens with `!`
  runs a command on this machine, and a newline starts another command. A step
  passes a path or a name, never a line.

A new command for the host is a new constant or a new function here, with its
on-host shape in `host-commands`.

**Each constant is made from a list of words.** `REMOTE_WORDS` and `FOLDER_WORDS`
hold a program and its arguments for each command, and the text for ssh is those
words with a space between them. On the host the same words run as they are, so
the two modes cannot drift apart. A word is therefore plain: letters, digits, `_`,
`.`, `/`, `=` and `-`, which a shell reads as one word and leaves alone.
`dockerConfigKeys` is the one text without words, since its quotes and its `~` are
there for a shell. It has no on-host shape.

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

| Folder command | What it runs in the app's folder |
|---|---|
| `composeFile` | `cat compose.yaml`, the file of the running slot |
| `previousComposeFile` | `cat compose.previous.yaml`, the file of the slot before it |
| `preSwitchHook` | `./hooks/pre-switch`, the host's own step before a switch |
| `pull` | `docker compose … pull`, over `compose.next.yaml` and `compose.override.yaml` |
| `up` | `docker compose … up -d`, over the same two files |
| `startHook` | `./hooks/start compose.next.yaml`, the host's own way to start a slot |

`pull`, `up` and `startHook` run under `env COMPOSE_PROJECT_NAME=`. That variable
wins over the `name:` in a Compose file, also when it is set in the host's
`.env`, and both slots would then be one project. An empty one gives the file's
name back. A missing folder fails the `cd`, so nothing runs in the wrong place.

`sshConfigCommand` prints what the alias stands for in this machine's ssh
config. It opens no connection.

## The sftp batches

| Function | What its batch does |
|---|---|
| `sftpListCommand` | lists a folder, dot files included |
| `sftpListHooksCommand` | lists `hooks` in the app's folder, and fails when there is none |
| `sftpUploadCommand` | uploads a local file under a name in the app's folder |
| `sftpUploadLogCommand` | makes `deploy-logs` when it is missing, and uploads into it |
| `sftpRenameCommand` | `compose.yaml` to `compose.previous.yaml`, then `compose.next.yaml` to `compose.yaml`; without `keepCurrent` only the second |
| `sftpRemoveNextCommand` | removes `compose.next.yaml` |

A batch stops at the first line that fails, and sftp then exits with 1. So a
failed first rename leaves both files as they were, while a failed second one
leaves no `compose.yaml`. Only the `mkdir` of `deploy-logs` may fail, which it
does when the folder is there; its message then stands on stderr of a batch that
went well. A rename or an upload replaces a file that has the name already.

**A line has a limit.** sftp reads at most 2047 bytes as one line, the newline
included, and takes the rest for another command. A rename with two full paths
under a long `DEPLOY_ROOT` would be cut in the second path, and `compose.yaml`
moved to a wrong name. So the batches that write open with `cd <folder>` and name
files without it. The listings keep the full path, which opens each printed name.

**The local path** of an upload is in a temporary folder, whose place the
operator's machine sets, so it can hold a space or a quote. It is written in
double quotes, with `\` before a `"` and before a `\`; in quotes sftp expands no
`*`, `?` or `[`. No quoting holds a newline, so a path with a control character is
refused, and so is one that makes the line too long. Both throw, and the message
leaves the path out. Pass an absolute path.

An uploaded file is made with the local file's mode, so a file of mode 600 is one
on the host.

## Prompts

A prompt would hang a deploy that nobody watches.

- `ssh` and `sftp` get `BatchMode=yes`, so they fail instead of asking.
- `git` gets `GIT_TERMINAL_PROMPT=0`, and an empty `GIT_ASKPASS`, since git
  still runs an askpass program when only the first is set.
- Docker opens its own `ssh` for `DOCKER_HOST=ssh://<alias>`, with no batch
  mode, so that one can still ask on the terminal. A Docker command that only
  asks something should get `QUICK_TIMEOUT_MS`.

## Time limits

Every `ssh`, `sftp` and `git` command stops after `QUICK_TIMEOUT_MS`, but for a
folder command. That one and a Docker command have no limit unless given one,
since a build, a push, a pull or a hook can take long. A folder command that only
prints a file should get `QUICK_TIMEOUT_MS`.

`gitCommand` takes another limit as `timeoutMs`, for a fetch, which can take longer
than a question. It always has one.

A folder command without a limit could wait forever on a connection that died, so
these get `ServerAliveInterval=15`: ssh asks a silent host every 15 seconds
whether it is there. It gives up after 3 questions without an answer, unless the
operator's ssh config sets another `ServerAliveCountMax`. A command that prints
nothing for long is not cut off by this, since the host's ssh server answers.

## Environment

With a host, `dockerCommand` sets `DOCKER_HOST` and removes `DOCKER_CONTEXT`
and `BUILDX_BUILDER`, so the operator's own choice of context or builder does
not apply to the deploy. Without a host, this machine's Docker settings hold.

`GIT_AUTH_TOKEN` is removed from every command. Only two kinds carry it, and
never in an argument: a `docker` command given `gitAuthToken`, which carries
the token in its environment, and a `git` command given a `login`, which
carries it there as base64 in a header setting. See git's login below.

## git's folder

`gitCommand` runs in this process's own folder, or in the one given as `cwd`. That is
the command's own `cwd` and no `-C` argument, so the arguments are the same in every
folder, and the runner says when the folder cannot be used.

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
| `http.<repoUrl>.followRedirects` | `false` | refuses every redirect, so the header stays with the repo's own server |

The header's key holds the repo's URL, so git does not send it to another server
that an `insteadOf` rule names. A redirect is different: once git follows one to
another server, its later requests there carry the header. So with a token git
follows none, one within the same server included, and the command fails there.
An operator's own `followRedirects` does not bring them back: git puts a key
with the URL before one for all of http, and of two with the same URL it takes the
last, which is the login's. The header's value is the token in base64, which hides
nothing: it is as secret as the token.

A command's environment is laid over the operator's own, so a
`GIT_CONFIG_COUNT` here replaces theirs. The numbers therefore start at the
operator's count, which keeps their settings, or at 0 when it is not a whole
number. Without a token, or with an empty one, the command is the plain one.

## Tests

`src/commands.test.ts` compares each command whole, removed variables included,
git's folder and time limit, and git's login with and without settings of the
operator's own, one that follows redirects among them. What git does with these
settings is tried in `src/checks/local.test.ts`.
It compares the texts for ssh with ones written out in the test, and holds every
word to the plain characters.

It runs one constant, `dockerConfigKeys`, in `/bin/sh` over a scratch home, and
expects the key names and none of the values, some of which hold quotes and
colons made to look like a key.

It also runs the folder commands in `/bin/sh` over a scratch folder, with a fake
`docker` first on `PATH` and hooks that print the same report: the folder they run
in, their arguments and the project variable. The login's shell already sets
that variable, and `preSwitchHook`, which does not empty it, shows that it was
set. With the folder missing, none of them runs anything.

The suite starts no `sftp`. The batches were tried by hand with
`sftp -b - -D <sftp-server>`, OpenSSH 10.2, on scratch folders, one of them with a
path of 1106 bytes. The upload went from a folder with a space, a `"`, a `\` and a
`*` in its name.
