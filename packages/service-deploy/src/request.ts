import type { StepName } from './records.js';

import { isAbsolute } from 'node:path';

import { APP_ID_PATTERN, TAG_PATTERN } from './input.js';

/** The commands: each step, a whole deploy and the rollback. */
export type CommandName = StepName | 'deploy' | 'deploy:rollback';

/** How each command is used. */
const COMMANDS: Readonly<Record<CommandName, { readonly takesTag: boolean; readonly about: string }>> = {
  'check': { takesTag: true, about: 'name everything in the way of a deploy, and change nothing' },
  'build-base': { takesTag: false, about: 'build the base image on the host, unless the registry holds it' },
  'build': { takesTag: true, about: 'build the app\'s image on the host, from its repo at the tag' },
  'publish': { takesTag: true, about: 'push both images from the host to the registry' },
  'switch': { takesTag: true, about: 'start the new version beside the running one, and stop that one once the new is healthy' },
  'deploy': { takesTag: true, about: 'run the five above in order, up to the first that fails' },
  'deploy:rollback': { takesTag: false, about: 'go back to the version before the one that serves, by a switch' },
};

/** A value, or what is wrong, in lines that are safe to print. */
export type Attempt<Value> = { readonly value: Value } | { readonly problem: string };

/** What a deploy on the host is asked with beside its tag, each value checked. */
export interface OnHostRequest {
  /** The app's ID, which is its key in the apps file. */
  readonly app: string;
  /** The absolute path of the apps file. Nothing has looked at the file. */
  readonly appsFile: string;
  /** Who asked for the deploy. */
  readonly actor: string;
}

/** What the command line asks for. */
export interface Request {
  readonly command: CommandName;
  /** The tag as it was given. Only that of a deploy on the host is checked. */
  readonly tag: string | undefined;
  /** Set for a `deploy` that runs on the host itself, and for nothing else. */
  readonly onHost?: OnHostRequest;
}

/** The flags of a deploy on the host, and what each is a placeholder for in the usage. */
const FLAGS = { '--apps-file': '<path>', '--actor': '<name>' } as const;
type FlagName = keyof typeof FLAGS;

/** One flag as it was given. Its value is empty when nothing follows its name. */
interface GivenFlag {
  readonly name: FlagName;
  readonly value: string;
}

/** What `--actor` has to match as a whole: the rule Gitea has for a user name. */
const ACTOR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;

const ON_HOST_USAGE = 'deploy <app> <tag> --apps-file=<path> --actor=<name>';

const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const SHORT_ESCAPES: ReadonlyMap<string, string> = new Map([['\n', '\\n'], ['\r', '\\r'], ['\t', '\\t']]);

/** `text` on one line, with each character that a terminal acts on or hides written as an escape. */
export function printable(text: string): string {
  return text.replace(UNPRINTABLE, (character) => {
    const code = (character.codePointAt(0) ?? 0).toString(16);
    return SHORT_ESCAPES.get(character) ?? (code.length <= 2
      ? `\\x${code.padStart(2, '0')}`
      : `\\u${code.padStart(4, '0')}`);
  });
}

function usageOf(command: CommandName): string {
  return COMMANDS[command].takesTag
    ? `${command} <tag>`
    : command;
}

/** The text of `--help`. */
export function help(): string {
  const commands = (Object.keys(COMMANDS) as CommandName[]).flatMap((command) => [
    `  ${usageOf(command).padEnd(17)}${COMMANDS[command].about}`,
    ...(command === 'deploy'
      ? [`  ${ON_HOST_USAGE}`, `${' '.repeat(19)}run the same five on the deploy host itself, for an app of its apps file`]
      : []),
  ]);
  return [
    'usage: service-deploy <command> [<tag>]',
    '',
    'Run it in the app\'s folder, which holds its package.json.',
    'The deploy with --apps-file runs from any folder, on the deploy host.',
    '',
    ...commands,
    '',
    '  --help, -h     print this and do nothing',
    '',
    'It exits with 0 when done, 1 when a step failed and 2 when no step could start.',
    '',
  ].join('\n');
}

function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

/** Tells the flags of a deploy on the host from the rest of the line, wherever they stand. */
function splitFlags(argv: readonly string[]): { readonly flags: readonly GivenFlag[]; readonly rest: readonly string[] } {
  const flags: GivenFlag[] = [];
  const rest: string[] = [];
  for (const argument of argv) {
    const [name = ''] = argument.split('=', 1);
    if (Object.hasOwn(FLAGS, name)) flags.push({ name: name as FlagName, value: argument.slice(name.length + 1) });
    else rest.push(argument);
  }
  return { flags, rest };
}

/** The problem in lines, with each form of `command` in the usage, or the general one without a command. */
function refuse(problem: string, command?: CommandName): { readonly problem: string } {
  const [form, ...others] = command === undefined
    ? ['<command> [<tag>]']
    : [usageOf(command), ...(command === 'deploy'
      ? [ON_HOST_USAGE]
      : [])];
  return {
    problem: [
      problem,
      `usage: service-deploy ${form}`,
      ...others.map((other) => `       service-deploy ${other}`),
      'run "service-deploy --help" for the commands',
    ].join('\n'),
  };
}

/** What is wrong with the flags of a `deploy`, whatever its values are. */
function flagProblem(flags: readonly GivenFlag[], values: readonly string[]): string | undefined {
  // Not repeated: what follows the dashes can be a value in the wrong place.
  if (values.some((value) => value.startsWith('--'))) return 'deploy takes no flag but --apps-file and --actor';
  const names = flags.map(({ name }) => name);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) return `${repeated} was given more than once`;
  const empty = flags.find(({ value }) => value === '');
  if (empty) return `${empty.name} needs a value, as ${empty.name}=${FLAGS[empty.name]}`;
  return flags.length === 1
    ? '--apps-file and --actor come together or not at all'
    : undefined;
}

/** What is wrong with the first value that fails its rule. */
function valueProblem({ app, appsFile, actor }: OnHostRequest, tag: string): string | undefined {
  if (!APP_ID_PATTERN.test(app)) return 'the app ID has to be at most 63 lowercase letters, digits and "-", opening and closing with a letter or a digit';
  if (!TAG_PATTERN.test(tag)) return 'the tag has to be at most 128 letters, digits, "_", "." and "-", and not open with "." or "-"';
  if (!ACTOR_PATTERN.test(actor)) return '--actor has to be a user name of at most 40 letters, digits, "_", "." and "-" that opens with a letter or a digit';
  return isAbsolute(appsFile)
    ? undefined
    : '--apps-file has to be an absolute path';
}

function readDeploy(flags: readonly GivenFlag[], values: readonly string[]): Attempt<Request> {
  const wrongFlags = flagProblem(flags, values);
  if (wrongFlags) return refuse(wrongFlags, 'deploy');
  if (flags.length === 0) return readTagged('deploy', values);

  const [app, tag, ...more] = values;
  if (app === undefined || tag === undefined || more.length > 0) {
    return refuse('deploy with --apps-file and --actor takes an app ID and a tag', 'deploy');
  }
  const valueOf = (wanted: FlagName) => flags.find(({ name }) => name === wanted)?.value ?? '';
  const onHost: OnHostRequest = { app, appsFile: valueOf('--apps-file'), actor: valueOf('--actor') };
  const wrongValue = valueProblem(onHost, tag);
  return wrongValue
    ? refuse(wrongValue, 'deploy')
    : { value: { command: 'deploy', tag, onHost } };
}

/** The request for a command that takes one tag. The tag is not checked: its step does that. */
function readTagged(command: CommandName, values: readonly string[]): Attempt<Request> {
  if (values.length === 0) return refuse(`${command} needs a tag`, command);
  return values.length > 1
    ? refuse(`${command} takes one tag and nothing else`, command)
    : { value: { command, tag: values[0] } };
}

/**
 * Reads the command line, and nothing beside it.
 *
 * @param argv - The arguments after the program and the script, without `--help`.
 * @returns What is asked for, or what is wrong with the line and how the command
 * is used. A problem repeats an unknown command and no other argument.
 *
 * @example
 * ```ts
 * const request = readRequest(['deploy', 'orders', 'v1.4.0', '--apps-file=/etc/deploy/apps.json', '--actor=octo']);
 * ```
 */
export function readRequest(argv: readonly string[]): Attempt<Request> {
  const { flags, rest: [command, ...values] } = splitFlags(argv);
  if (command === undefined) return refuse('no command was given');
  if (!isCommand(command)) return refuse(`unknown command "${printable(command)}"`);

  if (command === 'deploy') return readDeploy(flags, values);
  if (flags.length > 0) return refuse('only deploy takes --apps-file and --actor', command);
  if (COMMANDS[command].takesTag) return readTagged(command, values);
  return values.length > 0
    ? refuse(`${command} takes no argument`, command)
    : { value: { command, tag: undefined } };
}
