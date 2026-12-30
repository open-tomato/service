import type { DeployInput } from './input.js';

import { randomInt } from 'node:crypto';

import { APP_ID_PATTERN, TAG_PATTERN } from './input.js';

/** One of the two places an app's version runs in. They take turns. */
export type Slot = 'a' | 'b';

/** What the first line of a host file says about the version it starts. */
export interface HostFileHeader {
  /** The app's ID. */
  readonly app: string;
  readonly tag: string;
  readonly slot: Slot;
  /** The ID of the deploy that wrote the file. */
  readonly deploy: string;
}

/** What {@link fillTemplate} writes into a template. Each value is used as given. */
export interface TemplateValues extends HostFileHeader {
  /** The end of the instance names, from {@link instanceSuffix}. */
  readonly suffix: string;
  /** The repo's path, from {@link appRepo}. */
  readonly repo: string;
}

/** Why a template cannot be filled. Quotes nothing of the template. */
export interface TemplateProblem {
  /** What is wrong, in one sentence. */
  readonly detail: string;
  /** What the app's author does about it. */
  readonly fix: string;
}

/** The text of a host file, or the first problem of its template. */
export type TemplateResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly problem: TemplateProblem };

/**
 * Picks one of the whole numbers from 0 up to `limit`, `limit` itself left out.
 *
 * @param limit - How many numbers there are to pick from.
 */
export type RandomSource = (limit: number) => number;

/** The value each blank is replaced with. A blank stands in a template as `${NAME}`. */
const BLANKS = {
  APP_TAG: ({ tag }) => tag,
  APP_SLOT: ({ slot }) => slot,
  INSTANCE_SUFFIX: ({ suffix }) => suffix,
  DEPLOY_ID: ({ deploy }) => deploy,
  APP_REPO: ({ repo }) => repo,
} as const satisfies Readonly<Record<string, (values: TemplateValues) => string>>;

type Blank = keyof typeof BLANKS;

const BLANK_NAMES = Object.keys(BLANKS) as readonly Blank[];
const ANY_BLANK = BLANK_NAMES.join('|');
/** A blank, or the `$$` that Compose turns into a plain `$`: matched too, so its second `$` opens no blank. */
const BLANK_OR_ESCAPE = new RegExp(`\\$\\$|\\$\\{(${ANY_BLANK})\\}`, 'g');
/** A variable with a blank's name in any form, or `$$` as above. */
const VARIABLE_OR_ESCAPE = new RegExp(`\\$\\$|\\$(?:\\{\\s*)?(${ANY_BLANK})(?!\\w)`, 'g');

const PROJECT_NAME = '${APP_ID}-${APP_SLOT}';
const NAME_KEY = /^name\s*:/;
const NAME_LINE = /^name:[ \t]+(["']?)\$\{APP_ID\}-\$\{APP_SLOT\}\1(?:[ \t]+#.*)?[ \t]*$/;

/** The labels a deploy finds its containers by. */
const LABELS = ['app', 'role', 'slot', 'instance', 'deploy'].map((name) => ({
  label: `open-tomato.${name}`,
  pattern: new RegExp(`(?<![\\w.=-])open-tomato\\.${name}["']?\\s*[:=]`),
}));

const COMMENT_LINE = /^\s*#/;
const LINE_END = /\r?\n/;

const HEADER = /^# service-deploy app=(\S+) tag=(\S+) slot=([ab]) deploy=(\S+)$/;
/** What follows the app's ID in a deploy ID. */
const DEPLOY_TIME = /^-\d{8}-\d{6}$/;

const SUFFIX_CHARACTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SUFFIX_LENGTH = 6;

/** The blanks that `pattern` finds in `text`, each once, in the order of {@link BLANKS}. */
function blanksIn(text: string, pattern: RegExp): readonly Blank[] {
  const found = new Set(Array.from(text.matchAll(pattern), ([, name]) => name));
  return BLANK_NAMES.filter((name) => found.has(name));
}

function fill(text: string, values: TemplateValues): string {
  return text.replace(BLANK_OR_ESCAPE, (match, name?: Blank) => name === undefined
    ? match
    : BLANKS[name](values));
}

function asBlanks(names: readonly Blank[]): string {
  return names.map((name) => `\${${name}}`).join(', ');
}

/** The first thing that keeps a template from being filled, or `undefined`. */
function findProblem(template: string, values: TemplateValues): TemplateProblem | undefined {
  const lines = template.split(LINE_END).filter((line) => !COMMENT_LINE.test(line));
  const content = lines.join('\n');

  const [nameLine = '', ...otherNames] = lines.filter((line) => NAME_KEY.test(line));
  if (otherNames.length > 0 || !NAME_LINE.test(nameLine)) {
    return {
      detail: `the template's top-level "name" is not ${PROJECT_NAME}, so the two slots would not be two projects`,
      fix: `set "name: ${PROJECT_NAME}" once in deploy/compose.yaml, and deploy a tag that holds the change`,
    };
  }

  const otherForms = blanksIn(fill(content, values), VARIABLE_OR_ESCAPE);
  if (otherForms.length > 0) {
    return {
      detail: `the template holds ${otherForms.join(', ')} in another form than the one that is filled in`,
      fix: `write ${asBlanks(otherForms)} in deploy/compose.yaml, with the braces and no default, and deploy a tag that holds the change`,
    };
  }

  const present = blanksIn(content, BLANK_OR_ESCAPE);
  const missing = BLANK_NAMES.filter((name) => !present.includes(name));
  if (missing.length > 0) {
    return {
      detail: `the template does not hold ${asBlanks(missing)}`,
      fix: 'use each of them in deploy/compose.yaml, in the environment and the labels of both services, and deploy a tag that holds the change',
    };
  }

  const unlabelled = LABELS.filter(({ pattern }) => !pattern.test(content)).map(({ label }) => label);
  if (unlabelled.length > 0) {
    return {
      detail: `the template does not set the label ${unlabelled.join(', ')}, which a deploy finds its containers by`,
      fix: 'set the label on both services in deploy/compose.yaml, and deploy a tag that holds the change',
    };
  }
  return undefined;
}

/**
 * Turns an app's Compose template into the file of one slot on the host.
 *
 * @param template - The text of the template.
 * @param values - What to write into it, each value checked by the caller.
 * @returns The header line and the template with every blank filled in, or the
 * first problem found. Never throws.
 */
export function fillTemplate(template: string, values: TemplateValues): TemplateResult {
  const problem = findProblem(template, values);
  if (problem) return { ok: false, problem };

  const { app, tag, slot, deploy } = values;
  const header = `# service-deploy app=${app} tag=${tag} slot=${slot} deploy=${deploy}`;
  return { ok: true, text: `${header}\n${fill(template, values)}` };
}

/**
 * Tells whether `deploy` is an ID that `deployId` can give a deploy of `app`.
 *
 * @param deploy - The ID to check. It is not checked that the time exists.
 * @param app - The app's ID, used as given.
 * @returns Whether it is the app's ID with a date and a time, and nothing more.
 */
export function isDeployOf(deploy: string, app: string): boolean {
  return deploy.startsWith(app) && DEPLOY_TIME.test(deploy.slice(app.length));
}

/**
 * Reads what a file on the host says about the version it starts.
 *
 * @param text - The text of the file. Only its first line is read.
 * @returns The four values, each checked, or `undefined` when the first line is
 * not a header that {@link fillTemplate} writes.
 */
export function readHeader(text: string): HostFileHeader | undefined {
  const [firstLine = ''] = text.split('\n', 1);
  const [, app = '', tag = '', slot, deploy = ''] = HEADER.exec(firstLine) ?? [];
  const fits = APP_ID_PATTERN.test(app)
    && TAG_PATTERN.test(tag)
    && isDeployOf(deploy, app);
  return fits
    ? { app, tag, slot: slot as Slot, deploy }
    : undefined;
}

/** The slot that `slot` takes turns with. */
export function otherSlot(slot: Slot): Slot {
  return slot === 'a'
    ? 'b'
    : 'a';
}

/**
 * Makes the end of the instance names of one deploy.
 *
 * @param random - Where the randomness comes from. Defaults to `node:crypto`.
 * @returns Six lowercase letters or digits, such as `k3f9a2`.
 */
export function instanceSuffix(random: RandomSource = (limit) => randomInt(limit)): string {
  return Array.from({ length: SUFFIX_LENGTH }, () => SUFFIX_CHARACTERS.charAt(random(SUFFIX_CHARACTERS.length))).join('');
}

/**
 * Names the app's repo without saying where it is hosted.
 *
 * @param input - The checked input, read for its repo URL.
 * @returns The URL's path without the `.git` at its end, such as `acme/orders-app`.
 */
export function appRepo(input: Pick<DeployInput, 'repoUrl'>): string {
  return input.repoUrl.replace(/^https:\/\/[^/]+\//, '').replace(/\.git$/, '');
}
