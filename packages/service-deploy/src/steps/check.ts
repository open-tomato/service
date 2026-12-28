import type { InputSource } from '../input.js';
import type { Finding, StepRecord } from '../records.js';
import type { Runner } from '../runner.js';

import { checkLocal } from '../checks/local.js';
import { checkRemote } from '../checks/remote.js';
import { gap } from '../checks/reply.js';
import { validateInput } from '../input.js';

function record(status: StepRecord['status'], summary: string, findings: readonly Finding[]): StepRecord {
  return { step: 'check', status, summary, findings, images: [] };
}

function count(amount: number, noun: string): string {
  return amount === 1
    ? `1 ${noun}`
    : `${amount} ${noun}s`;
}

/** The findings of one group of checks, or one gap named `name` when the group threw. */
async function settled(name: string, subject: string, checks: Promise<readonly Finding[]>): Promise<readonly Finding[]> {
  try {
    return await checks;
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    return [gap(
      name,
      `the checks of ${subject} ended in an unexpected error, so none of them is reported`,
      'run the check again, and report it at https://github.com/open-tomato/service/issues when it stays',
    )];
  }
}

/**
 * Checks whether an app can be deployed at a tag, and names everything that is
 * in the way. Writes nothing on the host, the registry or this machine.
 *
 * @param run - Runs the commands, in the app's folder.
 * @param source - The tag, the app's parsed `package.json` and the operator's
 * whole environment.
 * @returns The step's record. It is `failed` with a gap for each value that
 * cannot be used, and then no command has run, or `failed` when a check found a
 * gap. Warnings alone leave it `done`. It never rejects.
 */
export async function check(run: Runner, source: InputSource): Promise<StepRecord> {
  const checked = validateInput(source);
  if (!checked.ok) {
    const { problems } = checked;
    return record('failed', `${count(problems.length, 'input value')} cannot be used, so nothing was checked`, problems);
  }

  const { input } = checked;
  const findings = (await Promise.all([
    settled('local-checks', 'this machine', checkLocal(run, input, source.env)),
    settled('host-checks', 'the host', checkRemote(run, input)),
  ])).flat();

  const gaps = findings.filter(({ status }) => status === 'gap').length;
  const warnings = findings.filter(({ status }) => status === 'warning').length;
  if (gaps > 0) {
    const also = warnings > 0
      ? `, and ${count(warnings, 'warning')}`
      : '';
    return record('failed', `${count(gaps, 'gap')} to close before ${input.appId} can be deployed at ${input.tag}${also}`, findings);
  }

  const but = warnings > 0
    ? `, but ${count(warnings, 'warning')}`
    : '';
  return record('done', `no gap found for ${input.appId} at ${input.tag}${but}`, findings);
}
