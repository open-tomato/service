import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { PassThrough, Readable, Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { Output } from '../monitor/output.js';

/** A sink that keeps every byte written to it. */
class Collector extends Writable {
  readonly #chunks: Buffer[] = [];

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.#chunks.push(chunk);
    done();
  }

  get bytes(): Buffer {
    return Buffer.concat(this.#chunks);
  }

  get text(): string {
    return this.bytes.toString();
  }
}

/** A sink that takes one chunk and finishes no write until `release` is called. */
class StalledSink extends Collector {
  #held: (() => void) | undefined;
  #released = false;

  constructor() {
    super({ highWaterMark: 1024 });
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, done: () => void): void {
    super._write(chunk, encoding, () => {
      if (this.#released) done();
      else this.#held = done;
    });
  }

  release(): void {
    this.#released = true;
    this.#held?.();
  }
}

function setUp() {
  const stdout = new Collector();
  const stderr = new Collector();
  return { stdout, stderr, output: new Output({ stdout, stderr }) };
}

/** A source that gives each entry as a chunk of its own. */
function chunks(...parts: readonly (string | Buffer)[]): Readable {
  return Readable.from(parts.map((part) => Buffer.from(part)), { objectMode: false });
}

function numbered(prefix: string, from: number, to: number): string[] {
  return Array.from({ length: to - from + 1 }, (_, index) => `${prefix} ${from + index}`);
}

/** Lets every pending read and write run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

describe('the copy', () => {
  it('gives every byte in order, those that are no text included', async () => {
    const { stdout, stderr, output } = setUp();
    const everyByte = Buffer.from(Array.from({ length: 256 }, (_, value) => value));
    const parts = [everyByte, Buffer.from('a\r\nb'), Buffer.from([0xff, 0xfe]), everyByte];

    await output.copy('stdout', chunks(...parts));

    expect(stdout.bytes.equals(Buffer.concat(parts))).toBe(true);
    expect(stderr.bytes).toHaveLength(0);
  });

  it('keeps the two streams of a real child apart', async () => {
    const { stdout, stderr, output } = setUp();
    const script = 'for (let i = 1; i <= 1000; i += 1) { console.log("out " + i); console.error("err " + i); }';
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });

    await Promise.all([output.copy('stdout', child.stdout), output.copy('stderr', child.stderr)]);

    expect(stdout.text).toBe(`${numbered('out', 1, 1000).join('\n')}\n`);
    expect(stderr.text).toBe(`${numbered('err', 1, 1000).join('\n')}\n`);
  });

  it('leaves the sink open for the next child', async () => {
    const { stdout, output } = setUp();

    await output.copy('stdout', chunks('migrated\n'));
    await output.copy('stdout', chunks('serving\n'));

    expect(stdout.text).toBe('migrated\nserving\n');
  });

  it('stops reading the source while its sink is full, and loses nothing', async () => {
    const stdout = new StalledSink();
    const stderr = new Collector();
    const output = new Output({ stdout, stderr });
    const parts = numbered('chunk', 1, 200).map((name) => `${name.padEnd(1023, '.')}\n`);
    let given = 0;
    const source = new Readable({
      highWaterMark: 1024,
      read() {
        this.push(parts[given] ?? null);
        given += 1;
      },
    });

    const copied = output.copy('stdout', source);
    await output.copy('stderr', chunks('still flowing\n'));
    await settle();

    expect(given).toBeLessThan(10);
    expect(stderr.text).toBe('still flowing\n');

    stdout.release();
    await copied;
    await settle();

    expect(stdout.text).toBe(parts.join(''));
  });

  it('ends when the source is destroyed before its end', async () => {
    const { stderr, output } = setUp();
    const source = new PassThrough();
    const copied = output.copy('stderr', source);
    source.write('held open');
    await settle();

    source.destroy();
    await copied;

    expect(stderr.text).toBe('held open');
    expect(output.stderrLines).toEqual(['held open']);
  });
});

describe('the kept lines', () => {
  it('joins a line split across chunks', async () => {
    const { output } = setUp();

    await output.copy('stderr', chunks('Error: no ', 'data', 'base\n', '    at start\n'));

    expect(output.stderrLines).toEqual(['Error: no database', '    at start']);
    expect(output.lines).toEqual(output.stderrLines);
  });

  it('joins a multi-byte character split across chunks', async () => {
    const { stderr, output } = setUp();
    const bytes = Buffer.from('caf\u00e9 \u{1f345}\n');

    await output.copy('stderr', chunks(...Array.from(bytes, (byte) => Buffer.from([byte]))));

    expect(output.stderrLines).toEqual(['caf\u00e9 \u{1f345}']);
    expect(stderr.bytes.equals(bytes)).toBe(true);
  });

  it('holds a last line with no newline, before and after the source ends', async () => {
    const { output } = setUp();
    const source = new PassThrough();
    const copied = output.copy('stderr', source);

    source.write('first\nlast');
    await settle();
    expect(output.stderrLines).toEqual(['first', 'last']);
    expect(output.lines).toEqual(['first', 'last']);

    source.end();
    await copied;
    expect(output.stderrLines).toEqual(['first', 'last']);
    expect(output.lines).toEqual(['first', 'last']);
  });

  it('keeps blank lines and adds none for the last newline', async () => {
    const { output } = setUp();

    await output.copy('stdout', chunks('a\n\nb\n'));

    expect(output.lines).toEqual(['a', '', 'b']);
  });

  it('does not join the last line of one child to the first of the next', async () => {
    const { output } = setUp();

    await output.copy('stderr', chunks('migrated'));
    await output.copy('stderr', chunks('serving\n'));

    expect(output.stderrLines).toEqual(['migrated', 'serving']);
  });

  it('are the last 200 of both streams together, in the order they came', async () => {
    const { output } = setUp();

    await output.copy('stdout', chunks(`${numbered('out', 1, 150).join('\n')}\n`));
    await output.copy('stderr', chunks(`${numbered('err', 1, 10).join('\n')}\n`));
    await output.copy('stdout', chunks(`${numbered('out', 151, 250).join('\n')}\n`));

    expect(output.lines).toEqual([
      ...numbered('out', 61, 150),
      ...numbered('err', 1, 10),
      ...numbered('out', 151, 250),
    ]);
  });

  it('count an unfinished line among the 200 and the 50', async () => {
    const { output } = setUp();

    await output.copy('stderr', chunks(`${numbered('err', 1, 300).join('\n')}\n`));
    const source = new PassThrough();
    const copied = output.copy('stderr', source);
    source.write('unfinished');
    await settle();

    expect(output.lines).toEqual([...numbered('err', 102, 300), 'unfinished']);
    expect(output.stderrLines).toEqual([...numbered('err', 252, 300), 'unfinished']);

    source.end();
    await copied;
  });

  it('hold the last 50 of stderr whatever stdout prints after them', async () => {
    const { output } = setUp();

    await output.copy('stderr', chunks(`${numbered('err', 1, 60).join('\n')}\n`));
    await output.copy('stdout', chunks(`${numbered('out', 1, 5000).join('\n')}\n`));

    expect(output.stderrLines).toEqual(numbered('err', 11, 60));
    expect(output.lines).toEqual(numbered('out', 4801, 5000));
  });
});

describe('a record', () => {
  it('is one JSON line on stderr, and no kept line', () => {
    const { stdout, stderr, output } = setUp();
    const record = { level: 50, msg: 'two\nlines', stderr: ['a', 'b'] };

    output.writeRecord(record);

    expect(stderr.text).toMatch(/^[^\n]+\n$/);
    expect(JSON.parse(stderr.text)).toEqual(record);
    expect(stdout.text).toBe('');
    expect(output.lines).toEqual([]);
    expect(output.stderrLines).toEqual([]);
  });

  it('follows a finished line with no blank line between', async () => {
    const { stderr, output } = setUp();
    await output.copy('stderr', chunks('stack\n'));

    output.writeRecord({ level: 50 });
    output.writeRecord({ level: 50 });

    expect(stderr.text).toBe('stack\n{"level":50}\n{"level":50}\n');
  });

  it('starts on a line of its own after a last line with no newline', async () => {
    const { stderr, output } = setUp();
    await output.copy('stderr', chunks('stack\n', 'last'));

    output.writeRecord({ level: 50 });

    expect(stderr.text).toBe('stack\nlast\n{"level":50}\n');
  });

  it('starts on a line of its own where both streams share one log', async () => {
    const log = new Collector();
    const output = new Output({ stdout: log, stderr: log });
    await output.copy('stderr', chunks('warned\n'));
    await output.copy('stdout', chunks('last'));

    output.writeRecord({ level: 50 });

    expect(log.text).toBe('warned\nlast\n{"level":50}\n');
  });
});
