# main

The `service-deploy` command: it reads the command line and the app's
`package.json`, runs one step, a whole deploy or a rollback, and prints what came of it.
The steps decide everything else.

`src/cli.ts` is the program itself. It passes the arguments of the process to
`main` and exits with the code that `main` answers.

## Commands

| Command | What it runs |
|---|---|
| `service-deploy check <tag>` | `check` |
| `service-deploy build-base` | `build-base`, which needs no tag and refuses one |
| `service-deploy build <tag>` | `build` |
| `service-deploy publish <tag>` | `publish` |
| `service-deploy switch <tag>` | `switch` |
| `service-deploy deploy <tag>` | the five in order, up to the first that fails |
| `service-deploy deploy:rollback` | `switch` alone, at the tag of the version before the one that serves. It refuses an argument |

`--help` or `-h`, anywhere on the line, prints the commands and does nothing
else.

Run it in the app's folder. `package.json` is read from the working directory
and from nowhere above it. The rest comes from the environment, which the steps
check themselves.

## Exit codes

| Code | When |
|---|---|
| 0 | the step, the deploy or the rollback is done, a skipped base included, or the help was printed |
| 1 | a step failed |
| 2 | no step could start |

2 stands for wrong usage: no command, an unknown one, a missing tag or an extra
argument. It also stands for a `package.json` that is missing, cannot be read,
is not valid JSON or does not hold an object. No external program has run then.

A tag, a field of `package.json` or a setting that cannot be used gives 1: the
step refuses it and says how to repair it. An option that does not exist, such
as `check --force`, is read as a tag and refused in the same way.

## What it prints

The records go to stdout, each one as its step ends:

```text
build-base skipped: the registry already holds service-base 1.0.0, so it was not built
  ok       base-in-registry: the registry holds the base image
  image    registry.example.com:5000/open-tomato/service-base:1.0.0
```

A gap or a warning has its `fix` on the next line. After the last record,
`deploy` prints its ID and how it ended, such as
`deploy orders-20261116-143552: done`. `deploy:rollback` is a deploy too, so it ends with
the same line. Before anything is started it prints the tag, such as
`going back to v1.3.0`; that line is missing when there is no version to go back to.

A step run alone is no deploy, so no ID is
printed. `switch` alone still has one: it labels the containers, and names the log
in `deploy-logs` on the host.

stderr gets one line for a failed step, with its name and summary, or what is
wrong with the usage. The output of a build, a push, the pull on the host and
`hooks/pre-switch` goes to both streams while it runs, as the program writes it.

## Escapes

A printed value can come from outside: a failed build's output is quoted, and
an unknown command is repeated. A control character in it could clear the
screen or hide a line, so it prints as text, such as `\x1b` or `\n`. The same
goes for invisible format characters, such as the ones that turn the direction
of a line around.

Only the line ends of a finding's `detail` are kept. Each further line is
indented behind a `|`, so a quoted line cannot pass for a record.

This holds for the records, not for the output that a program streams.

## What is never printed

An error about `package.json` names the problem and quotes neither the file nor
the parser, whose message can hold a part of it. A tag that is refused is not
repeated.

## In a test

`main(argv, dependencies)` takes the runner, the folder, the environment, both
outputs, the clock, and the `wait`, `random` and `actor` of a deploy. Each one left
out is the process's own; the actor is then the login name of this machine's user,
or `unknown`. `cwd` only says
where `package.json` is read: the runner does not get it, so a caller that sets
it passes a runner that works in the same folder.

## Tests

`src/main.test.ts` runs the package's own steps over the fake runner and the fake
host, and reads the exit code and both outputs of every command, done and failed.
The builds, the pushes and the pull of one deploy look at what was printed so far,
which shows that a record is not held back until the end. The pull of a rollback does the
same for the line with the tag. `src/cli.test.ts` imports the program
with an unknown command and reads the exit code of the process.

`tests/deploy.integration.test.ts` drives `main` over one fake host, registry
and git remote that keep what the commands change: a build puts an image on the
host, a push takes it to the registry, a switch leaves its files and containers,
and the next deploy sees them all. That is how a second deploy is shown to leave
the base alone and to take the other slot. It also reads every command of a history
of failed and finished deploys:

- What runs over ssh is one of the constants, or one of the folder commands in the
  app's checked folder.
- Each line of an sftp batch has one of six known forms, and no upload, rename or
  removal names `.env` or `compose.override.yaml`. Both files end with the text they
  began with.
- `GIT_AUTH_TOKEN` is in no argument and no printed line.

"Printed" means what `main` writes; the fake streams nothing of its own, so the
test says nothing about what a real build or push sends to the terminal.
