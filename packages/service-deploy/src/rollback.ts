import type { DeployOptions, DeployStep } from './deploy.js';
import type { TaglessInput } from './input.js';
import type { DeployRecord, Finding, StepRecord } from './records.js';
import type { Runner } from './runner.js';

import { ask, gap, unanswered, unreachable } from './checks/reply.js';
import { QUICK_TIMEOUT_MS, sshFolderCommand } from './commands.js';
import { deploy } from './deploy.js';
import { aliasOf } from './host-commands.js';
import { readHeader } from './host-file.js';
import { validateInputWithoutTag } from './input.js';
import { refusedInput } from './steps/refused-input.js';
import { switchVersion } from './steps/switch.js';

/** What {@link rollback} runs on: a deploy's options without a tag, which it reads from the host. */
export interface RollbackOptions extends Omit<DeployOptions, 'tag' | 'steps' | 'onHost'> {
  /** Is told the tag it goes back to, before anything is started. A throw fails the rollback. */
  readonly onTag?: (tag: string) => void;
}

/** The tag to go back to, or the gap that says why there is none. */
type Target = { readonly tag: string } | { readonly gap: Finding };

const PREVIOUS = 'compose.previous.yaml';
const NAME = 'previous-version';

/** Reads which version ran before the one that serves. */
async function readTarget(run: Runner, input: TaglessInput): Promise<Target> {
  const { appId, root } = input;
  const sshHost = aliasOf(input.sshHost);
  const folder = `${root}/${appId}`;
  const reply = await ask(run, sshFolderCommand(sshHost, folder, 'previousComposeFile', { timeoutMs: QUICK_TIMEOUT_MS }));
  const reason = unanswered(reply);
  if (reason) return { gap: unreachable(NAME, `${PREVIOUS} in the app's folder`, reason, sshHost) };

  const byTag = 'to go back all the same, run "service-deploy switch <tag>" with the tag of a version whose image is in the registry';
  if (reply.result.exitCode !== 0) {
    return {
      gap: gap(
        NAME,
        `${PREVIOUS} in the app's folder could not be read; there is none until a second deploy`,
        `if ${folder}/${PREVIOUS} is on the host, let the login read it; ${byTag}`,
      ),
    };
  }

  const header = readHeader(reply.result.stdout);
  if (!header) return { gap: gap(NAME, `${PREVIOUS} in the app's folder does not open with the header a deploy writes`, byTag) };
  return header.app === appId
    ? { tag: header.tag }
    : {
      gap: gap(
        NAME,
        `the header of ${PREVIOUS} in the app's folder names another app`,
        `make sure DEPLOY_ROOT and the "name" in package.json are right; ${byTag}`,
      ),
    };
}

/** {@link readTarget}, with an unexpected error as a gap. It is not quoted: its message can hold an argument. */
async function findTarget(run: Runner, input: TaglessInput): Promise<Target> {
  try {
    return await readTarget(run, input);
  } catch {
    return {
      gap: gap(
        NAME,
        'reading the version before ended in an unexpected error',
        'run the rollback again, and report it at https://github.com/open-tomato/service/issues when it stays',
      ),
    };
  }
}

/**
 * Goes back to the version that ran before the one that serves: reads its tag
 * from `compose.previous.yaml` on the host and deploys it, with `switch` as the
 * only step.
 *
 * @param options - The app's parsed `package.json`, the operator's whole
 * environment, the runner and what else a deploy takes. A tag is not read.
 * @returns The record of a deploy with an ID of its own. When the input cannot be
 * used or the host names no version to go back to, it holds one failed `switch`
 * and an empty tag, and nothing was started.
 * @throws {RangeError} If `now` gives an invalid date. Nothing was started then.
 *
 * @example
 * ```ts
 * const record = await rollback({ run: createRunner(), manifest, env: process.env });
 * if (record.status === 'done') console.log(`${record.app} is back at ${record.tag}`);
 * ```
 */
export async function rollback(options: RollbackOptions): Promise<DeployRecord> {
  const { onTag, ...rest } = options;
  const runSwitch = (tag: string | undefined, run: DeployStep['run']) => deploy({ ...rest, tag, steps: [{ name: 'switch', run }] });
  const refuse = (record: StepRecord) => runSwitch(undefined, async () => record);

  const checked = validateInputWithoutTag(rest);
  if (!checked.ok) return refuse(refusedInput('switch', checked.problems, 'nothing was started'));

  const target = await findTarget(rest.run, checked.input);
  if ('gap' in target) {
    return refuse({
      step: 'switch',
      status: 'failed',
      summary: `${checked.input.appId} could not be rolled back: ${target.gap.detail}, so nothing was started`,
      findings: [target.gap],
      images: [],
    });
  }

  const { tag } = target;
  return runSwitch(tag, async (run, source, context) => {
    onTag?.(tag);
    return switchVersion(run, source, context);
  });
}
