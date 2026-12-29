import type { Buffer } from 'node:buffer';
import type { Readable, Writable } from 'node:stream';

import { finished } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

/** The two streams a child writes, and the monitor's own of the same names. */
export type StreamName = 'stdout' | 'stderr';

/** How many lines of both streams together are kept. */
const KEPT_LINES = 200;

/** How many lines of stderr alone are kept. */
const KEPT_STDERR_LINES = 50;

const NEWLINE = 0x0a;

/** A line whose newline has not come yet. */
interface OpenLine {
  readonly stream: StreamName;
  text: string;
}

/** The last lines pushed to it, up to a limit. */
class Tail {
  readonly #limit: number;
  readonly #lines: string[] = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  push(line: string): void {
    this.#lines.push(line);
    if (this.#lines.length > this.#limit) this.#lines.shift();
  }

  /** The kept lines followed by `open`, cut to the limit. */
  with(open: readonly string[]): string[] {
    return [...this.#lines, ...open].slice(-this.#limit);
  }
}

/**
 * Passes the output of the monitor's children on to its own streams, and keeps
 * the last lines of it.
 *
 * One instance serves every child of a monitor, one after the other. It never
 * ends the monitor's streams.
 */
export class Output {
  readonly #sinks: Readonly<Record<StreamName, Writable>>;
  readonly #both = new Tail(KEPT_LINES);
  readonly #stderr = new Tail(KEPT_STDERR_LINES);
  readonly #open = new Set<OpenLine>();
  /** Whether the last byte written to each stream, if any, was a newline. */
  readonly #atLineStart: Record<StreamName, boolean> = { stdout: true, stderr: true };

  /**
   * @param sinks - The monitor's own streams, such as `process`.
   */
  constructor(sinks: Readonly<Record<StreamName, Writable>>) {
    this.#sinks = sinks;
  }

  /**
   * Copies a child's stream to the monitor's stream of the same name, reading
   * no faster than that stream takes it.
   *
   * @param stream - Which of the two streams `source` is.
   * @param source - The child's stream, giving bytes.
   * @returns A promise that resolves once `source` has ended, failed or been
   *   destroyed, with all that was read from it handed to the monitor's stream.
   *   It never rejects.
   */
  copy(stream: StreamName, source: Readable): Promise<void> {
    const decoder = new StringDecoder('utf8');
    const line: OpenLine = { stream, text: '' };
    this.#open.add(line);

    source.on('data', (chunk: Buffer) => {
      this.#atLineStart[stream] = chunk.at(-1) === NEWLINE;
      this.#read(line, decoder.write(chunk));
    });
    source.pipe(this.#sinks[stream], { end: false });

    return new Promise((resolve) => {
      finished(source, { writable: false }, () => {
        this.#read(line, decoder.end());
        this.#open.delete(line);
        if (line.text !== '') this.#keep(stream, line.text);
        resolve();
      });
    });
  }

  /** The last 200 lines of both streams together, oldest first, unfinished lines at the end. */
  get lines(): string[] {
    return this.#both.with(this.#openLines(['stdout', 'stderr']));
  }

  /** The last 50 lines of stderr alone, oldest first, an unfinished line at the end. */
  get stderrLines(): string[] {
    return this.#stderr.with(this.#openLines(['stderr']));
  }

  /**
   * Writes one record of the monitor's own to its stderr, as a JSON line that
   * shares no line with a child's output. It is not one of the kept lines.
   *
   * @param record - The record, as a JSON-ready object.
   */
  writeRecord(record: object): void {
    const lead = this.#atLineStart.stdout && this.#atLineStart.stderr
      ? ''
      : '\n';
    this.#sinks.stderr.write(`${lead}${JSON.stringify(record)}\n`);
    this.#atLineStart.stdout = true;
    this.#atLineStart.stderr = true;
  }

  /** Adds decoded text to a line, keeping each line the text finishes. */
  #read(line: OpenLine, text: string): void {
    const [first = '', ...rest] = text.split('\n');
    line.text += first;
    for (const next of rest) {
      this.#keep(line.stream, line.text);
      line.text = next;
    }
  }

  #keep(stream: StreamName, line: string): void {
    this.#both.push(line);
    if (stream === 'stderr') this.#stderr.push(line);
  }

  #openLines(streams: readonly StreamName[]): string[] {
    return [...this.#open]
      .filter(({ stream, text }) => text !== '' && streams.includes(stream))
      .map(({ text }) => text);
  }
}
