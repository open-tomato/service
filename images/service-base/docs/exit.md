# exit

Ends either command once its output is written. `process.exit` drops what a
pipe has not taken yet, and what is lost first is the crash record, the last
thing the monitor writes.

`exitWritten` ends both streams and waits for that. The shorter way, an empty
write with a callback, does not work under Bun: in 1.3.14 and in 1.4.4 the
callback of an empty write comes while an earlier megabyte is still waiting,
and all of it was lost. Under Node it does wait.

It exits explicitly, rather than by setting `process.exitCode`, so that nothing
left open can keep the container running. A reader that takes nothing does keep
it waiting, until a signal ends it.

## Tests

`tests/commands.test.ts` lets the monitor write a crash record of about a
megabyte to a reader that pauses at its start, and expects the whole
line.
