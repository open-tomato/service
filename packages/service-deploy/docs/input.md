# input

Checks everything a deploy is asked with before any command runs: the tag, the
app's `package.json` and the operator's environment. It also names the two
images and pins the base's version.

The module is pure. It reads no file, no `process.env` and no network, so the
caller passes all three in. It says a value is well formed, never that the
thing exists: whether the tag is on the remote or the network is on the host
is for the checks that run commands.

`validateInput` answers with the frozen input, or with every problem at once,
so one run names all there is to fix. A problem is a `Finding` with the status
`gap`, ready to go into a step's record.

`validateInputWithoutTag` checks the rest without the tag, by the same rules.
It is for `build-base`, which can be run alone and has no tag to ask for, and for
a rollback, which reads its tag from the host.

## On the host

A source with `onHost` says that the machine that runs the deploy is the host. It
holds the clone of the tag, as a `TagClone`: the clone's `folder`, or the `reason`
there is none. Neither is looked at here. A deploy without a clone is still checked,
so that every other problem is named in the same run.

Three things differ from a source without it, which is remote mode:

- `DEPLOY_SSH_HOST` is not read, so a value that remote mode refuses is no problem.
- `sshHost` is `undefined` in the checked input. That is how the rest of the package
  tells the two modes apart.
- `manifest` holds the app's ID as `name` and the `repository` of its entry in the
  host's apps file. A problem of either names the apps file, since there is no
  `package.json` to repair.

The rules for the values are the same. Without `onHost`, or with one that is
`undefined`, a missing `DEPLOY_SSH_HOST` stays a problem: it never turns a deploy
into one on the host.

## The names alone

`readNames` gives the app's ID and the tag alone, by the same rules, and
`undefined` for one that cannot be used. A deploy that fails on another value
is still recorded under its app and its tag.

## The repository alone

`readRepoUrl` checks one `repository` value and names the file it is told it came
from. `validateInput` uses it for both files, and so does the module that reads the
host's apps file, which refuses an entry before the environment is looked at. A URL
that it gave passes it again unchanged.

## What is accepted

The manifest is the app's `package.json`, or on the host what the apps file says of
the app.

| Value | Read from | Accepted |
|---|---|---|
| `tag` | the command line | Docker's tag grammar, at most 128 characters |
| `appId` | the manifest's `name`, without its npm scope | lowercase letters, digits and `-`, at most 63, opening and closing with a letter or a digit |
| `repoUrl` | the manifest's `repository`, a string or its `url` | an `https:` URL with a plain path |
| `sshHost` | `DEPLOY_SSH_HOST`, and not read on the host | an alias of letters, digits, `_`, `.` and `-`, at most 253, opening with a letter, a digit or `_` |
| `registry` | `DEPLOY_REGISTRY` | a lowercase `host[:port]` |
| `root` | `DEPLOY_ROOT` | plain segments between single slashes, at most 1024 characters |
| `proxyNetwork` | `DEPLOY_PROXY_NETWORK` | Docker's name grammar, at least two characters |

`TAG_PATTERN` and `APP_ID_PATTERN` are exported, so a tag or an app ID that is read
back from the host is held to the same rule.

An empty value counts as missing. Nothing is trimmed: a value with a space or
a newline at either end is refused, since the same text would reach a command.

## Why some rules are tighter than they look

- **The repo URL is matched as text, not parsed.** `new URL()` drops newlines
  and outer spaces, so it would accept a value that differs from the one
  passed on. Only `https:` passes, because git can run a program from an `ext::`
  URL. A query, a fragment and percent-encoding are refused, since the build
  adds its own `#<ref>` to the URL. A `git+` prefix is dropped and `.git` is
  added when missing. The `directory` of a `repository` is not read.
- **A bare registry name is refused.** Docker takes the first part of an image
  name for a registry only when it holds a `.` or a `:`, or is `localhost`.
  With `DEPLOY_REGISTRY=registry` the push would go to Docker Hub.
- **An alias carries no user and no port.** Both belong in the ssh config. A
  value that opens with `-` would be read by ssh as an option.
- **The root has a length limit.** `sftp` reads its batch in pieces of about
  2048 characters, and runs the rest of a longer line as a new command. The
  limit leaves room for the app's folder and a file name on the same line.
- **The root may be relative.** sftp then reads it from the login's home
  folder. `~` is refused, since sftp does not expand it.

## Credentials

A problem names the field and never repeats its value, so a password in a
`repository` URL reaches no record. `GIT_AUTH_TOKEN` is neither checked nor
returned: the steps that need it read it from the environment.

## The images

`baseImage` gives `<registry>/open-tomato/service-base:<version>` and
`appImage` gives `<registry>/open-tomato/<app>:<tag>`. `BASE_VERSION` is pinned
here, so an app takes a newer base by updating this package.

## Tests

`src/input.test.ts` puts a `;`, a `$`, a space, a backtick and a newline at the
start, inside and at the end of every field, and expects one problem, under
that field's name, that does not hold the value. The rest covers each limit at
its last accepted length and one past it, each missing setting, the refused URL
schemes and the credentials a URL can hold. `readNames` is read without
the environment, and with one bad name at a time.

The cases on the host run with a folder and with a reason. They set
`DEPLOY_SSH_HOST` to nothing, to a good and to an unusable value, and compare each
problem with the one that remote mode gives for the same value.
