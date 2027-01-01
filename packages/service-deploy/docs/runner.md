# runner

Runs the external programs of a deploy: `docker`, `ssh`, `sftp` and `git`. It
is the only module that starts a process. A step takes a `Runner` as an
argument, so its tests pass a fake one and start nothing.

A program gets its arguments as an array and no shell reads them, so
`v1.4.0; $(id)` arrives as that text. That holds for this machine only: `ssh`
hands its command to a shell on the host, which is why the commands module
keeps those to constants, with an app's checked folder as the only value.

## A failure is a result

A runner never rejects. Whatever happens, the caller reads one
`CommandResult`, and 0 is the only `exitCode` that means success. When the
program did not end by itself, the code is the one a shell would give, or 1 for
the working folder, and the last line of `stderr` says why:

| What happened | `exitCode` | Last line of `stderr` |
|---|---|---|
| the program is missing | 127 | `<program>: could not be started (ENOENT)` |
| it could not be started for another reason | 126 | `<program>: could not be started (<code>)` |
| its working folder could not be used | 1 | `<program>: the working folder could not be used (<code>)` |
| a signal stopped it | 128 and the signal's number | `<program>: stopped by <signal>` |
| it ran past `timeoutMs` | 124 | `<program>: stopped after <n> ms without an end` |

A program can end with one of these codes itself. `ssh` gives 127 when the
command is missing on the host, and only the last line tells that from a
missing `ssh`.

The line names the program and an error code, never an argument or the working
folder. Node's own message is left out because it can repeat one.

## The working folder

With `cwd` the program runs in that folder, and a relative program such as
`./hooks/start` is found from it. Without it both are this process's own
folder. A relative `cwd` counts from there too.

The runner looks at the folder before it starts the program: one that is
missing, is a file or cannot be entered is a result with 1, and the program
never runs. Node by itself reports a missing folder with the `ENOENT` of a
missing program, and takes an empty `cwd` for none, which would run the program
in the wrong place. A program can end with 1 itself, so only the last line
tells the two apart.

## Time limits

At its limit a program gets a `SIGTERM`, and a `SIGKILL` two seconds later if
it is still there. The result is a timeout even when the program then exits
with 0.

Only the program itself is signalled, not what it started. A process left
behind may hold the outputs open, so the runner waits one second for them after
the program ended, then answers with what it has. The programs stay in the
terminal's process group, so Ctrl-C reaches them too.

## Output

A result keeps the last 1 MiB of each output, so a long build does not fill the
memory. A cut falls at the start of a line, so a reader never gets half of one;
only a single line longer than the limit is cut inside. A result does not say
that it was cut.

With `{ stream: true }` the output also goes to the terminal as it arrives, in
full. It is asked for per call: a build streams, while a check does not, since
what it reads from the host is not meant to be shown.

## Input

`env` is added to this process's environment, and a variable set to `undefined`
is removed. A command without `stdin` gets an empty one, so a program that
reads it ends rather than waits. A program can still ask on the terminal
itself, as `ssh` does for a password.

## Tests

`src/runner.test.ts` starts real Node processes through `process.execPath` and
no other program. The working folder's cases do so in scratch folders, where
`hooks/start` is a Node script that names its folder. The case of a folder that
cannot be entered is skipped for root, who may enter every one. The suite
covers each row of the table, the arguments with shell characters, a program that ignores `SIGTERM`, a process left behind, and the
cut at and past the limit. The streaming test's program ends only after its
first line has reached the sink, so output held back until the end fails it.

`tests/fake-runner.ts` is the runner for every other suite. It answers from a
script, matching the program and its arguments joined by spaces, and records
each command. An entry may answer through a function, so a fake host can hold
state. A command the script does not hold is rejected, which the real runner
never does. A step may catch that rejection, so the fake also lists such
commands in `unscripted`; expect it empty in a test of a failing step.
