import type { DeployOptions, DeployStep } from './deploy.js';
import type { InputSource } from './input.js';
import type { DeployRecord, Finding, StepRecord } from './records.js';
import type { Attempt, Request } from './request.js';
import type { Runner } from './runner.js';

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readAppEntry } from './apps-file.js';
import { deploy, DEPLOY_STEPS } from './deploy.js';
import { validateInput } from './input.js';
import { help, printable, readRequest } from './request.js';
import { rollback } from './rollback.js';
import { createRunner } from './runner.js';
import { withTagClone } from './tag-clone.js';

/** Where the command prints, such as `process.stdout`. */
export interface Output {
  write(chunk: string | Uint8Array): unknown;
}

/** What {@link main} works on. Each one defaults to this process's own. */
export interface MainDependencies {
  /** Runs every command. The default one streams to `stdout` and `stderr`. */
  readonly run?: Runner;
  /** The folder whose `package.json` is read, but for a deploy on the host. A given `run` has to run its commands there too. */
  readonly cwd?: string;
  /** The operator's whole environment. */
  readonly env?: InputSource['env'];
  /** Gets the records, the deploy ID and the help. */
  readonly stdout?: Output;
  /** Gets the failed step and what is wrong with the usage. */
  readonly stderr?: Output;
  /** Tells when a deploy starts. */
  readonly now?: () => Date;
  /** Waits for this many milliseconds. */
  readonly wait?: DeployOptions['wait'];
  /** Where the end of the instance names comes from. */
  readonly random?: DeployOptions['random'];
  /** Who deploys, unless the line has `--actor`. Defaults to the login name of this machine's user, or `unknown`. */
  readonly actor?: DeployOptions['actor'];
}

/** What the command ends with. */
const EXIT = { done: 0, failed: 1, usage: 2 } as const;

/** Reads the app's `package.json`. A problem quotes neither the file nor the error, which can quote it. */
async function readManifest(cwd: string): Promise<Attempt<object>> {
  let text: string;
  try {
    text = await readFile(join(cwd, 'package.json'), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    return {
      problem: code === 'ENOENT'
        ? 'there is no package.json in this folder\nrun it in the app\'s own folder'
        : `the package.json in this folder could not be read (${code})`,
    };
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return { problem: 'the package.json in this folder is not valid JSON' };
  }
  return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
    ? { value: manifest }
    : { problem: 'the package.json in this folder does not hold a JSON object' };
}

function findingLines({ status, name, detail, fix }: Finding): readonly string[] {
  // A failed build's detail goes on with the lines of its output.
  const [first = '', ...quoted] = detail.split(/\r?\n/);
  return [
    `  ${status.padEnd(9)}${printable(name)}: ${printable(first)}`,
    ...quoted.map((line) => `             | ${printable(line)}`),
    ...(fix === undefined
      ? []
      : [`           fix: ${printable(fix)}`]),
  ];
}

/** A record's outcome in one line. */
function outcome({ step, status, summary }: StepRecord): string {
  return `${step} ${status}: ${printable(summary)}`;
}

function recordText(record: StepRecord): string {
  const lines = [
    outcome(record),
    ...record.findings.flatMap(findingLines),
    ...record.images.map((image) => `  image    ${printable(image)}`),
  ];
  return `${lines.join('\n')}\n`;
}

/** `step`, which also prints its record as it ends. */
function printing({ name, run: runStep }: DeployStep, stdout: Output): DeployStep {
  return {
    name,
    run: async (run, source, context) => {
      const record = await runStep(run, source, context);
      stdout.write(recordText(record));
      return record;
    },
  };
}

/** What every way to carry out a request needs. */
type CarryOutOptions = Omit<DeployOptions, 'tag' | 'steps'>;

/** Runs what `command` stands for, and prints each record as its step ends. */
async function carryOut({ command, tag }: Request, options: CarryOutOptions, stdout: Output): Promise<DeployRecord> {
  if (command === 'deploy:rollback') {
    const record = await rollback({ ...options, onTag: (previous) => stdout.write(`going back to ${previous}\n`) });
    // Its only step is the last thing it runs.
    for (const step of record.steps) stdout.write(recordText(step));
    return record;
  }
  const steps = DEPLOY_STEPS
    .filter(({ name }) => command === 'deploy' || name === command)
    .map((step) => printing(step, stdout));
  return deploy({ ...options, tag, steps });
}

/** {@link carryOut} for a deploy on the host: with the clone of its tag, which is gone when this ends. */
async function carryOutOnHost(request: Request, options: CarryOutOptions, stdout: Output, stderr: Output): Promise<DeployRecord> {
  const { run, manifest, env } = options;
  const onHost = { reason: 'the input was refused, so nothing was fetched' };
  const checked = validateInput({ tag: request.tag, manifest, env, onHost });
  // `check` refuses the same input, and names each problem.
  if (!checked.ok) return carryOut(request, { ...options, onHost }, stdout);

  const { tag, repoUrl } = checked.input;
  const onLeftover = (folder: string) => stderr.write(`service-deploy: the temporary clone could not be removed, so remove it by hand: ${printable(folder)}\n`);
  return withTagClone(run, { tag, repoUrl, env, onLeftover }, (clone) => carryOut(request, { ...options, onHost: clone }, stdout));
}

/**
 * Runs the `service-deploy` command: one step, a whole deploy or a rollback.
 *
 * @param argv - The arguments after the program and the script.
 * @param dependencies - What to use in place of this process's own folder,
 * environment, outputs, clock, programs, randomness and user.
 * @returns The exit code: 0 when the command is done or printed its help, 1
 * when a step failed, and 2 when none could start, for wrong usage, or for a
 * `package.json` or an apps file that cannot be used.
 *
 * @example
 * ```ts
 * process.exitCode = await main(['check', 'v1.4.0']);
 * ```
 */
export async function main(argv: readonly string[], dependencies: MainDependencies = {}): Promise<number> {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    run = createRunner({ stdout, stderr }),
    now = () => new Date(),
    wait,
    random,
    actor,
  } = dependencies;
  const stop = (problem: string): number => {
    stderr.write(`service-deploy: ${problem}\n`);
    return EXIT.usage;
  };

  if (argv.some((argument) => argument === '--help' || argument === '-h')) {
    stdout.write(help());
    return EXIT.done;
  }

  const request = readRequest(argv);
  if ('problem' in request) return stop(request.problem);
  const { command, onHost } = request.value;
  const manifest = onHost
    ? await readAppEntry(onHost.appsFile, onHost.app)
    : await readManifest(cwd);
  if ('problem' in manifest) return stop(manifest.problem);

  const options: CarryOutOptions = { run, now, wait, random, actor: onHost?.actor ?? actor, manifest: manifest.value, env };
  const record = onHost
    ? await carryOutOnHost(request.value, options, stdout, stderr)
    : await carryOut(request.value, options, stdout);

  // A step on its own is no deploy, so its ID is not printed.
  if (command === 'deploy' || command === 'deploy:rollback') stdout.write(`deploy ${record.id}: ${record.status}\n`);
  if (record.status === 'done') return EXIT.done;

  const failed = record.steps.at(-1);
  if (failed) stderr.write(`service-deploy: ${outcome(failed)}\n`);
  return EXIT.failed;
}
