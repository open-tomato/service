import type { InputSource } from './input.js';
import type { DeployRecord, StepName, StepRecord } from './records.js';
import type { Runner } from './runner.js';

import { gap } from './checks/reply.js';
import { readNames } from './input.js';
import { deployId } from './records.js';
import { buildBase } from './steps/build-base.js';
import { build } from './steps/build.js';
import { check } from './steps/check.js';
import { publish } from './steps/publish.js';

/** One entry of the list that {@link deploy} runs. */
export interface DeployStep {
  /** The name a failure is recorded under. */
  readonly name: StepName;
  /** Runs the step. A `failed` record ends the deploy, and so does a throw. */
  readonly run: (run: Runner, source: InputSource) => Promise<StepRecord>;
}

/** The steps of a deploy, in the order they run. */
export const DEPLOY_STEPS: readonly DeployStep[] = Object.freeze([
  Object.freeze<DeployStep>({ name: 'check', run: check }),
  Object.freeze<DeployStep>({ name: 'build-base', run: buildBase }),
  Object.freeze<DeployStep>({ name: 'build', run: build }),
  Object.freeze<DeployStep>({ name: 'publish', run: publish }),
]);

/** What {@link deploy} runs on: the input, unchecked, and how to run it. */
export interface DeployOptions extends InputSource {
  /** Runs every command, in the app's folder. */
  readonly run: Runner;
  /** Tells when the deploy starts. Defaults to this machine's clock. */
  readonly now?: () => Date;
  /** The steps to run, in order. Defaults to {@link DEPLOY_STEPS}. */
  readonly steps?: readonly DeployStep[];
}

/** Opens the ID of a deploy whose app ID cannot be used. */
const UNKNOWN_APP = 'unknown';

/** The step's own record, or a failed one when it threw. */
async function settle({ name, run: runStep }: DeployStep, run: Runner, source: InputSource): Promise<StepRecord> {
  try {
    return await runStep(run, source);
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
 * whole environment and the runner.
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
  const { run, now = () => new Date(), steps = DEPLOY_STEPS, tag, manifest, env } = options;
  const source: InputSource = { tag, manifest, env };

  const names = readNames(source);
  const id = deployId(names.appId ?? UNKNOWN_APP, now());

  const records: StepRecord[] = [];
  let failedStep: StepName | null = null;
  for (const step of steps) {
    const record = await settle(step, run, source);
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
