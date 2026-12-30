# output

Passes what a child prints on to the monitor's own stdout and stderr, and keeps
the last lines of it for the crash record.

One `Output` serves every child of a monitor, so the migration and the service
after it share the kept lines. It gets the monitor's two streams from its
caller and never ends them.

## The copy

`copy` hands over the bytes it reads and changes none of them. Text is decoded
only to find the lines, and only the kept lines are kept as text, so output
that is no valid UTF-8 still passes whole.

When the monitor's stream is full, the child's stream is not read until it
drains. The child then waits on its own pipe, as it would with nobody between,
and the waiting output does not pile up in the monitor. The two streams wait
apart.

The promise `copy` gives resolves when the source ends, fails or is destroyed.
A process the child left behind can hold the pipe open after the child is gone,
so a caller that must not wait for it destroys the source; the lines read by
then are kept.

## The kept lines

| Property | Holds |
|---|---|
| `lines` | the last 200 lines of both streams together, in the order the monitor read them |
| `stderrLines` | the last 50 lines of stderr |

Stderr has a list of its own so that a busy stdout cannot push a stack out.

- A line is kept without its newline. A blank line is a line.
- A line still without its newline is part of both properties at any time, as
  the last one. When its source ends it is kept as it is, and the next child's
  first line does not join it.
- The order between the two streams is the order of reading. They are two
  pipes, so lines printed at nearly the same time may change places.
- A line is kept whole, whatever its length. Output that never has a newline
  therefore grows in the monitor's memory.

## The record

`writeRecord` writes one JSON line on stderr. When a child's last line had no
newline, on either stream, the record is given one first, because a container's
log can show both streams as one text. If only stdout was left open, stderr
then holds a blank line before the record.

## Tests

`tests/output.test.ts` feeds the module streams it controls, one chunk at a
time, and one real child that prints 1000 lines on each stream. It covers every
byte value, a line and a multi-byte character split across chunks, a last line
with no newline, more lines than are kept, a stdout that prints 5000 lines
after a stack, and the record after a finished and an unfinished line. The
backpressure test stalls the monitor's stdout and counts how much is still read
from the source.
