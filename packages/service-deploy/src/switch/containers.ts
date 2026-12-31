import type { HostAlias } from '../host-commands.js';
import type { Slot } from '../host-file.js';
import type { Runner } from '../runner.js';

import { ask, unanswered } from '../checks/reply.js';
import { QUICK_TIMEOUT_MS } from '../commands.js';
import { hostDockerCommand } from '../host-commands.js';
import { APP_ID_PATTERN } from '../input.js';

/** The time limit of {@link stopContainers}: 120 seconds. */
export const STOP_TIMEOUT_MS = 120_000;

const STATES = ['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'] as const;
const HEALTHS = ['none', 'starting', 'healthy', 'unhealthy'] as const;

/** What Docker says a container is doing. */
export type ContainerState = typeof STATES[number];

/** What a container's health check says; `none` when it has no check. */
export type ContainerHealth = typeof HEALTHS[number];

/** Whose containers to list: every one of an app, or those of one deploy. Used as given, so checked by the caller. */
export type ContainerOwner = { readonly app: string } | { readonly deploy: string };

/** A container as {@link listContainers} finds it, each value checked. */
export interface ListedContainer {
  /** The whole ID, 64 characters long. */
  readonly id: string;
  readonly state: ContainerState;
  /** The app its label names: Compose takes it from the host's `.env`, so it can be another than the deploy's. */
  readonly app: string;
  /** The service it runs, such as `serve`. */
  readonly role: string;
  readonly slot: Slot;
  /** The instance's name, one plain segment of a path. */
  readonly instance: string;
  /** The ID of the deploy that started it. */
  readonly deploy: string;
}

/** How a container is doing, each value checked. */
export interface ContainerCondition {
  readonly id: string;
  readonly state: ContainerState;
  readonly health: ContainerHealth;
  /** How often Docker's restart policy has started it again. */
  readonly restarts: number;
}

/**
 * What Docker on the host answered, or why there is no answer to use:
 * `unreachable` when the host said nothing, `failed` when Docker there said no,
 * and `unusable` when its answer does not read as one. A reason quotes no output.
 */
export type DockerAnswer<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly kind: 'unreachable' | 'failed' | 'unusable'; readonly reason: string };

const SEPARATOR = '|';
const LIST_FORMAT = [
  '{{.ID}}',
  '{{.State}}',
  ...['app', 'role', 'slot', 'instance', 'deploy'].map((name) => `{{.Label "open-tomato.${name}"}}`),
].join(SEPARATOR);
const INSPECT_FORMAT = [
  '{{.ID}}',
  '{{.State.Status}}',
  '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',
  '{{.RestartCount}}',
].join(SEPARATOR);

const CONTAINER_ID = /^[0-9a-f]{64}$/;
const ROLE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Room for `<app>-<role>-<suffix>`, with 63 characters for the first two and 6 for the last. */
const INSTANCE = /^[a-z0-9](?:[a-z0-9-]{0,132}[a-z0-9])?$/;
const SLOT = /^[ab]$/;
const DEPLOY = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?-\d{8}-\d{6}$/;
const RESTARTS = /^\d{1,9}$/;

/** The time Docker puts before a line of a log: UTC, always with nine decimals, so two compare as text. */
const LOG_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z(?= |$)/;

function unusable(reason: string): DockerAnswer<never> {
  return { ok: false, kind: 'unusable', reason };
}

/** `text` as one of `known`, or `undefined`. */
function oneOf<Known extends string>(known: readonly Known[], text: string): Known | undefined {
  return known.find((each) => each === text);
}

/** Runs one `docker` command on the host, and gives both its outputs when it ends with 0. */
async function askDocker(
  run: Runner,
  sshHost: HostAlias,
  args: readonly string[],
  timeoutMs: number,
): Promise<DockerAnswer<{ readonly stdout: string; readonly stderr: string }>> {
  const reply = await ask(run, hostDockerCommand(sshHost, args, { timeoutMs }));
  const reason = unanswered(reply);
  if (reason) return { ok: false, kind: 'unreachable', reason };

  const { exitCode, stdout, stderr } = reply.result;
  return exitCode === 0
    ? { ok: true, value: { stdout, stderr } }
    : { ok: false, kind: 'failed', reason: 'Docker on the host refused or could not do it' };
}

/** Reads one entry from each line of `stdout`, or gives `undefined` when a line does not read as one. */
function readLines<Entry>(stdout: string, read: (fields: readonly string[]) => Entry | undefined): readonly Entry[] | undefined {
  const lines = stdout.split('\n').filter((line) => line !== '');
  const entries = lines.map((line) => read(line.split(SEPARATOR))).filter((entry) => entry !== undefined);
  return entries.length === lines.length
    ? entries
    : undefined;
}

function readListed(fields: readonly string[]): ListedContainer | undefined {
  const [id = '', status = '', app = '', role = '', slot = '', instance = '', deploy = ''] = fields;
  const state = oneOf(STATES, status);
  const fits = fields.length === 7
    && CONTAINER_ID.test(id)
    && APP_ID_PATTERN.test(app)
    && ROLE.test(role)
    && SLOT.test(slot)
    && INSTANCE.test(instance)
    && DEPLOY.test(deploy);
  return fits && state
    ? { id, state, app, role, slot: slot as Slot, instance, deploy }
    : undefined;
}

function readCondition(fields: readonly string[]): ContainerCondition | undefined {
  const [id = '', status = '', check = '', restarts = ''] = fields;
  const state = oneOf(STATES, status);
  const health = oneOf(HEALTHS, check);
  return fields.length === 4 && CONTAINER_ID.test(id) && state && health && RESTARTS.test(restarts)
    ? { id, state, health, restarts: Number(restarts) }
    : undefined;
}

/**
 * Lists containers by their label, stopped ones included.
 *
 * @param run - Runs the command.
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param owner - The app or the deploy they belong to.
 * @returns The containers, none being an answer too. One container that does not
 * read as a deploy's makes the whole answer `unusable`.
 */
export async function listContainers(
  run: Runner,
  sshHost: HostAlias,
  owner: ContainerOwner,
): Promise<DockerAnswer<readonly ListedContainer[]>> {
  const label = 'app' in owner
    ? `open-tomato.app=${owner.app}`
    : `open-tomato.deploy=${owner.deploy}`;
  const args = ['ps', '--all', '--no-trunc', '--filter', `label=${label}`, '--format', LIST_FORMAT];
  const answer = await askDocker(run, sshHost, args, QUICK_TIMEOUT_MS);
  if (!answer.ok) return answer;

  const value = readLines(answer.value.stdout, readListed);
  return value
    ? { ok: true, value }
    : unusable('a container on the host has an ID, a state or an open-tomato label that no deploy gives it');
}

/**
 * Reads how containers are doing, all with one command.
 *
 * @param run - Runs the command. It is not called without an ID.
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param ids - The IDs, from {@link listContainers}.
 * @returns One condition for each ID, in Docker's order. It is `failed` when one
 * of the containers is gone.
 */
export async function inspectContainers(
  run: Runner,
  sshHost: HostAlias,
  ids: readonly string[],
): Promise<DockerAnswer<readonly ContainerCondition[]>> {
  if (ids.length === 0) return { ok: true, value: [] };
  const args = ['inspect', '--type', 'container', '--format', INSPECT_FORMAT, ...ids];
  const answer = await askDocker(run, sshHost, args, QUICK_TIMEOUT_MS);
  if (!answer.ok) return answer;

  const value = readLines(answer.value.stdout, readCondition);
  return value?.length === ids.length && ids.every((id) => value.some((each) => each.id === id))
    ? { ok: true, value }
    : unusable('what Docker on the host says about the containers cannot be read');
}

/** A line of a log, with the lines without a time that follow it. */
interface LogEntry {
  readonly time: string;
  readonly text: string;
}

function readLog(output: string): readonly LogEntry[] {
  const entries: { time: string; lines: string[] }[] = [];
  const lines = output.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const time = LOG_TIME.exec(line)?.[0];
    const last = entries.at(-1);
    if (time === undefined && last) last.lines.push(line);
    else entries.push({ time: time ?? '', lines: [line] });
  }
  return entries.map((entry) => ({ time: entry.time, text: entry.lines.map((line) => `${line}\n`).join('') }));
}

/** Merges two logs by time. Neither is sorted, so each keeps its own order. */
function mergeLogs(stdout: string, stderr: string): string {
  const out = readLog(stdout);
  const err = readLog(stderr);
  const merged: string[] = [];
  let taken = 0;
  for (const entry of out) {
    for (let next = err[taken]; next && next.time < entry.time; next = err[taken]) {
      merged.push(next.text);
      taken += 1;
    }
    merged.push(entry.text);
  }
  return [...merged, ...err.slice(taken).map(({ text }) => text)].join('');
}

/**
 * Reads what a container printed.
 *
 * @param run - Runs the command. Its result keeps the end of each output only.
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param id - The container's ID, from {@link listContainers}.
 * @returns stdout and stderr as one text in the order of time, each line opening
 * with its time. It can hold a secret: put it in no finding, and print it nowhere.
 */
export async function readContainerLog(run: Runner, sshHost: HostAlias, id: string): Promise<DockerAnswer<string>> {
  const answer = await askDocker(run, sshHost, ['logs', '--timestamps', id], QUICK_TIMEOUT_MS);
  return answer.ok
    ? { ok: true, value: mergeLogs(answer.value.stdout, answer.value.stderr) }
    : answer;
}

/** Runs a command that changes the containers `ids`, or none when there are none. */
async function change(
  run: Runner,
  sshHost: HostAlias,
  args: readonly string[],
  ids: readonly string[],
  timeoutMs: number,
): Promise<DockerAnswer<undefined>> {
  if (ids.length === 0) return { ok: true, value: undefined };
  const answer = await askDocker(run, sshHost, [...args, ...ids], timeoutMs);
  return answer.ok
    ? { ok: true, value: undefined }
    : answer;
}

/**
 * Removes containers, running ones included, with no time to finish.
 *
 * @param run - Runs the command. It is not called without an ID.
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param ids - The IDs, from {@link listContainers}.
 * @returns No value. After a failure some of them may be gone.
 */
export function removeContainers(run: Runner, sshHost: HostAlias, ids: readonly string[]): Promise<DockerAnswer<undefined>> {
  return change(run, sshHost, ['rm', '--force'], ids, QUICK_TIMEOUT_MS);
}

/**
 * Stops containers with one command. Each gets its own grace period, which is
 * the `stop_grace_period` of its Compose file.
 *
 * @param run - Runs the command. It is not called without an ID.
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param ids - The IDs, from {@link listContainers}.
 * @returns No value. After a failure some of them may have stopped.
 */
export function stopContainers(run: Runner, sshHost: HostAlias, ids: readonly string[]): Promise<DockerAnswer<undefined>> {
  return change(run, sshHost, ['stop'], ids, STOP_TIMEOUT_MS);
}
