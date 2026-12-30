import type { FakeRunner, ScriptedAnswer } from './fake-runner.js';
import type { FolderCommand } from '../src/commands.js';
import type { Slot } from '../src/host-file.js';
import type { Command, CommandResult } from '../src/runner.js';
import type { ContainerHealth, ContainerState } from '../src/switch/containers.js';

import { readFileSync } from 'node:fs';

import { dockerCommand, FOLDER_COMMANDS, sftpListCommand, sshFolderCommand } from '../src/commands.js';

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
 * `docker` command.
 */
export type Step = FolderCommand | 'list' | 'upload' | 'rename' | 'remove' | 'ps' | 'inspect' | 'logs' | 'rm' | 'stop';

/** A step that does nothing and ends badly. */
export interface Failure {
  readonly step: Step;
  /**
   * For a line of a batch, the one it holds for: the path `list` lists, the name
   * `upload` gives, the name `rename` renames or `remove` removes.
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

/** The variables of a `.env` file, which Compose reads from the project's folder. */
function variablesOf(env: string): Readonly<Record<string, string>> {
  return Object.fromEntries(Array.from(env.matchAll(/^([A-Za-z_]\w*)=(.*)$/gm), ([, name, value]) => [name, value]));
}

interface Service {
  readonly name: string;
  readonly labels: Record<string, string>;
}

/** Reads the project's name and each service's labels from a filled template. */
function readCompose(text: string, variables: Readonly<Record<string, string>>) {
  const value = (raw: string) => raw
    .replace(/^(["'])(.*)\1$/, '$2')
    .replace(/\$\{(\w+)\}/g, (_, name: string) => variables[name] ?? '');
  const services: Service[] = [];
  let project = '';
  let inServices = false;

  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) inServices = /^services:\s*$/.test(line);
    project = value(/^name:\s*(\S+)/.exec(line)?.[1] ?? project);
    if (!inServices) continue;

    const service = /^ {2}([\w-]+):\s*$/.exec(line)?.[1];
    if (service) services.push({ name: service, labels: {} });
    const [, label, raw = ''] = /^\s+(open-tomato\.\w+):\s*(.*?)\s*$/.exec(line) ?? [];
    const current = services.at(-1);
    if (label && current) current.labels[label] = value(raw);
  }
  return { project, services };
}

/** How many containers the override asks of each service, as in `serve:` with `scale: 2` under it. */
function readScales(text: string): Readonly<Record<string, number>> {
  const scales: Record<string, number> = {};
  let service: string | undefined;
  for (const line of text.split('\n')) {
    service = /^ {2}([\w-]+):\s*$/.exec(line)?.[1] ?? service;
    const scale = /^ {4}scale:\s*(\d+)\s*$/.exec(line)?.[1];
    if (service && scale) scales[service] = Number(scale);
  }
  return scales;
}

/** A line of an sftp batch the host can carry out. */
type BatchLine =
  | { readonly step: 'list'; readonly name: string }
  | { readonly step: 'upload'; readonly name: string; readonly localPath: string }
  | { readonly step: 'rename'; readonly name: string; readonly to: string }
  | { readonly step: 'remove'; readonly name: string };

/** A name in the app's folder or in its `deploy-logs`. */
const FILE_NAME = /^(?:deploy-logs\/)?(?!\.\.?$)[\w.-]+$/;

function readLine(line: string): BatchLine | undefined {
  const listed = /^ls -lan (\S+)$/.exec(line)?.[1];
  if (listed === FAKE_FOLDER || listed === `${FAKE_FOLDER}/hooks`) return { step: 'list', name: listed };

  const [, quoted, target = ''] = /^put "((?:[^"\\]|\\.)*)" (\S+)$/.exec(line) ?? [];
  if (quoted !== undefined && FILE_NAME.test(target)) {
    return { step: 'upload', name: target, localPath: quoted.replace(/\\(.)/g, '$1') };
  }
  const [, from = '', to = ''] = /^rename (\S+) (\S+)$/.exec(line) ?? [];
  if (FILE_NAME.test(from) && FILE_NAME.test(to)) return { step: 'rename', name: from, to };

  const removed = /^rm (\S+)$/.exec(line)?.[1] ?? '';
  return FILE_NAME.test(removed)
    ? { step: 'remove', name: removed }
    : undefined;
}

/** The lines of a batch, or `undefined` when the host does not know one of them. */
function readBatch(stdin: string): readonly BatchLine[] | undefined {
  const lines: BatchLine[] = [];
  let inFolder = false;
  for (const text of stdin.split('\n').filter((each) => each !== '')) {
    if (text === `cd ${FAKE_FOLDER}`) inFolder = true;
    else if (text !== '-mkdir deploy-logs' || !inFolder) {
      const line = readLine(text);
      // A line that changes something names it from the app's folder.
      if (!line || (line.step !== 'list' && !inFolder)) return undefined;
      lines.push(line);
    }
  }
  return lines;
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
 * commands of a switch: the folder commands over ssh, the sftp batches, and
 * `docker ps`, `inspect`, `logs`, `rm` and `stop`. It starts nothing and
 * sleeps for no time.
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
  let now = 0;
  let created = 0;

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

  function hook(name: string, work: () => Partial<CommandResult> = () => ({})): Partial<CommandResult> {
    return hooks.has(name)
      ? work()
      : error(`sh: ./hooks/${name}: not found`, 127);
  }

  const folderCommands: Readonly<Record<FolderCommand, () => Partial<CommandResult>>> = {
    composeFile: () => cat('compose.yaml'),
    previousComposeFile: () => cat('compose.previous.yaml'),
    preSwitchHook: () => hook('pre-switch'),
    pull: () => composeProblem() ?? {},
    up,
    startHook: () => hook('start', up),
  };

  function listing(path: string): Partial<CommandResult> {
    const inHooks = path !== FAKE_FOLDER;
    const hasHooks = options.hooks !== undefined || hooks.size > 0;
    if (inHooks && !hasHooks) return error(`Can't ls: "${path}" not found`);

    const names = [...files.keys()];
    const folders = inHooks
      ? []
      : [
        'data',
        ...(hasHooks
          ? ['hooks']
          : []),
        ...(names.some((name) => name.startsWith('deploy-logs/'))
          ? ['deploy-logs']
          : []),
      ];
    const plain = inHooks
      ? [...hooks]
      : names.filter((name) => !name.includes('/'));
    const mode = inHooks
      ? '-rwxr-xr-x'
      : '-rw-------';
    const entries = [
      ...['.', '..', ...folders].map((name) => ['drwxr-xr-x', name]),
      ...plain.map((name) => [mode, name]),
    ];
    const lines = entries.map(([permissions, name]) => `${permissions}    ? 1000     1000         4096 Nov 16 14:35 ${path}/${name}`);
    return { stdout: [`sftp> ls -lan ${path}`, ...lines, ''].join('\n') };
  }

  function carryOut(line: BatchLine): Partial<CommandResult> {
    if (line.step === 'list') return listing(line.name);
    if (line.step === 'upload') {
      try {
        files.set(line.name, readFileSync(line.localPath, 'utf8'));
        return {};
      } catch {
        return error('stat of the local file: No such file or directory');
      }
    }
    const text = files.get(line.name);
    if (text === undefined) return error(`${line.step} "${line.name}": No such file or directory`);
    files.delete(line.name);
    if (line.step === 'rename') files.set(line.to, text);
    return {};
  }

  /** Carries out a batch up to the first line that fails. */
  function sftp(command: Command): Partial<CommandResult> {
    const lines = readBatch(command.stdin ?? '') ?? refuse(command);
    let stdout = '';
    for (const line of lines) {
      const result = failed(line.step, line.name) ?? carryOut(line);
      stdout += result.stdout ?? '';
      if (result.exitCode) return { ...result, stdout };
    }
    return { stdout };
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

  function docker(command: Command): Partial<CommandResult> {
    const [subcommand, ...args] = command.args;
    if (command.env?.['DOCKER_HOST'] !== DOCKER_HOST) refuse(command);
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

  const script: readonly ScriptedAnswer[] = [
    ...(Object.keys(FOLDER_COMMANDS) as FolderCommand[]).map((name) => ({
      when: exactly(sshFolderCommand(FAKE_SSH_HOST, FAKE_FOLDER, name)),
      answer: recorded(() => failed(name) ?? folderCommands[name]()),
    })),
    { when: exactly(sftpListCommand(FAKE_SSH_HOST, FAKE_FOLDER)), answer: recorded(sftp) },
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
