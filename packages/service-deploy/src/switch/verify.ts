import type { HostAlias } from '../host-commands.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { ContainerCondition, ContainerHealth, ContainerState, DockerAnswer, ListedContainer } from './containers.js';
import type { FolderInput, Hook } from './folder.js';

import { gap, ok, warning } from '../checks/reply.js';

import { inspectContainers, listContainers, removeContainers } from './containers.js';
import { startSlot } from './stage.js';

/** The time between two polls: 5 seconds. */
export const POLL_INTERVAL_MS = 5000;

/** How many polls the containers get, and get again when one was started again. */
export const MAX_POLLS = 12;

/** With this many restarts by Docker, a container is no longer waited for. */
export const MAX_RESTARTS = 3;

/** What {@link verify} works on. */
export interface VerifyOptions {
  /** Where the app is. It is not checked again. */
  readonly input: FolderInput;
  /** The ID of this deploy. */
  readonly deploy: string;
  /** The end of the instance names, from the stage phase. */
  readonly suffix: string;
  /** The hooks the app's folder has. */
  readonly hooks: readonly Hook[];
  /** Waits for this many milliseconds. */
  readonly wait: (ms: number) => Promise<void>;
}

/** A container that failed the phase, as it was last seen. */
export interface FailedInstance {
  /** The instance's name, such as `orders-serve-k3f9a2`. */
  readonly instance: string;
  /** What is wrong with it, to be read after its name. */
  readonly why: string;
  /** Like the two below, absent when no container was seen. */
  readonly state?: ContainerState;
  readonly health?: ContainerHealth;
  /** How often Docker has started it again. */
  readonly restarts?: number;
}

/** How the phase ended. */
export interface VerifyResult {
  /** Whether the new version is healthy. If not, `finding` is a gap. */
  readonly ok: boolean;
  /** The instances that failed; empty when the phase passed, or ended in an unexpected error. */
  readonly failed: readonly FailedInstance[];
  /** What the phase saw: a warning when a container had to be started again. */
  readonly finding: Finding;
}

/** A container of this deploy and how it is doing. */
type Seen = ListedContainer & ContainerCondition;

type Unanswered = Extract<DockerAnswer<never>, { readonly ok: false }>;

/** A failed instance and what the operator does about it. */
interface Failure {
  readonly failed: FailedInstance;
  readonly fix: string;
}

const NAME = 'verify';
/** The services a version has to run. */
const ROLES = ['serve', 'mcp'] as const;

/**
 * Names the instances a version has to run.
 *
 * @param appId - The app's ID.
 * @param suffix - The end of the names, from the stage phase.
 * @returns The names, such as `orders-serve-k3f9a2`, `serve` first.
 */
export function instancesOf(appId: string, suffix: string): readonly string[] {
  return ROLES.map((role) => `${appId}-${role}-${suffix}`);
}

function folderOf({ root, appId }: FolderInput): string {
  return `${root}/${appId}`;
}

function isHealthy({ state, health }: Seen): boolean {
  return state === 'running' && health === 'healthy';
}

/** Lists the containers of this deploy and reads how they are doing. */
async function look(run: Runner, sshHost: HostAlias, deploy: string): Promise<DockerAnswer<readonly Seen[]>> {
  const listed = await listContainers(run, sshHost, { deploy });
  if (!listed.ok) return listed;

  const conditions = await inspectContainers(run, sshHost, listed.value.map(({ id }) => id));
  if (!conditions.ok) return conditions;
  const value = conditions.value.flatMap((condition) => listed.value
    .filter(({ id }) => id === condition.id)
    .map((container) => ({ ...container, ...condition })));
  return { ok: true, value };
}

function failure({ instance, state, health, restarts }: Seen, why: string, fix: string): Failure {
  return { failed: { instance, why, state, health, restarts }, fix };
}

function logFix({ input }: VerifyOptions): string {
  return `read the log of each instance in ${folderOf(input)}/deploy-logs on the host, and repair what keeps it from answering /health/ready`;
}

/** What is wrong with a container that is not healthy after the last poll. */
function judge(container: Seen, options: VerifyOptions): Failure {
  const { state, health } = container;
  if (state === 'created') {
    return failure(
      container,
      'was never started',
      'look at the other instance first, since Compose starts a service only when those it depends on are healthy',
    );
  }
  if (state !== 'running') return failure(container, `is ${state} and does not run`, logFix(options));
  if (health === 'none') {
    return failure(container, 'has no health check', 'build the app on the base image and keep its health check, which this phase reads');
  }
  return failure(
    container,
    `did not get healthy within ${MAX_POLLS} polls`,
    `${logFix(options)}; if the app is only slow to start, let hooks/start wait until it is healthy`,
  );
}

/** What the operator does when Docker on the host gave no answer to use. */
function unansweredFix({ kind }: Unanswered, { input, deploy }: VerifyOptions): string {
  const list = `"docker ps --all --filter label=open-tomato.deploy=${deploy}"`;
  if (kind === 'unreachable') {
    return input.sshHost === undefined
      ? `run ${list} on the host, as the user that deploys, and repair what keeps it from answering`
      : `run "ssh ${input.sshHost}" on this machine and repair what it reports: it has to log in without a prompt`;
  }
  return kind === 'failed'
    ? `run ${list} on the host and repair what it reports`
    : `look at the labels of what ${list} lists on the host, and make sure that ${folderOf(input)}/.env sets APP_ID=${input.appId}`;
}

/** Every instance that is not healthy after the last poll. */
function judgeAll(seen: readonly Seen[] | undefined, missed: Unanswered | undefined, options: VerifyOptions): readonly Failure[] {
  const { input, suffix } = options;
  return ROLES.flatMap((role) => {
    const instance = `${input.appId}-${role}-${suffix}`;
    if (!seen) {
      const fix = missed
        ? unansweredFix(missed, options)
        : logFix(options);
      return [{ failed: { instance, why: 'has a state that is not known' }, fix }];
    }
    const own = seen.filter((each) => each.role === role);
    return own.length === 0
      ? [{ failed: { instance, why: 'has no container' }, fix: `make sure that the template has a service ${role} and that the start command starts it` }]
      : own.filter((each) => !isHealthy(each)).map((each) => judge(each, options));
  });
}

function describe({ instance, why, state, health, restarts }: FailedInstance): string {
  return state === undefined
    ? `${instance} ${why}`
    : `${instance} ${why} (state ${state}, health ${health}, ${restarts} restarts)`;
}

function failedWith(failures: readonly Failure[], notes: readonly string[] = []): VerifyResult {
  const failed = failures.map((each) => each.failed);
  const detail = [...failed.map(describe), ...notes].join('; ');
  const fix = [...new Set(failures.map((each) => each.fix))].join('; ');
  return { ok: false, failed, finding: gap(NAME, detail, fix) };
}

/** The instance names of `containers`, each once: the containers of a scaled service share one. */
function namesOf(containers: readonly Seen[]): string {
  return [...new Set(containers.map(({ instance }) => instance))].join(' and ');
}

function passedWith(seen: readonly Seen[], again: readonly Seen[], options: VerifyOptions): VerifyResult {
  const healthy = namesOf(ROLES.flatMap((role) => seen.filter((each) => each.role === role)));
  const finding = again.length === 0
    ? ok(NAME, `${healthy} are healthy`)
    : warning(
      NAME,
      `${healthy} are healthy, but only after ${namesOf(again)} had ended ${MAX_RESTARTS} times or more and was removed and started again`,
      `find out what the app misses when it starts: "docker logs" on the host shows the new container, and ${folderOf(options.input)}/.env and compose.override.yaml hold its settings`,
    );
  return { ok: true, failed: [], finding };
}

/** The failures of containers that Compose labelled for another app. */
function foreign(seen: readonly Seen[], { input }: VerifyOptions): readonly Failure[] {
  return seen.filter(({ app }) => app !== input.appId).map((each) => failure(
    each,
    `has the label open-tomato.app=${each.app} and not ${input.appId}`,
    `set APP_ID=${input.appId} in ${folderOf(input)}/.env on the host, and keep "open-tomato.app: \${APP_ID}" in the template; if the host has an app ${each.app}, look whether it still runs, since the start may have gone into its Compose project`,
  ));
}

async function poll(run: Runner, options: VerifyOptions): Promise<VerifyResult> {
  const { input, deploy, hooks, wait } = options;
  const { sshHost } = input;
  /** The containers that were removed and started again. */
  const again: Seen[] = [];
  /** The IDs seen so far, and those of the containers a removal made, which get no fresh start of their own. */
  const known = new Set<string>();
  const made = new Set<string>();
  let startFailed = false;
  /** The last answer of this round, and why the last poll had none. */
  let seen: readonly Seen[] | undefined;
  let missed: Unanswered | undefined;
  /** The containers to remove, kept until the host has done it. */
  let worn: readonly Seen[] = [];

  let left = MAX_POLLS;
  while (left > 0) {
    left -= 1;
    await wait(POLL_INTERVAL_MS);

    if (worn.length === 0) {
      const answer = await look(run, sshHost, deploy);
      missed = answer.ok
        ? undefined
        : answer;
      if (!answer.ok) continue;

      const now = answer.value;
      seen = now;
      // A container first seen after a removal in its service is the one the removal made.
      for (const { id, role } of now) {
        if (!known.has(id) && again.some((each) => each.role === role)) made.add(id);
        known.add(id);
      }
      const others = foreign(now, options);
      if (others.length > 0) return failedWith(others);

      const passed = ROLES.every((role) => {
        const own = now.filter((each) => each.role === role);
        return own.length > 0 && own.every(isHealthy);
      });
      if (passed) return passedWith(now, again, options);

      worn = now.filter(({ role, restarts }) => ROLES.some((each) => each === role) && restarts >= MAX_RESTARTS);
      const twice = worn.filter(({ id }) => made.has(id) || again.some((each) => each.id === id));
      if (twice.length > 0) {
        return failedWith(twice.map((each) => failure(each, 'keeps ending, also after it was removed and started again', logFix(options))));
      }
      if (worn.length === 0) continue;
    }

    // Docker takes the removal of a container that is gone for done, so it can be sent again.
    const removed = await removeContainers(run, sshHost, worn.map(({ id }) => id));
    if (!removed.ok) {
      missed = removed;
      continue;
    }
    // Whether the start did its work shows in the containers, as after the stage phase.
    const { result } = await startSlot(run, input, hooks);
    startFailed = result.exitCode !== 0;
    again.push(...worn);
    worn = [];
    seen = undefined;
    missed = undefined;
    left = MAX_POLLS;
  }

  const failures = judgeAll(seen, missed, options).map(({ failed, fix }) => worn.some(({ instance }) => instance === failed.instance)
    ? { failed: { ...failed, why: 'keeps ending and could not be removed' }, fix: logFix(options) }
    : { failed, fix });
  return failedWith(failures, [
    ...(startFailed
      ? ['the start command failed when it was run again']
      : []),
    ...(missed
      ? [`the last poll failed: ${missed.reason}`]
      : []),
  ]);
}

/**
 * Waits until the `serve` and the `mcp` container of this deploy are healthy. One
 * that Docker had to start again {@link MAX_RESTARTS} times is removed and started
 * anew, once.
 *
 * @param run - Runs the commands, one after the other. Nothing is streamed.
 * @param options - Where the app is, the deploy, what the stage phase gave and
 * how to wait.
 * @returns Whether both are healthy, the instances that are not, and one finding
 * named `verify`. After a failure the containers are left as they are. It never
 * rejects.
 */
export async function verify(run: Runner, options: VerifyOptions): Promise<VerifyResult> {
  try {
    return await poll(run, options);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    const finding = gap(
      NAME,
      'the phase ended in an unexpected error, so whether the new version is healthy is not known',
      `look at what "docker ps --all --filter label=open-tomato.deploy=${options.deploy}" lists on the host, and report it at https://github.com/open-tomato/service/issues when it stays`,
    );
    return { ok: false, failed: [], finding };
  }
}
