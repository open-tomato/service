import type { Command } from './runner.js';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createRunner } from './runner.js';

/** A command that runs `script` in a new Node process, with `args` after it. */
function node(script: string, args: readonly string[] = [], rest: Partial<Command> = {}): Command {
  return { program: process.execPath, args: ['-e', script, '--', ...args], ...rest };
}

/** A sink that keeps what it was given, chunk by chunk. */
function sink() {
  const chunks: string[] = [];
  return {
    chunks,
    write: (chunk: Uint8Array) => chunks.push(Buffer.from(chunk).toString('utf8')),
  };
}

const PRINT_ARGS = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
const HANG = 'setInterval(() => {}, 1000)';

describe('createRunner', () => {
  it('gives the exit code and both outputs', async () => {
    const result = await createRunner()(node('console.log("out"); console.error("err"); process.exitCode = 3'));

    expect(result).toEqual({ exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
  });

  it('passes shell characters through unchanged', async () => {
    const args = ['v1.4.0; $(id)', '`id`', '$HOME', '*', 'a\nb', '', '"\''];

    const result = await createRunner()(node(PRINT_ARGS, args));

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it('writes stdin and closes it', async () => {
    const result = await createRunner()(node('process.stdin.pipe(process.stdout)', [], { stdin: 'ls\n' }));

    expect(result).toEqual({ exitCode: 0, stdout: 'ls\n', stderr: '' });
  });

  it('gives an empty stdin when the command has none', async () => {
    const result = await createRunner()(node('process.stdin.pipe(process.stdout)', [], { timeoutMs: 5000 }));

    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  it('keeps the program\'s own result when it closes its stdin unread', async () => {
    const script = 'require("node:fs").closeSync(0); setTimeout(() => process.exit(4), 300)';

    const result = await createRunner()(node(script, [], { stdin: 'x'.repeat(1_000_000) }));

    expect(result.exitCode).toBe(4);
  });

  it('adds to the environment, and removes a variable set to undefined', async () => {
    const script = 'console.log(process.env.DOCKER_HOST, "PATH" in process.env)';

    const added = await createRunner()(node(script, [], { env: { DOCKER_HOST: 'ssh://deploy-host' } }));
    const removed = await createRunner()(node(script, [], { env: { DOCKER_HOST: 'ssh://deploy-host', PATH: undefined } }));

    expect(added.stdout).toBe('ssh://deploy-host true\n');
    expect(removed.stdout).toBe('ssh://deploy-host false\n');
  });
});

describe('a command that does not end by itself', () => {
  it('answers a missing program with 127', async () => {
    const result = await createRunner()({ program: 'no-such-program-here', args: ['fake-token-abcd'] });

    expect(result).toEqual({
      exitCode: 127,
      stdout: '',
      stderr: 'no-such-program-here: could not be started (ENOENT)\n',
    });
  });

  it('answers a missing program that was given stdin', async () => {
    const result = await createRunner()({ program: 'no-such-program-here', args: [], stdin: 'ls\n' });

    expect(result.exitCode).toBe(127);
  });

  it('answers a program that cannot run with 126', async () => {
    const result = await createRunner()({ program: import.meta.dirname, args: [] });

    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain('could not be started (EACCES)');
  });

  it('answers an argument the system refuses, without repeating it', async () => {
    const result = await createRunner()(node(PRINT_ARGS, ['fake-token-abcd\0']));

    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain('could not be started (ERR_INVALID_ARG_VALUE)');
    expect(result.stderr).not.toContain('fake-token-abcd');
  });

  it('answers a signal with 128 and its number, keeping the output', async () => {
    const script = 'process.stderr.write("half a line", () => process.kill(process.pid, "SIGKILL"))';

    const result = await createRunner()(node(script));

    expect(result.exitCode).toBe(137);
    expect(result.stderr).toBe(`half a line\n${process.execPath}: stopped by SIGKILL\n`);
  });

  it('answers a timeout with 124', async () => {
    const result = await createRunner()(node(HANG, [], { timeoutMs: 100 }));

    expect(result).toEqual({
      exitCode: 124,
      stdout: '',
      stderr: `${process.execPath}: stopped after 100 ms without an end\n`,
    });
  });

  it('answers a timeout with 124 when the program exits 0 on being stopped', async () => {
    const script = `process.on("SIGTERM", () => process.exit(0)); console.log("ready"); ${HANG}`;

    const result = await createRunner()(node(script, [], { timeoutMs: 1000 }));

    expect(result.stdout).toBe('ready\n');
    expect(result.exitCode).toBe(124);
  });

  it('kills a program that ignores the request to stop', async () => {
    const script = `process.on("SIGTERM", () => console.log("ignored")); console.log("ready"); ${HANG}`;

    const result = await createRunner()(node(script, [], { timeoutMs: 1000 }));

    expect(result.stdout).toBe('ready\nignored\n');
    expect(result.exitCode).toBe(124);
  }, 15_000);

  it('does not wait for a process left behind that holds the output open', async () => {
    const script = `
      const left = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit" });
      process.stdout.write(String(left.pid), () => process.exit(0));
    `;
    const started = Date.now();

    const result = await createRunner()(node(script));
    const took = Date.now() - started;

    // Checked before the kill: a pid of 0 would name this process's own group.
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^[1-9][0-9]*$/);
    process.kill(Number(result.stdout), 'SIGKILL');
    expect(took).toBeLessThan(10_000);
  }, 25_000);
});

describe('the terminal', () => {
  it('gets the output as it arrives when asked', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'service-deploy-'));
    const seen = join(folder, 'seen');
    const stdout = sink();
    const stderr = sink();
    // The program ends only once its first line has reached the sink, so late output is a timeout.
    const script = `
      console.log("first");
      console.error("err");
      const wait = setInterval(() => {
        if (!require("node:fs").existsSync(process.argv[1])) return;
        clearInterval(wait);
        console.log("second");
      }, 20);
    `;
    const watched = {
      write: (chunk: Uint8Array) => {
        writeFileSync(seen, '');
        return stdout.write(chunk);
      },
    };

    const result = await createRunner({ stdout: watched, stderr })(node(script, [seen], { timeoutMs: 5000 }), { stream: true });
    rmSync(folder, { recursive: true });

    expect(result).toEqual({ exitCode: 0, stdout: 'first\nsecond\n', stderr: 'err\n' });
    expect(stdout.chunks).toEqual(['first\n', 'second\n']);
    expect(stderr.chunks).toEqual(['err\n']);
  });

  it('gets nothing unless asked', async () => {
    const stdout = sink();

    await createRunner({ stdout, stderr: stdout })(node('console.log("out"); console.error("err")'));

    expect(stdout.chunks).toEqual([]);
  });

  it('gets the whole output when only the tail is kept', async () => {
    const stdout = sink();
    const script = 'for (let line = 1; line <= 1000; line += 1) console.log("line " + line)';

    const result = await createRunner({ stdout, tailBytes: 25 })(node(script), { stream: true });

    expect(stdout.chunks.join('').split('\n')).toHaveLength(1001);
    expect(result.stdout).toBe('line 999\nline 1000\n');
  });
});

describe('the tail', () => {
  it.each([
    ['output as long as the limit whole', '"ab\\ncd\\n"', 'ab\ncd\n'],
    ['whole lines only, one byte past the limit', '"ab\\ncde\\n"', 'cde\n'],
    ['the end of a line longer than the limit', '"abcdefgh"', 'cdefgh'],
    ['no half character', '"\\u00e9".repeat(3) + "a"', 'ééa'],
  ])('keeps %s', async (_what, output, kept) => {
    const result = await createRunner({ tailBytes: 6 })(node(`process.stdout.write(${output})`));

    expect(result.stdout).toBe(kept);
  });

  it('is cut on each output alone', async () => {
    const result = await createRunner({ tailBytes: 6 })(node('console.log("0123456789"); console.error("err")'));

    expect(result.stderr).toBe('err\n');
  });

  it('keeps a character that arrives in two pieces', async () => {
    const script = 'process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 100)';

    const result = await createRunner()(node(script));

    expect(result.stdout).toBe('é');
  });
});
