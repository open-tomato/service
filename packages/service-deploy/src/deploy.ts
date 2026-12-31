import type { InputSource } from './input.js';
import type { DeployRecord, StepName, StepRecord } from './records.js';
import type { Runner } from './runner.js';
import type { StepContext } from './steps/context.js';

import { userInfo } from 'node:os';

import { gap } from './checks/reply.js';
import { readNames } from './input.js';
import { deployId } from './records.js';
import { buildBase } from './steps/build-base.js';
import { build } from './steps/build.js';
import { check } from './steps/check.js';
import { publish } from './steps/publish.js';
import { switchVersion } from './steps/switch.js';

/** One entry of the list that {@link deploy} runs. */
export interface DeployStep {
  /** The name a failure is recorded under. */
  readonly name: StepName;
  /** Runs the step. A `failed` record ends the deploy, and so does a throw. */
  readonly run: (run: Runner, source: InputSource, context: StepContext) => Promise<StepRecord>;
}

/** The steps of a deploy, in the order they run. */
export const DEPLOY_STEPS: readonly DeployStep[] = Object.freeze([
  Object.freeze<DeployStep>({ name: 'check', run: check }),
  Object.freeze<DeployStep>({ name: 'build-base', run: buildBase }),
  Object.freeze<DeployStep>({ name: 'build', run: build }),
  Object.freeze<DeployStep>({ name: 'publish', run: publish }),
  Object.freeze<DeployStep>({ name: 'switch', run: switchVersion }),
]);

/** What {@link deploy} runs on: the input, unchecked, and how to run it. */
export interface DeployOptions extends InputSource {
  /** Runs every command, in the app's folder. */
  readonly run: Runner;
  /** Tells when the deploy starts. Defaults to this machine's clock. */
  readonly now?: () => Date;
  /** Waits for this many milliseconds. Defaults to this machine's clock. */
  readonly wait?: StepContext['wait'] | undefined;
  /** Where the end of the instance names comes from. Defaults to `node:crypto`. */
  readonly random?: StepContext['random'];
  /** Who deploys, as a name for the deploy's log. Defaults to {@link loginName}. */
  readonly actor?: string | undefined;
  /** The steps to run, in order. Defaults to {@link DEPLOY_STEPS}. */
  readonly steps?: readonly DeployStep[];
}

/** Opens the ID of a deploy whose app ID cannot be used. */
const UNKNOWN_APP = 'unknown';
/** Stands for a user this machine has no name for. */
const UNKNOWN_ACTOR = 'unknown';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Names the user this process runs as.
 *
 * @param read - Asks this machine for the user. Defaults to its own accounts.
 * @returns The login name, or `unknown` when the machine has none for the user.
 */
export function loginName(read: () => { readonly username: string } = userInfo): string {
  try {
    return read().username || UNKNOWN_ACTOR;
  } catch {
    // A container can run as a uid that has no account.
    return UNKNOWN_ACTOR;
  }
}

/** The step's own record, or a failed one when it threw. */
async function settle(
  { name, run: runStep }: DeployStep,
  run: Runner,
  source: InputSource,
  context: StepContext,
): Promise<StepRecord> {
  try {
    return await runStep(run, source, context);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    const reason = 'the step ended in an unexpected error';
    return {
      step: name,
      status: 'failed',
      summary: reason,
      findings: [gap(
        name,
        reason,
        'run the deploy again, and report it at https://github.com/open-tomato/service/issues when it stays',
      )],
      images: [],
    };
  }
}

/**
 * Deploys an app at a tag: runs the steps in order and stops at the first that
 * fails. A `skipped` step does not stop it.
 *
 * @param options - The tag, the app's parsed `package.json`, the operator's
 * whole environment, the runner, and `onHost` when this machine is the host. Each step also gets the deploy's ID, who
 * deploys and how to wait, as its {@link StepContext}.
 * @returns The deploy's record, with the ID made as it started, the steps that
 * ran and the name of the one that failed. A step that throws counts as failed.
 * @throws {RangeError} If `now` gives an invalid date, before any step runs.
 *
 * @example
 * ```ts
 * const record = await deploy({ run: createRunner(), tag: 'v1.4.0', manifest, env: process.env });
 * if (record.failedStep) console.error(`${record.id} failed in ${record.failedStep}`);
 * ```
 */
export async function deploy(options: DeployOptions): Promise<DeployRecord> {
  const {
    run,
    now = () => new Date(),
    wait = sleep,
    random,
    actor = loginName(),
    steps = DEPLOY_STEPS,
    tag,
    manifest,
    env,
    onHost,
  } = options;
  const source: InputSource = { tag, manifest, env, onHost };

  const names = readNames(source);
  const id = deployId(names.appId ?? UNKNOWN_APP, now());

  const context: StepContext = { id, actor, wait, random };

  const records: StepRecord[] = [];
  let failedStep: StepName | null = null;
  for (const step of steps) {
    const record = await settle(step, run, source, context);
    records.push(record);
    if (record.status === 'failed') {
      failedStep = step.name;
      break;
    }
  }

  return {
    id,
    app: names.appId ?? '',
    tag: names.tag ?? '',
    status: failedStep === null
      ? 'done'
      : 'failed',
    failedStep,
    steps: records,
  };
}
