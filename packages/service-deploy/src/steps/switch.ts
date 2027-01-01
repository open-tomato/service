import type { StepContext } from './context.js';
import type { Slot } from '../host-file.js';
import type { DeployInput, InputSource, TagClone } from '../input.js';
import type { Finding, StepRecord } from '../records.js';
import type { Runner } from '../runner.js';
import type { FolderReading } from '../switch/folder.js';

import { gap } from '../checks/reply.js';
import { readTemplate } from '../checks/template.js';
import { isDeployOf } from '../host-file.js';
import { appImage, validateInput } from '../input.js';
import { cutOver } from '../switch/cut-over.js';
import { writeDeployLog } from '../switch/deploy-log.js';
import { discard } from '../switch/discard.js';
import { drain } from '../switch/drain.js';
import { readFolder } from '../switch/folder.js';
import { stage } from '../switch/stage.js';
import { instancesOf, verify } from '../switch/verify.js';

import { count, refusedInput } from './refused-input.js';

/** What the phases work on, all of it checked. */
interface Work {
  readonly input: DeployInput;
  readonly context: StepContext;
  /** Where the app stood before the stage phase. */
  readonly folder: FolderReading;
  readonly template: string;
}

/** What the step has done so far. */
interface Progress {
  /** Whether the stage phase has begun, so that the host may have changed. */
  begun: boolean;
  slot: Slot | null;
  instances: readonly string[];
  /** The finding of each phase that ran. */
  readonly phases: Finding[];
  /** The findings that belong to no phase. */
  readonly others: Finding[];
}

type Outcome = Pick<StepRecord, 'status' | 'summary'>;

function failed(summary: string): Outcome {
  return { status: 'failed', summary };
}

function refused(summary: string, findings: readonly Finding[]): StepRecord {
  return { step: 'switch', ...failed(summary), findings, images: [] };
}

/** Runs the phases in order, up to the first that fails, and clears the new slot when it is not healthy. */
async function runPhases(run: Runner, { input, context, folder, template }: Work, progress: Progress): Promise<Outcome> {
  const { appId, tag } = input;
  const { id: deploy, wait, random } = context;
  const notSwitched = `${appId} could not be switched to ${tag}`;

  progress.begun = true;
  const staged = await stage(run, { input, template, deploy, folder, random });
  const { slot, suffix } = staged;
  progress.phases.push(staged.finding);
  progress.slot = slot;
  progress.instances = instancesOf(appId, suffix);
  if (!staged.ok) return failed(`${notSwitched}: ${staged.finding.detail}`);

  const verified = await verify(run, { input, deploy, suffix, hooks: folder.hooks, wait });
  progress.phases.push(verified.finding);
  if (!verified.ok) {
    const cleared = await discard(run, { input, deploy });
    progress.others.push(cleared.finding);
    // After an unexpected error the phase names no instance.
    const why = verified.failed.length > 0
      ? verified.failed.map((each) => `${each.instance} ${each.why}`).join(' and ')
      : verified.finding.detail;
    return failed(cleared.ok
      ? `${notSwitched}: ${why}`
      : `${notSwitched}: ${why}; some of the new version may be left on the host`);
  }

  const moved = await cutOver(run, { input, slot, folder });
  progress.phases.push(moved.finding);
  if (!moved.ok) return failed(`${notSwitched}: ${moved.finding.detail}`);

  const drained = await drain(run, { input, slot, folder, wait });
  progress.phases.push(drained.finding);
  return drained.ok
    ? { status: 'done', summary: `${appId} ${tag} serves from slot ${slot}` }
    : failed(`${appId} was switched to ${tag}, but not to the end: ${drained.finding.detail}`);
}

/** Reads the folder and the template, and gives the refusal when one of them has a gap. */
async function prepare(run: Runner, input: DeployInput, clone: TagClone | undefined, context: StepContext): Promise<Work | StepRecord> {
  const [folder, { finding, text }] = await Promise.all([readFolder(run, input), readTemplate(run, input, clone)]);
  if (folder.gaps.length === 0 && text !== undefined) return { input, context, folder, template: text };

  const gaps = [...folder.gaps, ...(text === undefined
    ? [finding]
    : [])];
  return refused(`${count(gaps.length, 'gap')} to close before ${input.appId} can be switched to ${input.tag}, so nothing was started`, gaps);
}

/** Notes an unexpected error. It is not quoted: its message can hold an argument or an output. */
function unexpected({ appId, sshHost, tag }: DeployInput, { others }: Progress): Outcome {
  const reason = 'the step ended in an unexpected error';
  // There is no check to run on the host itself: a deploy opens with one.
  const look = sshHost === undefined
    ? 'start the deploy again, which first names what a deploy left on the host'
    : `run "service-deploy check ${tag}", which names what a deploy left on the host`;
  others.push(gap(
    'switch',
    reason,
    `${look}, and report it at https://github.com/open-tomato/service/issues when it stays`,
  ));
  return failed(`${appId} could not be switched to ${tag}: ${reason}`);
}

async function switchChecked(run: Runner, input: DeployInput, clone: TagClone | undefined, context: StepContext): Promise<StepRecord> {
  const progress: Progress = { begun: false, slot: null, instances: [], phases: [], others: [] };
  let outcome: Outcome;
  try {
    const work = await prepare(run, input, clone, context);
    if ('step' in work) return work;
    outcome = await runPhases(run, work, progress);
  } catch {
    outcome = unexpected(input, progress);
  }

  const { begun, slot, instances, phases, others } = progress;
  if (begun) {
    const unsaved = await writeDeployLog(run, input, {
      deploy: context.id, app: input.appId, tag: input.tag, slot, actor: context.actor, instances, phases,
    });
    if (unsaved) others.push(unsaved);
  }

  const findings = [...phases, ...others];
  const warnings = findings.filter(({ status }) => status === 'warning').length;
  return {
    step: 'switch',
    status: outcome.status,
    summary: outcome.status === 'done' && warnings > 0
      ? `${outcome.summary}, but ${count(warnings, 'warning')}`
      : outcome.summary,
    findings,
    images: begun
      ? [appImage(input)]
      : [],
  };
}

/**
 * Starts the new version in the slot that does not run, waits until it is
 * healthy, makes its file the app's `compose.yaml` and only then stops the old
 * one. A new version that does not get healthy is removed, and its logs are kept.
 *
 * @param run - Runs the commands, in the app's folder unless this machine is the
 * host. The output of `hooks/pre-switch` and of the pull is streamed.
 * @param source - The tag, the app's parsed `package.json`, the operator's
 * environment, and on the host the clone the template is read from.
 * @param context - The deploy's ID, who deploys and how to wait.
 * @returns The step's record, with one finding for each phase that ran. It is
 * `failed` when an input value or the ID cannot be used, and then no command has
 * run, when the host or the template has a gap, and then nothing was changed, or
 * at the first phase that failed. It never rejects.
 */
export async function switchVersion(run: Runner, source: InputSource, context: StepContext): Promise<StepRecord> {
  const checked = validateInput(source);
  if (!checked.ok) return refusedInput('switch', checked.problems, 'nothing was started');

  const { input } = checked;
  // The ID becomes a label and a file name on the host.
  if (!isDeployOf(context.id, input.appId)) {
    return refused('the deploy ID cannot be used, so nothing was started', [gap(
      'deploy-id',
      `the deploy ID is not one of ${input.appId}`,
      'pass the ID that deployId gives for the app',
    )]);
  }
  return switchChecked(run, input, source.onHost, context);
}
