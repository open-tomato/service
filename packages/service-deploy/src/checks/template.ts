import type { DeployInput } from '../input.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { Reply } from './reply.js';

import { gitCommand } from '../commands.js';
import { appRepo, fillTemplate } from '../host-file.js';

import { ask, cutShort, gap, ok } from './reply.js';

/** The part of the checked input that says which template to read and what goes into it. */
export type TemplateInput = Pick<DeployInput, 'appId' | 'tag' | 'repoUrl'>;

/** The template of a tag, or why it cannot be used. */
export interface TemplateReading {
  /** One finding named `compose-template`: `ok` or a `gap`. */
  readonly finding: Finding;
  /** The template's text, not filled in. Absent with a gap. */
  readonly text?: string;
}

/** `git rev-parse --verify --quiet` ends with this when the repo holds no such ref. */
const NO_REF_HERE = 1;

/** The Compose template in the app's folder. */
const TEMPLATE = 'deploy/compose.yaml';

const NAME = 'compose-template';

function refuse(detail: string, fix: string): TemplateReading {
  return { finding: gap(NAME, detail, fix) };
}

function judge(tagHere: Reply, template: Reply, input: TemplateInput): TemplateReading {
  const { appId, tag } = input;
  if (tagHere.result.exitCode === NO_REF_HERE) {
    return refuse(`the tag ${tag} is not in this clone of the app's repo`, 'run "git fetch --tags" in the app\'s folder, then check again');
  }

  const reason = cutShort(tagHere, 'git')
    ?? (tagHere.result.exitCode === 0
      ? cutShort(template, 'git')
      : 'git could not read a repo in this folder');
  if (reason) {
    return refuse(
      `${TEMPLATE} of the tag ${tag} could not be read: ${reason}`,
      'run the check in the app\'s folder, inside a clone of its repo that git on this machine can read',
    );
  }
  if (template.result.exitCode !== 0) {
    return refuse(
      `git finds no ${TEMPLATE} in the tag ${tag}`,
      `add ${TEMPLATE} to the app's folder, and deploy a tag that holds it`,
    );
  }

  // Only whether it can be filled counts here, so the values that differ from one deploy to the next are made up.
  const text = template.result.stdout;
  const filled = fillTemplate(text, {
    app: appId, tag, slot: 'a', deploy: `${appId}-20000101-000000`, suffix: 'aaaaaa', repo: appRepo(input),
  });
  return filled.ok
    ? { finding: ok(NAME, `the tag ${tag} holds a ${TEMPLATE} that can be filled in`), text }
    : refuse(filled.problem.detail, filled.problem.fix);
}

/**
 * Reads the app's Compose template at the tag, from this machine's clone, and
 * checks that it can be filled in.
 *
 * @param run - Runs the two commands at once, in the app's folder.
 * @param input - The checked input. It is not checked again.
 * @returns The finding, and the text when it is no gap.
 */
export async function readTemplate(run: Runner, input: TemplateInput): Promise<TemplateReading> {
  const ref = `refs/tags/${input.tag}`;
  const [tagHere, template] = await Promise.all([
    ask(run, gitCommand(['rev-parse', '--verify', '--quiet', ref])),
    ask(run, gitCommand(['show', `${ref}:./${TEMPLATE}`])),
  ]);
  return judge(tagHere, template, input);
}
