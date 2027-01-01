# main

The `service-deploy` command: it runs one step, a whole deploy or a rollback, and prints
what came of it. What the line asks for is read by the `request` module, and the app
comes from its `package.json` or from the host's apps file. The steps decide everything
else.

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
| `service-deploy deploy <app> <tag> --apps-file=<path> --actor=<name>` | the same five, on the deploy host itself |
| `service-deploy deploy:rollback` | `switch` alone, at the tag of the version before the one that serves. It refuses an argument |

`--help` or `-h`, anywhere on the line, prints the commands and does nothing
else.

Run it in the app's folder. `package.json` is read from the working directory
and from nowhere above it. The rest comes from the environment, which the steps
check themselves. A deploy on the host runs from any folder.

## A deploy on the host

With `--apps-file` and `--actor` this machine is the deploy host. No `package.json` is
read, not even one in the working directory. The parts run in this order, and a line that
fails in one of the first two ends there with exit code 2:

1. The arguments fit their rules.
2. The apps file can be used and holds the app. Its key is the app ID, and its
   `repository` is the repo's URL.
3. The settings can be used, by `validateInput`. When one cannot, `check` runs with no
   clone, names each problem and fails.
4. The tag is fetched into a temporary clone, by `withTagClone`. A fetch that fails does
   not end the command: `check` reports the reason as `compose-template`, beside its
   other gaps.
5. The deploy runs, with the clone as `onHost` and `--actor` as its `actor`. The flag wins
   over the login name and over the `actor` of `MainDependencies`.
6. The clone is removed, whether the deploy is done or failed.

No command runs before the fetch. A clone that could not be removed is one line on
stderr with its path. The exit code stays what the deploy made it.

## Exit codes

| Code | When |
|---|---|
| 0 | the step, the deploy or the rollback is done, a skipped base included, or the help was printed |
| 1 | a step failed |
| 2 | no step could start |

2 stands for wrong usage: no command, an unknown one, a missing tag, an extra
argument, or flags or values that a deploy on the host cannot take. It also stands for a
`package.json` that is missing, cannot be read, is not valid JSON or does not hold an
object, and for an apps file that cannot be used, a `repository` that breaks the rules
included. No external program has run then.

A setting that cannot be used gives 1, in both forms of `deploy`: the step refuses it and
says how to repair it. So does the tag of `deploy <tag>` or of a step, and a field of
`package.json`. An option that does not exist, such as `check --force`, is read as a tag
and refused in the same way. On `deploy` it is wrong usage.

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

stderr gets one line for a failed step, with its name and summary, one for a clone that
could not be removed, or what is wrong with the usage or the apps file. The output of a build, a push, the pull on the host and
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
the parser, whose message can hold a part of it. The same holds for the apps file. A
tag that is refused is not repeated, and neither is any other value or flag of a deploy.

## In a test

`main(argv, dependencies)` takes the runner, the folder, the environment, both
outputs, the clock, and the `wait`, `random` and `actor` of a deploy. Each one left
out is the process's own; the actor is then the login name of this machine's user,
or `unknown`. `--actor` on the line wins over a given `actor`. `cwd` only says
where `package.json` is read: the runner does not get it, so a caller that sets
it passes a runner that works in the same folder.

## Tests

`src/main.test.ts` runs the package's own steps over the fake runner and the fake
host, and reads the exit code and both outputs of every command, done and failed.
The builds, the pushes and the pull of one deploy look at what was printed so far,
which shows that a record is not held back until the end. The pull of a rollback does the
same for the line with the tag.

The cases of a deploy on the host run in a folder without a `package.json`, with a real
apps file and `TMPDIR` at a scratch folder, where a clone that stays is seen. A spy on the
`stat` of an open file counts how often the apps file is opened: once on a good line,
which is the control, and never on a refused one. A clone that cannot be removed holds a
folder without the right to write. Root can remove that too, so these cases are skipped
for root.

`src/cli.test.ts` imports the program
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
