import type { ChildProcess } from 'node:child_process';

import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants } from 'node:os';

/** One external program to run. Its arguments reach it as given: no shell reads them. */
export interface Command {
  /** The program, looked up on `PATH` unless it is a path. */
  readonly program: string;
  readonly args: readonly string[];
  /**
   * The folder the program runs in, which a relative `program` is found from.
   * Without it that is this process's own.
   */
  readonly cwd?: string;
  /** Written to the program's stdin, which is then closed. Without it stdin is empty. */
  readonly stdin?: string;
  /** Added to this process's environment; a variable set to `undefined` is removed from it. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Milliseconds before the program is stopped. Without it there is no limit. */
  readonly timeoutMs?: number;
}

/** How a command ended. */
export interface CommandResult {
  /**
   * The program's own exit code, or the one a shell gives: 124 after a timeout,
   * 126 for a program that cannot be started, 127 for a missing one, and 128
   * and the signal's number after a signal. It is 1 when the working folder
   * could not be used, so the program never ran.
   */
  readonly exitCode: number;
  /** The end of what the program wrote to stdout. */
  readonly stdout: string;
  /** The end of what the program wrote to stderr, then the reason when it did not end by itself. */
  readonly stderr: string;
}

/** How one call is run. */
export interface RunOptions {
  /** Whether the output also goes to the terminal as it arrives. Defaults to `false`. */
  readonly stream?: boolean;
}

/** Runs one command. It answers every failure as a result and never rejects. */
export type Runner = (command: Command, options?: RunOptions) => Promise<CommandResult>;

/** Where streamed output goes, such as `process.stdout`. */
export interface OutputSink {
  write(chunk: Uint8Array): unknown;
}

/** Options for {@link createRunner}. */
export interface CreateRunnerOptions {
  /** Gets the stdout of a streamed command. Defaults to `process.stdout`. */
  readonly stdout?: OutputSink;
  /** Gets the stderr of a streamed command. Defaults to `process.stderr`. */
  readonly stderr?: OutputSink;
  /** How many bytes of each output a result keeps. Defaults to {@link TAIL_BYTES}. */
  readonly tailBytes?: number;
}

/** How many bytes of stdout, and of stderr, a result keeps by default: 1 MiB. */
export const TAIL_BYTES = 1_048_576;

/** How long a program has to end after a timeout asked it to, before it is killed. */
const KILL_GRACE_MS = 2000;
/** How long the outputs may stay open after the program ended. */
const DRAIN_MS = 1000;

const NEWLINE = 0x0a;

/** Whether `byte` is inside a UTF-8 character rather than its start. */
function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Keeps the last `limit` bytes it is given, cut at the start of a line where there is one. */
function createTail(limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  let dropped = false;

  return {
    add(chunk: Buffer): void {
      chunks.push(chunk);
      size += chunk.length;
      while (chunks[0] && size - chunks[0].length > limit) {
        size -= chunks[0].length;
        chunks.shift();
        dropped = true;
      }
    },
    text(): string {
      const all = Buffer.concat(chunks);
      if (!dropped && all.length <= limit) return all.toString('utf8');

      const tail = all.subarray(-limit);
      const lineEnd = tail.indexOf(NEWLINE);
      const start = lineEnd !== -1 && lineEnd < tail.length - 1
        ? lineEnd + 1
        : tail.findIndex((byte) => !isContinuation(byte));
      return tail.subarray(start).toString('utf8');
    },
  };
}

/** `stderr` with one more line, on a line of its own. */
function withReason(stderr: string, { program }: Command, reason: string): string {
  const gap = stderr === '' || stderr.endsWith('\n')
    ? ''
    : '\n';
  return `${stderr}${gap}${program}: ${reason}\n`;
}

/** The code of a system error. Its message is left out, since that can hold an argument or a path. */
function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'unknown error';
}

/** Why no program can run in `folder`, as an error code, or `undefined` when one can. */
function folderProblem(folder: string): string | undefined {
  try {
    if (!statSync(folder).isDirectory()) return 'ENOTDIR';
    accessSync(folder, fsConstants.X_OK);
    return undefined;
  } catch (error) {
    return errorCode(error);
  }
}

/** The result of a command that never ran because its program did not start. */
function notStarted(command: Command, error: unknown): CommandResult {
  const code = errorCode(error);
  return {
    exitCode: code === 'ENOENT'
      ? 127
      : 126,
    stdout: '',
    stderr: withReason('', command, `could not be started (${code})`),
  };
}

function start({ program, args, cwd, stdin, env }: Command): ChildProcess {
  return spawn(program, [...args], {
    cwd,
    env: { ...process.env, ...env },
    shell: false,
    windowsHide: true,
    stdio: [
      stdin === undefined
        ? 'ignore'
        : 'pipe',
      'pipe',
      'pipe',
    ],
  });
}

/**
 * Makes a {@link Runner} that starts real programs, with no shell.
 *
 * @param options - Where streamed output goes and how much of it a result keeps.
 * @returns The runner. A missing program, a working folder that cannot be used, a
 * signal and a timeout are results with an exit code other than 0, like a program's
 * own failure.
 *
 * @example
 * ```ts
 * const run = createRunner();
 * const { exitCode, stdout } = await run({ program: 'git', args: ['--version'] });
 * ```
 */
export function createRunner(options: CreateRunnerOptions = {}): Runner {
  const { stdout = process.stdout, stderr = process.stderr, tailBytes = TAIL_BYTES } = options;

  return (command, { stream = false } = {}) => new Promise((resolve) => {
    // Asked first: a failed start gives the same code for a missing folder as for a missing program.
    const problem = command.cwd === undefined
      ? undefined
      : folderProblem(command.cwd);
    if (problem !== undefined) {
      const reason = `the working folder could not be used (${problem})`;
      resolve({ exitCode: 1, stdout: '', stderr: withReason('', command, reason) });
      return;
    }

    let child: ChildProcess;
    try {
      child = start(command);
    } catch (error) {
      resolve(notStarted(command, error));
      return;
    }

    const { stdin, timeoutMs } = command;
    const tails = { stdout: createTail(tailBytes), stderr: createTail(tailBytes) };
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      tails.stdout.add(chunk);
      if (stream) stdout.write(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      tails.stderr.add(chunk);
      if (stream) stderr.write(chunk);
    });

    // A program may end without reading its stdin; its exit code says how it went.
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        timer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      }, timeoutMs);
    }

    child.once('error', (error) => {
      // Without a process there is no `exit`; with one, the failure was a signal that could not be sent.
      if (child.pid !== undefined) return;
      clearTimeout(timer);
      resolve(notStarted(command, error));
    });

    child.once('exit', () => {
      clearTimeout(timer);
      // A process the program left behind can hold the outputs open, and `close` waits for them.
      timer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, DRAIN_MS);
    });

    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      const output = { stdout: tails.stdout.text(), stderr: tails.stderr.text() };
      if (timedOut) {
        const reason = `stopped after ${timeoutMs} ms without an end`;
        resolve({ ...output, exitCode: 124, stderr: withReason(output.stderr, command, reason) });
      } else if (signal) {
        const reason = `stopped by ${signal}`;
        resolve({ ...output, exitCode: 128 + constants.signals[signal], stderr: withReason(output.stderr, command, reason) });
      } else {
        resolve({ ...output, exitCode: exitCode ?? 1 });
      }
    });
  });
}
