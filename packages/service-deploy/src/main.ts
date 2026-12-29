import type { DeployOptions, DeployStep } from './deploy.js';
import type { InputSource } from './input.js';
import type { DeployRecord, Finding, StepName, StepRecord } from './records.js';
import type { Runner } from './runner.js';

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { deploy, DEPLOY_STEPS } from './deploy.js';
import { rollback } from './rollback.js';
import { createRunner } from './runner.js';

/** Where the command prints, such as `process.stdout`. */
export interface Output {
  write(chunk: string | Uint8Array): unknown;
}

/** What {@link main} works on. Each one defaults to this process's own. */
export interface MainDependencies {
  /** Runs every command. The default one streams to `stdout` and `stderr`. */
  readonly run?: Runner;
  /** The folder whose `package.json` is read. A given `run` has to run its commands there too. */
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
  /** Who deploys. Defaults to the login name of this machine's user, or `unknown`. */
  readonly actor?: DeployOptions['actor'];
}

/** What the command ends with. */
const EXIT = { done: 0, failed: 1, usage: 2 } as const;

type CommandName = StepName | 'deploy' | 'deploy:rollback';

/** How each command is used. */
const COMMANDS: Readonly<Record<CommandName, { readonly takesTag: boolean; readonly about: string }>> = {
  'check': { takesTag: true, about: 'name everything in the way of a deploy, and change nothing' },
  'build-base': { takesTag: false, about: 'build the base image on the host, unless the registry holds it' },
  'build': { takesTag: true, about: 'build the app\'s image on the host, from its repo at the tag' },
  'publish': { takesTag: true, about: 'push both images from the host to the registry' },
  'switch': { takesTag: true, about: 'start the new version beside the running one, and stop that one once the new is healthy' },
  'deploy': { takesTag: true, about: 'run the five above in order, up to the first that fails' },
  'deploy:rollback': { takesTag: false, about: 'go back to the version before the one that serves, by a switch' },
};

/** A value, or what is wrong, in lines that are safe to print. */
type Attempt<Value> = { readonly value: Value } | { readonly problem: string };

/** What the command line asks for. */
interface Request {
  readonly command: CommandName;
  readonly tag: string | undefined;
}

const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const SHORT_ESCAPES: ReadonlyMap<string, string> = new Map([['\n', '\\n'], ['\r', '\\r'], ['\t', '\\t']]);

/** `text` on one line, with each character that a terminal acts on or hides written as an escape. */
function printable(text: string): string {
  return text.replace(UNPRINTABLE, (character) => {
    const code = (character.codePointAt(0) ?? 0).toString(16);
    return SHORT_ESCAPES.get(character) ?? (code.length <= 2
      ? `\\x${code.padStart(2, '0')}`
      : `\\u${code.padStart(4, '0')}`);
  });
}

function usageOf(command: CommandName): string {
  return COMMANDS[command].takesTag
    ? `${command} <tag>`
    : command;
}

function help(): string {
  const commands = (Object.keys(COMMANDS) as CommandName[])
    .map((command) => `  ${usageOf(command).padEnd(17)}${COMMANDS[command].about}`);
  return [
    'usage: service-deploy <command> [<tag>]',
    '',
    'Run it in the app\'s folder, which holds its package.json.',
    '',
    ...commands,
    '',
    '  --help, -h     print this and do nothing',
    '',
    'It exits with 0 when done, 1 when a step failed and 2 when no step could start.',
    '',
  ].join('\n');
}

function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

function readRequest([command, ...rest]: readonly string[]): Attempt<Request> {
  const refuse = (problem: string, usage = '<command> [<tag>]') => ({ problem: `${problem}\nusage: service-deploy ${usage}\nrun "service-deploy --help" for the commands` });
  if (command === undefined) return refuse('no command was given');
  if (!isCommand(command)) return refuse(`unknown command "${printable(command)}"`);

  const usage = usageOf(command);
  if (!COMMANDS[command].takesTag) {
    return rest.length > 0
      ? refuse(`${command} takes no argument`, usage)
      : { value: { command, tag: undefined } };
  }
  if (rest.length === 0) return refuse(`${command} needs a tag`, usage);
  return rest.length > 1
    ? refuse(`${command} takes one tag and nothing else`, usage)
    : { value: { command, tag: rest[0] } };
}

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

/** Runs what `command` stands for, and prints each record as its step ends. */
async function carryOut({ command, tag }: Request, options: Omit<DeployOptions, 'tag' | 'steps'>, stdout: Output): Promise<DeployRecord> {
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

/**
 * Runs the `service-deploy` command: one step, a whole deploy or a rollback.
 *
 * @param argv - The arguments after the program and the script.
 * @param dependencies - What to use in place of this process's own folder,
 * environment, outputs, clock, programs, randomness and user.
 * @returns The exit code: 0 when the command is done or printed its help, 1
 * when a step failed, and 2 when none could start, for wrong usage or a
 * `package.json` that cannot be read.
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
  const manifest = await readManifest(cwd);
  if ('problem' in manifest) return stop(manifest.problem);

  const { command } = request.value;
  const record = await carryOut(request.value, { run, now, wait, random, actor, manifest: manifest.value, env }, stdout);

  // A step on its own is no deploy, so its ID is not printed.
  if (command === 'deploy' || command === 'deploy:rollback') stdout.write(`deploy ${record.id}: ${record.status}\n`);
  if (record.status === 'done') return EXIT.done;

  const failed = record.steps.at(-1);
  if (failed) stderr.write(`service-deploy: ${outcome(failed)}\n`);
  return EXIT.failed;
}
