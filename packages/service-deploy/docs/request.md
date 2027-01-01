# request

Reads the command line of `service-deploy`: which command, which tag and, for a deploy
on the host, the app, the apps file and the actor. It looks at nothing but the arguments,
so a line that does not fit is refused before a file is opened or a program runs. It also
holds the text of `--help`, and `printable`, which `main` prints outside text with.

## The two forms of deploy

| Line | What it asks for |
|---|---|
| `deploy <tag>` | a deploy from the app's folder, which reaches the host over ssh |
| `deploy <app> <tag> --apps-file=<path> --actor=<name>` | a deploy on the host itself, as `onHost` of the `Request` |

The flags make the difference. With neither of them there is one value, the tag. With both
there are two, the app ID and the tag. One flag without the other is refused, so a line
that lost one cannot turn into the other kind of deploy.

A flag is written `--name=value`, and its value is all that follows the first `=`. The two
may stand anywhere on the line, the place before the command included.

## The rules

| Value | Rule |
|---|---|
| the app ID | `APP_ID_PATTERN` of the `input` module |
| the tag | `TAG_PATTERN` of the `input` module |
| `--actor` | the rule that Gitea has for a user name: `^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$` |
| `--apps-file` | an absolute path. Whether the file is there is not asked |

They hold for a deploy on the host alone. The tag of any other command is passed on as it
was given, and the step refuses it, together with every other gap it finds.

## What is refused

- no command, or an unknown one
- a missing tag or an extra argument
- `--apps-file` or `--actor` on another command than `deploy`
- on `deploy`: one flag of the two, a repeated flag, a flag without a value, any other
  argument that opens with `--`, a number of values that does not fit, and a value that
  fails its rule

The first fault found is the one that is named. What is wrong with the flags comes before
the number of values, and that before the rules.

A flag is only known on `deploy`. `check --force` is still read as a tag, which `check`
then refuses.

A problem says what is wrong, how the command is used and where the help is. For `deploy`
the usage shows both forms. Of the arguments it repeats an unknown command alone, with its
control characters escaped. An unknown flag is not repeated either: `--token=…` would hold
a secret.

## Tests

`src/request.test.ts` calls `readRequest` alone. A marker stands in every refused value of
`deploy`, and has to be absent from the problem. The longest app ID and the longest actor
are taken, and one sign more in the actor is refused. That a refused line opens no
file and runs no command is shown in `src/main.test.ts`.
