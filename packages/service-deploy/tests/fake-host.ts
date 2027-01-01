import type { BatchLine, Service } from './fake-host-reading.js';
import type { FakeRunner, ScriptedAnswer } from './fake-runner.js';
import type { FolderCommand } from '../src/commands.js';
import type { Slot } from '../src/host-file.js';
import type { Command, CommandResult } from '../src/runner.js';
import type { ContainerHealth, ContainerState } from '../src/switch/containers.js';

import { readFileSync } from 'node:fs';

import { dockerCommand, FOLDER_COMMANDS, sftpListCommand, sshFolderCommand } from '../src/commands.js';
import { hostFolderCommand } from '../src/host-commands.js';

import { readBatch, readCompose, readFileCommand, readScales, variablesOf } from './fake-host-reading.js';
import { createFakeRunner } from './fake-runner.js';

/** The ssh alias of the fake host. */
export const FAKE_SSH_HOST = 'deploy-host';

/** The app's folder on the fake host. */
export const FAKE_FOLDER = '/srv/apps/orders';

/** A word every container prints in its log. No finding and no printed line may hold it. */
export const LOG_SECRET = 'fake-password-in-a-log';

const APP = 'orders';
const SEEDED_DEPLOY = 'orders-20261101-000000';
/** When the virtual clock starts. */
const EPOCH = Date.parse('2026-11-16T14:35:00.000Z');

/** How a container a start creates does from then on, in seconds after its start. */
export type Behaviour =
  | { readonly healthyAfter: number }
  | { readonly unhealthyAfter: number }
  | { readonly staysStarting: true }
  /** It ends after this long and is started again, over and over, never healthy. */
  | { readonly exitsEvery: number };

const DEFAULT_BEHAVIOUR: Behaviour = { healthyAfter: 5 };

/**
 * What a test can make fail: a folder command, a line of an sftp batch, or a
 * `docker` command. On the host itself a line of a batch is the command that does
 * the same, and `mkdir` is none of them, as `-mkdir` is none.
 */
export type Step = FolderCommand | 'list' | 'upload' | 'rename' | 'remove' | 'ps' | 'inspect' | 'logs' | 'rm' | 'stop';

/** A step that does nothing and ends badly. */
export interface Failure {
  readonly step: Step;
  /**
   * For a line of a batch, the one it holds for: the path `list` lists, without
   * the slash `ls` is given after it, the name `upload` gives, the name `rename`
   * renames or `remove` removes.
   */
  readonly name?: string | RegExp;
  /** What the command answers. Defaults to exit code 1. */
  readonly answer?: Partial<CommandResult>;
  /** How often it fails. Defaults to every time. */
  readonly times?: number;
}

/** A container that is there before the test begins. It does not change by itself. */
export interface SeedContainer {
  readonly role: string;
  readonly slot: Slot;
  readonly deploy?: string;
  /** Defaults to `running`. */
  readonly state?: ContainerState;
  /** Defaults to `healthy`. */
  readonly health?: ContainerHealth;
  readonly restarts?: number;
}

/** A container of the host, as it is at the time of asking. */
export interface FakeContainer {
  readonly id: string;
  readonly app: string;
  readonly role: string;
  readonly slot: Slot;
  readonly instance: string;
  readonly deploy: string;
  readonly state: ContainerState;
  readonly health: ContainerHealth;
  readonly restarts: number;
}

/** What ran when a command had done its work. */
export interface Moment {
  readonly command: Command;
  /** Milliseconds of the virtual clock. */
  readonly at: number;
  readonly running: readonly FakeContainer[];
}

/** What the host holds before the test begins. */
export interface FakeHostOptions {
  /**
   * Has the host answer as the machine that runs the deploy: the on-host commands
   * of `src/host-commands.ts`, and none that goes over ssh. Without it the host
   * is reached by {@link FAKE_SSH_HOST} and answers none of those.
   */
  readonly onHost?: boolean;
  /** Added to the app's folder, over its `.env` and `compose.override.yaml`. */
  readonly files?: Readonly<Record<string, string>>;
  /** The names in `hooks`. Without them the folder has no `hooks`. */
  readonly hooks?: readonly string[];
  readonly containers?: readonly SeedContainer[];
  /**
   * Has `up -d` and `hooks/start` do what Compose does with a `serve` that does
   * not get healthy: fail, and leave the other services created and not started.
   */
  readonly upNeedsHealthyServe?: boolean;
}

/** A fake host, the runner that reaches it, and what a test does with it. */
export interface FakeHost extends FakeRunner {
  /**
   * The entries that answer for the host. A test that needs other commands, such
   * as a build, puts its own entries before them in one script.
   */
  readonly script: readonly ScriptedAnswer[];
  /** The files of the app's folder by name, those in `deploy-logs` under it. A test may change them. */
  readonly files: Map<string, string>;
  readonly hooks: Set<string>;
  /** Every command the host carried out, in order. */
  readonly moments: readonly Moment[];
  /** Every container, stopped ones included, oldest first. */
  containers(): readonly FakeContainer[];
  /** Moves the virtual clock on, at once. */
  wait(ms: number): Promise<void>;
  /** The milliseconds the virtual clock has moved. */
  now(): number;
  /** Says how the next containers of `role` do, one each in turn; the last holds for every one after it. */
  behave(role: string, ...behaviours: readonly [Behaviour, ...Behaviour[]]): void;
  fail(failure: Failure): void;
}

interface Condition {
  readonly state: ContainerState;
  readonly health: ContainerHealth;
  readonly restarts: number;
  /** When it last started, if it ever did. */
  readonly startedAt?: number;
  /** When it ended by itself. */
  readonly exits: readonly number[];
}

/** What a container does: it reads the clock and is started and stopped. */
interface Life {
  readonly getsHealthy: boolean;
  start(now: number): void;
  stop(now: number): void;
  read(now: number): Condition;
}

interface Held {
  readonly id: string;
  /** The Compose project. */
  readonly project: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly life: Life;
}

function scriptedLife(behaviour: Behaviour): Life {
  let startedAt: number | undefined;
  let stoppedAt: number | undefined;

  function health(seconds: number): ContainerHealth {
    if ('healthyAfter' in behaviour && seconds >= behaviour.healthyAfter) return 'healthy';
    return 'unhealthyAfter' in behaviour && seconds >= behaviour.unhealthyAfter
      ? 'unhealthy'
      : 'starting';
  }

  return {
    getsHealthy: 'healthyAfter' in behaviour,
    start(now) {
      if (startedAt !== undefined && stoppedAt === undefined) return;
      startedAt = now;
      stoppedAt = undefined;
    },
    stop(now) {
      if (startedAt !== undefined) stoppedAt ??= now;
    },
    read(now) {
      if (startedAt === undefined) return { state: 'created', health: 'none', restarts: 0, exits: [] };
      const since = startedAt;
      const seconds = ((stoppedAt ?? now) - since) / 1000;
      const every = 'exitsEvery' in behaviour
        ? behaviour.exitsEvery
        : Infinity;
      const restarts = Math.floor(seconds / every);
      return {
        state: stoppedAt === undefined
          ? 'running'
          : 'exited',
        health: health(seconds),
        restarts,
        startedAt: since,
        exits: Array.from({ length: restarts }, (_, at) => since + (at + 1) * every * 1000),
      };
    },
  };
}

function seededLife({ state = 'running', health = 'healthy', restarts = 0 }: SeedContainer): Life {
  let current = state;
  return {
    getsHealthy: health === 'healthy',
    start() {
      current = 'running';
    },
    stop() {
      if (current !== 'created') current = 'exited';
    },
    read: () => ({ state: current, health, restarts, startedAt: 0, exits: [] }),
  };
}

const PS_PARTS = /\{\{\.(?:ID|State|Label "[^"]*")\}\}/g;
const INSPECT_PARTS = /\{\{(?:\.ID|\.State\.Status|\.RestartCount)\}\}|\{\{if \.State\.Health\}\}\{\{\.State\.Health\.Status\}\}\{\{else\}\}none\{\{end\}\}/g;
const CONTAINER_ID = /^[0-9a-f]{64}$/;

/** What one part of a `--format` stands for. */
function formatted(part: string, { id, labels }: Held, { state, health, restarts }: Condition): string {
  if (part === '{{.ID}}') return id;
  if (part === '{{.State}}' || part === '{{.State.Status}}') return state;
  if (part === '{{.RestartCount}}') return String(restarts);
  const label = /^\{\{\.Label "(.*)"\}\}$/.exec(part)?.[1];
  return label === undefined
    ? health
    : labels[label] ?? '';
}

/** The time Docker puts before a line of a log. */
function logTime(ms: number): string {
  return new Date(EPOCH + ms).toISOString()
    .replace('Z', '000000Z');
}

/** The pattern that matches a command's line and nothing longer. */
function exactly({ program, args }: Command): RegExp {
  return new RegExp(`^${[program, ...args].join(' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

function error(stderr: string, exitCode = 1): Partial<CommandResult> {
  return { exitCode, stderr: `${stderr}\n` };
}

/**
 * Makes a host that holds an app's folder and its containers, and answers the
 * commands of a switch: the folder commands, the listing and the changes of the
 * folder's files, and `docker ps`, `inspect`, `logs`, `rm` and `stop`, over ssh
 * and sftp or, with `onHost`, on the host itself. It starts nothing and sleeps
 * for no time.
 *
 * @param options - What is on the host before the test begins.
 * @returns The host. A command it does not know is rejected and listed in
 * `unscripted`.
 */
export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const files = new Map(Object.entries({
    '.env': `APP_ID=${APP}\nREGISTRY=registry.example.com\n`,
    'compose.override.yaml': 'services: {}\n',
    ...options.files,
  }));
  const hooks = new Set(options.hooks);
  const held: Held[] = [];
  const behaviours = new Map<string, Behaviour[]>();
  const failures: (Failure & { times: number })[] = [];
  const moments: Moment[] = [];
  const unscripted: Command[] = [];
  const onHost = options.onHost === true;
  let now = 0;
  let created = 0;
  /** Whether `mkdir` made `deploy-logs`, which is there with a file in it too. */
  let madeLogs = false;

  function create(project: string, labels: Held['labels'], life: Life): Held {
    created += 1;
    const container = { id: created.toString(16).padStart(64, '0'), project, labels, life };
    held.push(container);
    return container;
  }

  for (const seed of options.containers ?? []) {
    const { role, slot, deploy = SEEDED_DEPLOY } = seed;
    create(`${APP}-${slot}`, {
      'open-tomato.app': APP,
      'open-tomato.role': role,
      'open-tomato.slot': slot,
      'open-tomato.instance': `${APP}-${role}-${slot}00000`,
      'open-tomato.deploy': deploy,
    }, seededLife(seed));
  }

  function asSeen({ id, labels, life }: Held): FakeContainer {
    const { state, health, restarts } = life.read(now);
    const label = (name: string) => labels[`open-tomato.${name}`] ?? '';
    return {
      id,
      app: label('app'),
      role: label('role'),
      slot: label('slot') as Slot,
      instance: label('instance'),
      deploy: label('deploy'),
      state,
      health,
      restarts,
    };
  }

  const containers = () => held.map(asSeen);

  function refuse(command: Command): never {
    unscripted.push(command);
    throw new Error(`unscripted command: ${[command.program, ...command.args].join(' ')}`);
  }

  /** The answer of the failure that holds for this step, if one does. */
  function failed(step: Step, name = ''): Partial<CommandResult> | undefined {
    const failure = failures.find((each) => each.step === step && each.times > 0 && (each.name === undefined
      || (typeof each.name === 'string'
        ? each.name === name
        : name.search(each.name) !== -1)));
    if (!failure) return undefined;
    failure.times -= 1;
    return failure.answer ?? error(`fake host: ${step} was made to fail`);
  }

  function nextBehaviour(role: string): Behaviour {
    const queue = behaviours.get(role) ?? [];
    return (queue.length > 1
      ? queue.shift()
      : queue[0]) ?? DEFAULT_BEHAVIOUR;
  }

  /** Why Compose cannot run on `compose.next.yaml` and the override, if it cannot. */
  function composeProblem(): Partial<CommandResult> | undefined {
    const missing = ['compose.next.yaml', 'compose.override.yaml'].find((name) => !files.has(name));
    return missing === undefined
      ? undefined
      : error(`open ${FAKE_FOLDER}/${missing}: no such file or directory`);
  }

  /** The containers a service has already, up to its scale. Those made from another file are removed, as Compose does to replace them. */
  function keep(project: string, { name, labels }: Service, scale: number): readonly Held[] {
    const own = held.filter((each) => each.project === project && each.labels['open-tomato.role'] === name);
    const fits = (each: Held) => Object.entries(labels).every(([label, value]) => each.labels[label] === value);
    for (const each of own.filter((one) => !fits(one))) held.splice(held.indexOf(each), 1);
    return own.filter(fits).slice(0, scale);
  }

  /**
   * What `up -d` does: creates the containers the project lacks, up to each service's scale in the override, or
   * has from another file, and starts those that do not run.
   */
  function up(): Partial<CommandResult> {
    const problem = composeProblem();
    if (problem) return problem;

    const variables = { APP_ID: APP, ...variablesOf(files.get('.env') ?? '') };
    const { project, services } = readCompose(files.get('compose.next.yaml') ?? '', variables);
    if (services.length === 0) return error('no service selected');
    const scales = readScales(files.get('compose.override.yaml') ?? '');
    const started = services.flatMap((service) => {
      const { name, labels } = service;
      const scale = scales[name] ?? 1;
      const kept = keep(project, service, scale);
      const made = Array.from({ length: scale - kept.length }, () => create(project, labels, scriptedLife(nextBehaviour(name))));
      return [...kept, ...made].map((container) => ({ name, container }));
    });

    const serve = started.find(({ name }) => name === 'serve');
    if (options.upNeedsHealthyServe && serve && !serve.container.life.getsHealthy) {
      serve.container.life.start(now);
      return error(`dependency failed to start: container ${project}-serve-1 is unhealthy`);
    }
    for (const { container } of started) container.life.start(now);
    return {};
  }

  function cat(name: string): Partial<CommandResult> {
    const text = files.get(name);
    return text === undefined
      ? error(`cat: ${name}: No such file or directory`)
      : { stdout: text };
  }

  /** What a hook that is not there gets on the host itself: from the runner, and from the `env` that starts one. */
  const notFound = {
    'pre-switch': './hooks/pre-switch: could not be started (ENOENT)',
    start: 'env: \'./hooks/start\': No such file or directory',
  } as const;

  function hook(name: keyof typeof notFound, work: () => Partial<CommandResult> = () => ({})): Partial<CommandResult> {
    if (hooks.has(name)) return work();
    return error(onHost
      ? notFound[name]
      : `sh: ./hooks/${name}: not found`, 127);
  }

  const folderCommands: Readonly<Record<FolderCommand, () => Partial<CommandResult>>> = {
    composeFile: () => cat('compose.yaml'),
    previousComposeFile: () => cat('compose.previous.yaml'),
    preSwitchHook: () => hook('pre-switch'),
    pull: () => composeProblem() ?? {},
    up,
    startHook: () => hook('start', up),
  };

  const hasLogs = () => madeLogs || [...files.keys()].some((name) => name.startsWith('deploy-logs/'));

  /** The mode and the name of each entry of the app's folder or of its `hooks`, `.` and `..` first. */
  function entriesOf(path: string): readonly (readonly [string, string])[] | undefined {
    const inHooks = path !== FAKE_FOLDER;
    const hasHooks = options.hooks !== undefined || hooks.size > 0;
    if (inHooks && !hasHooks) return undefined;

    const folders = inHooks
      ? []
      : [
        'data',
        ...(hasHooks
          ? ['hooks']
          : []),
        ...(hasLogs()
          ? ['deploy-logs']
          : []),
      ];
    const plain = inHooks
      ? [...hooks]
      : [...files.keys()].filter((name) => !name.includes('/'));
    const mode = inHooks
      ? '-rwxr-xr-x'
      : '-rw-------';
    return [
      ...['.', '..', ...folders].map((name) => ['drwxr-xr-x', name] as const),
      ...plain.map((name) => [mode, name] as const),
    ];
  }

  /** What sftp prints: its command, then each entry with its whole path. */
  function sftpListing(path: string): Partial<CommandResult> {
    const entries = entriesOf(path);
    if (!entries) return error(`Can't ls: "${path}" not found`);
    const lines = entries.map(([mode, name]) => `${mode}    ? 1000     1000         4096 Nov 16 14:35 ${path}/${name}`);
    return { stdout: [`sftp> ls -lan ${path}`, ...lines, ''].join('\n') };
  }

  /** What `ls` prints in the C locale: the total, then each entry with its bare name, sorted by it. */
  function lsListing(path: string): Partial<CommandResult> {
    const entries = entriesOf(path);
    if (!entries) return error(`ls: cannot access '${path}/': No such file or directory`, 2);
    const lines = [...entries]
      .sort(([, one], [, other]) => (one < other
        ? -1
        : 1))
      .map(([mode, name]) => `${mode} 1 1000 1000 4096 Nov 16 14:35 ${name}`);
    return { stdout: [`total ${entries.length * 4}`, ...lines, ''].join('\n') };
  }

  /** What `cp`, `mv` or `rm` says about a file that is not there, and sftp about its line. */
  function missingFile(line: Exclude<BatchLine, { step: 'list' }>): Partial<CommandResult> {
    const inFolder = `${FAKE_FOLDER}/${line.name}`;
    if (line.step === 'upload') {
      return error(onHost
        ? `cp: cannot stat '${line.localPath}': No such file or directory`
        : 'stat of the local file: No such file or directory');
    }
    if (!onHost) return error(`${line.step} "${line.name}": No such file or directory`);
    return error(line.step === 'rename'
      ? `mv: cannot stat '${inFolder}': No such file or directory`
      : `rm: cannot remove '${inFolder}': No such file or directory`);
  }

  function carryOut(line: BatchLine): Partial<CommandResult> {
    if (line.step === 'list') {
      return onHost
        ? lsListing(line.name)
        : sftpListing(line.name);
    }
    if (line.step === 'upload') {
      // sftp has made the folder of the logs on the way; `cp` has not.
      if (onHost && line.name.startsWith('deploy-logs/') && !hasLogs()) {
        return error(`cp: cannot create regular file '${FAKE_FOLDER}/${line.name}': No such file or directory`);
      }
      try {
        files.set(line.name, readFileSync(line.localPath, 'utf8'));
        return {};
      } catch {
        return missingFile(line);
      }
    }
    const text = files.get(line.name);
    if (text === undefined) return missingFile(line);
    files.delete(line.name);
    if (line.step === 'rename') files.set(line.to, text);
    return {};
  }

  /** Carries out a batch up to the first line that fails. */
  function sftp(command: Command): Partial<CommandResult> {
    const lines = readBatch(command.stdin ?? '', FAKE_FOLDER) ?? refuse(command);
    let stdout = '';
    for (const line of lines) {
      const result = failed(line.step, line.name) ?? carryOut(line);
      stdout += result.stdout ?? '';
      if (result.exitCode) return { ...result, stdout };
    }
    return { stdout };
  }

  /** `ls`, `cp`, `mkdir`, `mv` and `rm` on the host itself, each the work of one line of a batch. */
  function onFiles(command: Command): Partial<CommandResult> {
    const work = readFileCommand(command, FAKE_FOLDER) ?? refuse(command);
    if (work.step !== 'makeLogs') return failed(work.step, work.name) ?? carryOut(work);
    madeLogs = true;
    return {};
  }

  const gone = (id: string) => `Error response from daemon: No such container: ${id}`;
  const find = (id: string) => held.find((each) => each.id === id);

  function ps(command: Command, args: readonly string[]): Partial<CommandResult> {
    const [all, noTrunc, filterFlag, filter = '', formatFlag, format = ''] = args;
    const [, key = '', value] = /^label=([\w.-]+)=(.*)$/.exec(filter) ?? [];
    const known = args.length === 6
      && all === '--all'
      && noTrunc === '--no-trunc'
      && filterFlag === '--filter'
      && formatFlag === '--format'
      && key !== ''
      && !format.replace(PS_PARTS, '').includes('{{');
    if (!known) refuse(command);

    // Docker lists the newest first.
    const lines = held.filter(({ labels }) => labels[key] === value).reverse()
      .map((each) => `${format.replace(PS_PARTS, (part) => formatted(part, each, each.life.read(now)))}\n`);
    return failed('ps') ?? { stdout: lines.join('') };
  }

  function inspect(command: Command, args: readonly string[]): Partial<CommandResult> {
    const [typeFlag, type, formatFlag, format = '', ...ids] = args;
    const known = typeFlag === '--type'
      && type === 'container'
      && formatFlag === '--format'
      && !format.replace(INSPECT_PARTS, '').includes('{{')
      && ids.length > 0
      && ids.every((id) => CONTAINER_ID.test(id));
    if (!known) refuse(command);

    const failure = failed('inspect');
    if (failure) return failure;
    const stdout = ids.map(find).filter((each) => each !== undefined)
      .map((each) => `${format.replace(INSPECT_PARTS, (part) => formatted(part, each, each.life.read(now)))}\n`)
      .join('');
    const missing = ids.filter((id) => !find(id));
    return missing.length === 0
      ? { stdout }
      : { ...error(missing.map(gone).join('\n')), stdout };
  }

  function logs({ id, labels, life }: Held): Partial<CommandResult> {
    const instance = labels['open-tomato.instance'] ?? id;
    const { startedAt, exits } = life.read(now);
    return {
      stdout: startedAt === undefined
        ? ''
        : `${logTime(startedAt)} ${instance} starts with password ${LOG_SECRET}\n`,
      stderr: exits.map((at) => `${logTime(at)} ${instance} exited with 1\n`).join(''),
    };
  }

  /** `logs`, `rm` and `stop`, which take IDs after at most one fixed flag. */
  function onContainers(command: Command, subcommand: 'logs' | 'rm' | 'stop', args: readonly string[]): Partial<CommandResult> {
    const flag = { logs: '--timestamps', rm: '--force', stop: undefined }[subcommand];
    const ids = flag === undefined
      ? args
      : args.slice(1);
    const known = (flag === undefined || args[0] === flag)
      && ids.length > 0
      && (subcommand !== 'logs' || ids.length === 1)
      && ids.every((id) => CONTAINER_ID.test(id));
    if (!known) refuse(command);

    const failure = failed(subcommand);
    if (failure) return failure;
    const missing = ids.filter((id) => !find(id));
    if (subcommand === 'logs') {
      const container = find(ids[0] ?? '');
      return container
        ? logs(container)
        : error(missing.map(gone).join('\n'));
    }
    if (subcommand === 'rm') {
      for (const id of ids) {
        const at = held.findIndex((each) => each.id === id);
        if (at !== -1) held.splice(at, 1);
      }
      return {};
    }
    for (const id of ids) find(id)?.life.stop(now);
    return missing.length === 0
      ? {}
      : error(missing.map(gone).join('\n'));
  }

  const { DOCKER_HOST } = dockerCommand([], { sshHost: FAKE_SSH_HOST }).env ?? {};
  /** The variables a `docker` command on the host removes, so that no other daemon or builder answers it. */
  const REMOVED = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'BUILDX_BUILDER'];

  /** Whether a `docker` command is for the Docker of this host, in the shape of its mode. */
  function forThisHost({ env = {} }: Command): boolean {
    return onHost
      ? REMOVED.every((name) => name in env && env[name] === undefined)
      : env['DOCKER_HOST'] === DOCKER_HOST;
  }

  function docker(command: Command): Partial<CommandResult> {
    const [subcommand, ...args] = command.args;
    if (!forThisHost(command)) refuse(command);
    if (subcommand === 'ps') return ps(command, args);
    if (subcommand === 'inspect') return inspect(command, args);
    return subcommand === 'logs' || subcommand === 'rm' || subcommand === 'stop'
      ? onContainers(command, subcommand, args)
      : refuse(command);
  }

  /** Records what runs once `work` has done what the command asks. */
  function recorded(work: (command: Command) => Partial<CommandResult>) {
    return (command: Command) => {
      const result = work(command);
      moments.push({ command, at: now, running: containers().filter(({ state }) => state === 'running') });
      return result;
    };
  }

  const names = Object.keys(FOLDER_COMMANDS) as FolderCommand[];

  /** Answers a folder command, which on the host itself has to run in the app's folder. */
  function inFolder(name: FolderCommand): (command: Command) => Partial<CommandResult> {
    return recorded((command) => {
      if (onHost && command.cwd !== FAKE_FOLDER) refuse(command);
      return failed(name) ?? folderCommands[name]();
    });
  }

  const folderAndFiles: readonly ScriptedAnswer[] = onHost
    ? [
      ...names.map((name) => ({ when: exactly(hostFolderCommand(undefined, FAKE_FOLDER, name)), answer: inFolder(name) })),
      { when: /^(?:ls|cp|mkdir|mv|rm) /, answer: recorded(onFiles) },
    ]
    : [
      ...names.map((name) => ({ when: exactly(sshFolderCommand(FAKE_SSH_HOST, FAKE_FOLDER, name)), answer: inFolder(name) })),
      { when: exactly(sftpListCommand(FAKE_SSH_HOST, FAKE_FOLDER)), answer: recorded(sftp) },
    ];
  const script: readonly ScriptedAnswer[] = [
    ...folderAndFiles,
    { when: /^docker (?:ps|inspect|logs|rm|stop)(?: |$)/, answer: recorded(docker) },
  ];
  const { run, calls, streamed } = createFakeRunner([...script, { when: /(?:)/, answer: refuse }]);

  return {
    run,
    calls,
    streamed,
    unscripted,
    script,
    files,
    hooks,
    moments,
    containers,
    wait: async (ms) => {
      now += ms;
    },
    now: () => now,
    behave: (role, ...each) => {
      behaviours.set(role, [...each]);
    },
    fail: (failure) => {
      failures.push({ ...failure, times: failure.times ?? Infinity });
    },
  };
}

/** The slots whose `serve` and `mcp` containers both run and are healthy. */
export function healthySlots(
  containers: readonly Pick<FakeContainer, 'role' | 'slot' | 'state' | 'health'>[],
): readonly Slot[] {
  return (['a', 'b'] as const).filter((slot) => ['serve', 'mcp'].every((role) => containers.some((each) => each.slot === slot
    && each.role === role
    && each.state === 'running'
    && each.health === 'healthy')));
}
