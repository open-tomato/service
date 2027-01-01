import type { DeployInput, TagClone } from '../input.js';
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

/** How the runner says that a command never ran, since its folder is not there. Its exit code is git's for no such ref. */
const NO_FOLDER = /: the working folder could not be used \([^)]*\)\n$/;

/** The Compose template, from the folder the commands run in. */
const TEMPLATE = 'deploy/compose.yaml';

const NAME = 'compose-template';

function refuse(detail: string, fix: string): TemplateReading {
  return { finding: gap(NAME, detail, fix) };
}

/** What the reader does about each gap that is not one of the template's own text. */
type Fixes = Readonly<Record<'fetch' | 'repo' | 'add', string>>;

const IN_THE_APP: Fixes = {
  fetch: 'run "git fetch --tags" in the app\'s folder, then check again',
  repo: 'run the check in the app\'s folder, inside a clone of its repo that git on this machine can read',
  add: `add ${TEMPLATE} to the app's folder, and deploy a tag that holds it`,
};

/** The clone on the host is made for one deploy, so nothing in it is worth a repair. */
const ON_THE_HOST: Fixes = {
  fetch: 'start the deploy again, which fetches the tag anew',
  repo: 'make sure that git works on this machine, and start the deploy again, which fetches the tag anew',
  // The app's own folder on the host is another one.
  add: `add ${TEMPLATE} to the app's repo, at its root, and deploy a tag that holds it`,
};

function unread(tag: string, reason: string, fix: string): TemplateReading {
  return refuse(`${TEMPLATE} of the tag ${tag} could not be read: ${reason}`, fix);
}

function judge(tagHere: Reply, template: Reply, input: TemplateInput, fixes: Fixes): TemplateReading {
  const { appId, tag } = input;
  if ([tagHere, template].some(({ result }) => NO_FOLDER.test(result.stderr))) {
    return unread(tag, 'the folder of the clone could not be used', fixes.repo);
  }
  if (tagHere.result.exitCode === NO_REF_HERE) {
    return refuse(`the tag ${tag} is not in this clone of the app's repo`, fixes.fetch);
  }

  const reason = cutShort(tagHere, 'git')
    ?? (tagHere.result.exitCode === 0
      ? cutShort(template, 'git')
      : 'git could not read a repo in this folder');
  if (reason) return unread(tag, reason, fixes.repo);
  if (template.result.exitCode !== 0) return refuse(`git finds no ${TEMPLATE} in the tag ${tag}`, fixes.add);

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
 * Reads the app's Compose template at the tag, from a clone on this machine, and
 * checks that it can be filled in.
 *
 * @param run - Runs the two commands at once.
 * @param input - The checked input. It is not checked again.
 * @param clone - On the host, the clone of the tag. Without its folder no command
 * runs, and the reason is the gap. `undefined` when the commands run in the app's
 * folder, inside the operator's clone.
 * @returns The finding, and the text when it is no gap.
 */
export async function readTemplate(run: Runner, input: TemplateInput, clone: TagClone | undefined): Promise<TemplateReading> {
  if (clone && 'reason' in clone) {
    return unread(
      input.tag,
      clone.reason,
      'close the tag-on-remote gap first if there is one, make sure that this machine can fetch the repo and write its folder for temporary files, and start the deploy again',
    );
  }

  const ref = `refs/tags/${input.tag}`;
  const askGit = (args: readonly string[]) => ask(run, { ...gitCommand(args), ...(clone && { cwd: clone.folder }) });
  const [tagHere, template] = await Promise.all([
    askGit(['rev-parse', '--verify', '--quiet', ref]),
    askGit(['show', `${ref}:./${TEMPLATE}`]),
  ]);
  return judge(tagHere, template, input, clone
    ? ON_THE_HOST
    : IN_THE_APP);
}
