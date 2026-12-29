import type { CheckOptions } from './health.js';
import type { MonitorEnv, Role } from './settings.js';
import type { ChildProcessByStdio } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';

import { spawn } from 'node:child_process';
import process from 'node:process';

import { Health, startChecks } from './health.js';
import { Output } from './output.js';
import { openReadSide } from './read-side.js';
import { readSettings } from './settings.js';

/** What a child was started for: the migration, or the service itself. */
type Phase = 'migrate' | 'run';

/** One script of the app, run as `bun run <script>`. */
interface Step {
  readonly phase: Phase;
  readonly script: string;
  /** Variables the child gets over the monitor's own. */
  readonly env?: MonitorEnv;
}

/** What ended a child. One of the three is never `null`. */
interface Cause {
  /** The code it exited with, or `null` when it did not exit by itself. */
  readonly exitCode: number | null;
  /** The signal that ended it, or `null`. */
  readonly signal: NodeJS.Signals | null;
  /** Why it could not be started, or `null` when it was. */
  readonly startError: string | null;
}

/** How a child ended, read at the moment it did. */
interface End extends Cause {
  /** Whether a stop had been asked for by then. */
  readonly asked: boolean;
  /** Milliseconds from its start to its end. */
  readonly uptimeMs: number;
}

type Child = ChildProcessByStdio<null, Readable, Readable>;

/** Where the supervisor runs the app, and what it reads and writes there. */
export interface SupervisorOptions {
  /** The app's folder, which holds the `package.json` with the scripts. */
  readonly folder: string;
  /** The environment the settings are read from, and the children get. */
  readonly env: MonitorEnv;
  /** The monitor's own stdout, which gets the children's. It is not ended. */
  readonly stdout: Writable;
  /** The monitor's own stderr, which gets the children's and the crash record. It is not ended. */
  readonly stderr: Writable;
  /** What emits `SIGTERM` and `SIGINT`, `process` by default. */
  readonly signals?: Pick<EventEmitter, 'on' | 'off'>;
  /** The timing of the health checks, for tests. */
  readonly checks?: Omit<CheckOptions, 'port'>;
}

/** The scripts of each role, in order. Each one starts only when the one before ended with 0. */
const STEPS: Readonly<Record<Role, readonly Step[]>> = {
  serve: [{ phase: 'migrate', script: 'db:migrate' }, { phase: 'run', script: 'serve' }],
  mcp: [{ phase: 'run', script: 'mcp', env: { MCP_TRANSPORT: 'http' } }],
};

const STOP_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/** Milliseconds the output of a child that ended may stay open, held by a process it left behind. */
const OUTPUT_GRACE_MS = 500;

/** The level of `error` in the log lines of `service-logger`. */
const ERROR_LEVEL = 50;

/** The cause of a child that never ran. */
function refused(error: unknown): Cause {
  const startError = error instanceof Error
    ? error.message
    : String(error);
  return { exitCode: null, signal: null, startError };
}

/** Resolves once `child` has ended or has failed to start, whether or not its output is still open. */
function waitForEnd(child: Child): Promise<Cause> {
  return new Promise((resolve) => {
    child.on('exit', (exitCode, signal) => resolve({ exitCode, signal, startError: null }));
    child.on('error', (error) => {
      // A child that runs also gives an error when a signal cannot be sent to it, which does not end it.
      if (child.pid === undefined) resolve(refused(error));
    });
  });
}

/** Waits until all output of an ended child is copied, and drops what a process it left behind holds open. */
async function drain(child: Child, copies: Promise<unknown>): Promise<void> {
  const timer = setTimeout(() => {
    child.stdout.destroy();
    child.stderr.destroy();
  }, OUTPUT_GRACE_MS);
  await copies;
  clearTimeout(timer);
}

/** Says in one line how a child ended. */
function describeEnd(script: string, { exitCode, signal, startError }: Cause): string {
  const command = `\`bun run ${script}\``;
  if (startError !== null) return `${command} could not be started: ${startError}`;
  return signal === null
    ? `${command} ended with code ${exitCode}`
    : `${command} was ended by ${signal}`;
}

/**
 * Runs the app's scripts for a role, one after the other, from the start of the
 * container to its end: copies their output, checks the service's health,
 * answers on `MONITOR_PORT`, passes a stop on and records a crash.
 *
 * @param role - The role from the command line, unchecked.
 * @param options - The app's folder, the environment, and the monitor's own streams and signals.
 * @returns The code the monitor is to exit with, once the last child has ended
 *   and its output and the crash record are handed to the monitor's streams,
 *   which may still be writing them. By then the port is closed.
 * @throws {SettingsError} If the role or `MONITOR_PORT` cannot be used, with no child started.
 */
export async function supervise(role: string | undefined, options: SupervisorOptions): Promise<number> {
  const { folder, env, stdout, stderr, signals = process, checks } = options;
  const health = new Health();
  const settings = readSettings(role, env);
  const output = new Output({ stdout, stderr });
  let running: Child | undefined;

  const isStopping = (): boolean => health.state === 'stopping';

  const passed = new Set<NodeJS.Signals>();
  const stop = (signal: NodeJS.Signals): void => {
    health.stop();
    // The same signal again would end `bun run` itself, and cut the service's drain short.
    if (passed.has(signal)) return;
    passed.add(signal);
    running?.kill(signal);
  };

  /** Runs one script to its end, its output copied and, in the run phase, its health checked. */
  const runChild = async ({ phase, script, env: extra }: Step): Promise<End> => {
    const startMark = performance.now();
    const endNow = (cause: Cause): End => ({
      ...cause, asked: isStopping(), uptimeMs: Math.round(performance.now() - startMark),
    });
    let child: Child;
    try {
      child = spawn('bun', ['run', script], {
        cwd: folder,
        env: { ...env, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // Most failures to start come as an event. A few are thrown, such as a folder that is a file.
      return endNow(refused(error));
    }
    running = child;
    const copies = Promise.all([output.copy('stdout', child.stdout), output.copy('stderr', child.stderr)]);
    const endChecks = phase === 'run'
      ? startChecks(health, { ...checks, port: settings.servicePort })
      : undefined;
    const end = endNow(await waitForEnd(child));
    running = undefined;
    endChecks?.();
    await drain(child, copies);
    return end;
  };

  const recordCrash = ({ phase, script }: Step, end: End): void => {
    const { instance, deploy, version } = settings;
    const { exitCode, signal, uptimeMs } = end;
    output.writeRecord({
      level: ERROR_LEVEL,
      time: Date.now(),
      domain: 'Monitor',
      role: settings.role,
      instance,
      deploy,
      version,
      phase,
      exitCode,
      signal,
      uptimeMs,
      stderr: output.stderrLines,
      msg: describeEnd(script, end),
    });
  };

  for (const name of STOP_SIGNALS) signals.on(name, stop);
  try {
    const closeReadSide = await openReadSide(settings, health);
    try {
      let code = 0;
      for (const step of STEPS[settings.role]) {
        if (code !== 0 || isStopping()) break;
        const end = await runChild(step);
        code = end.exitCode ?? 1;
        const migrated = step.phase === 'migrate' && code === 0;
        if (!end.asked && !migrated) recordCrash(step, end);
      }
      return code;
    } finally {
      await closeReadSide();
    }
  } finally {
    for (const name of STOP_SIGNALS) signals.off(name, stop);
  }
}
