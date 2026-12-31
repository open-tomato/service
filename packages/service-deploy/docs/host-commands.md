# host-commands

Builds every command a deploy sends to the host, for both of its modes. It is the
one place that picks the shape of a host command, and it picks by `sshHost`:

- **An alias** is remote mode. The command is the one `commands` builds,
  argument for argument.
- **`undefined`** is on-host mode, where the machine that runs the deploy is the
  host. No command uses ssh or sftp, and none goes through a shell of this package.

A step passes `sshHost` on as it got it and does not ask which mode it is in. The
functions are pure: they return commands and start nothing.

`aliasOf` is for a module that only knows remote mode. It gives the alias, and throws
where there is none, so on the host such a module fails before it sends a command
there.

`typedOnHost` builds no command to run. It gives the text of one for a fix, such as
`ssh deploy-host docker ps`, and without an alias `docker ps`.

## The two shapes

`<folder>` is the app's folder.

| Function | With an alias | Without one |
|---|---|---|
| `hostDockerCommand` | `docker` with `DOCKER_HOST=ssh://<alias>` | `docker` with the same arguments |
| `hostCommand` | ssh, with one of `REMOTE_COMMANDS` | the words of that constant |
| `hostFolderCommand` | ssh, with `cd <folder> &&` and one of `FOLDER_COMMANDS` | the words of that constant, run in `<folder>` |
| `listFolderCommands` | sftp, `ls -lan <folder>` | `ls -lan <folder>/` |
| `listHooksCommands` | sftp, `ls -lan <folder>/hooks` | `ls -lan <folder>/hooks/` |
| `uploadCommands` | sftp, `put` | `cp -T` |
| `uploadLogCommands` | sftp, `-mkdir deploy-logs`, then `put` | `mkdir -p`, then `cp -T` |
| `renameCommands` | sftp, one or two `rename` lines | one or two `mv -f -T`, in the same order |
| `removeNextCommands` | sftp, `rm compose.next.yaml` | `rm <folder>/compose.next.yaml` |

`dockerConfigKeys` and `sshConfigCommand` have no on-host shape. The first reads
another login's Docker config and the second an alias, and on the host there is
neither.

## Lists of commands

What is one sftp batch is a list of commands here, since on the host it can take
two. Run a list with `askInOrder` of `checks/reply`:

```ts
await askInOrder(run, renameCommands(sshHost, folder, { keepCurrent }));
```

It stops at the first command that fails, as a batch stops at its first line that
does, and answers with that reply. With an alias a list always has one entry.
**Never run the rest of a list after a failure**: a second rename after a failed
first one would replace the file of the running slot.

One thing differs. sftp goes on when `deploy-logs` cannot be made, because it also
says no when the folder is there. `mkdir -p` ends with 0 for a folder that is
there, so a failure is a real one, and nothing is copied after it.

## On the host

- **`-T`** has `cp` and `mv` take the target for a file's name, never for a folder
  to put the file into. A folder that is called `compose.previous.yaml` refuses the
  rename. The option is GNU's.
- **An uploaded file gets the mode of the local one**, less what the umask takes, so
  a log of mode 600 stays 600. A file that is replaced keeps the mode it had.
- **The slash** after a listed folder has `ls` list what a link to a folder holds,
  as for the folder itself, and fail for a file. `ls` prints bare names and a
  `total` line, where sftp prints each entry with its whole path. `LC_ALL=C` keeps
  the output and the errors the same in every locale. `TIME_STYLE` and
  `QUOTING_STYLE` are removed, since each changes what `ls` prints even then, and
  `checks/app-folder` reads the date and the names.
- **A missing folder** runs nothing, as the `cd` does over ssh. The runner then
  answers with exit code 1.
- **A hook without a `#!` line** runs, as it does from a shell. That is Node's doing:
  Bun refuses to start one.

The folder's path can hold any character here. With an alias it is still held to
plain segments, because the host's shell reads it.

## Environment

`GIT_AUTH_TOKEN` is removed from every command but a Docker one that is given it.

On the host, the program gets the environment of the deploy itself, where over ssh
it gets that of a login. So `DOCKER_HOST`, `DOCKER_CONTEXT` and `BUILDX_BUILDER` are
removed from the Docker commands, and also from the fixed and the folder ones:
Compose and the hooks then use the same Docker as the build and the checks. Any
other variable the deploy was started with does reach the hooks and Compose.

Which daemon that is comes from the `config.json` of the user who runs the deploy,
in `DOCKER_CONFIG` or `~/.docker`: its current context, and the default daemon
when none is set. So a rootless Docker on the host is chosen by making its context
the current one for that user, with `docker context use <name>`, and not by a
variable in the locked command.

`COMPOSE_PROJECT_NAME` is emptied for Compose and `hooks/start` by the words
themselves, in both modes. `hooks/pre-switch` gets it as it is.

## Time limits

They are those of remote mode: `QUICK_TIMEOUT_MS` for a fixed command and for each
command on a file, and none for Docker or a folder command unless one is given. A
list of two commands has the limit for each of them, where a batch has it once.

## Tests

`src/host-commands.test.ts` holds remote mode against the functions of `commands`,
which have tests of their own, and on-host mode against commands written out in the
test.

It also runs the on-host commands with the real runner, over a scratch folder with
a space in its path. A fake `docker` stands first on `PATH`, and the environment
already sets a project name, a `DOCKER_HOST` and a fake token. One case shows that
all three reach a program when no command drops them. These cases need GNU's `cp`
and `mv`, so they run on Linux only.

`src/checks/reply.test.ts` covers `askInOrder`.
