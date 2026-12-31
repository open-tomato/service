import type { Request } from './request.js';

import { describe, expect, it } from 'vitest';

import { help, readRequest } from './request.js';

const TAG = 'v1.4.0';
const FILE = '/etc/deploy/apps.json';
const FLAGS = [`--apps-file=${FILE}`, '--actor=octo'];
/** Stands in each refused value, and in no problem. */
const MARKER = 'fake-marker-abcd';
const BOTH_FORMS = [
  'usage: service-deploy deploy <tag>',
  '       service-deploy deploy <app> <tag> --apps-file=<path> --actor=<name>',
];

function requestOf(argv: readonly string[]): Request {
  const request = readRequest(argv);
  if ('problem' in request) throw new Error(request.problem);
  return request.value;
}

/** The lines of the problem that `argv` gives. */
function problemOf(argv: readonly string[]): readonly string[] {
  const request = readRequest(argv);
  if ('value' in request) throw new Error(`${JSON.stringify(argv)} was taken`);
  return request.problem.split('\n');
}

describe('a line without flags', () => {
  it.each(['check', 'build', 'publish', 'switch', 'deploy'])('gives %s and its tag', (command) => {
    expect(requestOf([command, TAG])).toEqual({ command, tag: TAG });
  });

  it.each(['build-base', 'deploy:rollback'])('gives %s without a tag', (command) => {
    expect(requestOf([command])).toEqual({ command, tag: undefined });
  });

  it.each([
    ['an empty tag', ['deploy', '']],
    ['a tag with a space', ['deploy', `${TAG} ${MARKER}`]],
    ['one dash', ['deploy', '-f']],
    ['an option that check does not have', ['check', '--force']],
  ])('leaves %s to the step, which refuses it', (_case, argv) => {
    expect(requestOf(argv)).toEqual({ command: argv[0], tag: argv[1] });
  });

  it('names one command in the usage of a command with one form', () => {
    expect(problemOf(['build'])).toEqual([
      'build needs a tag',
      'usage: service-deploy build <tag>',
      'run "service-deploy --help" for the commands',
    ]);
  });
});

describe('a deploy on the host', () => {
  const onHost = { app: 'orders', appsFile: FILE, actor: 'octo' };

  it.each([
    ['after the values', ['deploy', 'orders', TAG, ...FLAGS]],
    ['the other way round', ['deploy', 'orders', TAG, ...FLAGS.toReversed()]],
    ['between the values', ['deploy', ...FLAGS.slice(0, 1), 'orders', ...FLAGS.slice(1), TAG]],
    ['before the command', [...FLAGS, 'deploy', 'orders', TAG]],
  ])('is read with its flags %s', (_place, argv) => {
    expect(requestOf(argv)).toEqual({ command: 'deploy', tag: TAG, onHost });
  });

  it.each([
    ['the longest app ID', 'app', 'a'.repeat(63)],
    ['the longest actor', 'actor', 'a'.repeat(40)],
    ['an actor with each sign', 'actor', 'O_c.t-0'],
    ['an apps file with an equals sign and a space', 'appsFile', '/etc/a=b c/apps.json'],
  ])('takes %s', (_case, key, value) => {
    const wanted = { ...onHost, [key]: value };
    const argv = ['deploy', wanted.app, TAG, `--apps-file=${wanted.appsFile}`, `--actor=${wanted.actor}`];
    expect(requestOf(argv)).toEqual({ command: 'deploy', tag: TAG, onHost: wanted });
  });

  it.each<[string, readonly string[], string]>([
    ['an app ID with a capital', [`Orders-${MARKER}`, TAG, ...FLAGS], 'the app ID has to be '],
    ['an app ID with a scope', [`@acme/${MARKER}`, TAG, ...FLAGS], 'the app ID has to be '],
    ['an app ID that is too long', [`${MARKER}-${'a'.repeat(63)}`, TAG, ...FLAGS], 'the app ID has to be '],
    ['an empty app ID', ['', TAG, ...FLAGS], 'the app ID has to be '],
    ['a tag with a command', ['orders', `${TAG};${MARKER}`, ...FLAGS], 'the tag has to be '],
    ['a tag that opens with a dash', ['orders', `-${MARKER}`, ...FLAGS], 'the tag has to be '],
    ['a tag that ends in a newline', ['orders', `${MARKER}\n`, ...FLAGS], 'the tag has to be '],
    ['an empty tag', ['orders', '', ...FLAGS], 'the tag has to be '],
    ['an actor with a space', ['orders', TAG, `--apps-file=${FILE}`, `--actor=octo ${MARKER}`], '--actor has to be '],
    ['an actor that opens with a dot', ['orders', TAG, `--apps-file=${FILE}`, `--actor=.${MARKER}`], '--actor has to be '],
    ['an actor that is too long', ['orders', TAG, `--apps-file=${FILE}`, `--actor=${MARKER}${'a'.repeat(25)}`], '--actor has to be '],
    ['an actor that ends in a newline', ['orders', TAG, `--apps-file=${FILE}`, `--actor=${MARKER}\n`], '--actor has to be '],
    ['a relative path', ['orders', TAG, `--apps-file=./${MARKER}.json`, '--actor=octo'], '--apps-file has to be an absolute path'],
    ['a path from the home folder', ['orders', TAG, `--apps-file=~/${MARKER}.json`, '--actor=octo'], '--apps-file has to be an absolute path'],
  ])('with %s is refused by its rule, without the value', (_case, rest, rule) => {
    const lines = problemOf(['deploy', ...rest]);
    expect(lines[0]).toContain(rule);
    expect(lines.join('\n')).not.toContain(MARKER);
    expect(lines.slice(1)).toEqual([...BOTH_FORMS, 'run "service-deploy --help" for the commands']);
  });
});

describe('a line whose flags do not fit', () => {
  const TOGETHER = '--apps-file and --actor come together or not at all';
  const TWO_VALUES = 'deploy with --apps-file and --actor takes an app ID and a tag';

  it.each<[string, readonly string[], string]>([
    ['--apps-file alone', ['deploy', 'orders', MARKER, `--apps-file=/${MARKER}`], TOGETHER],
    ['--actor alone', ['deploy', 'orders', MARKER, `--actor=${MARKER}`], TOGETHER],
    ['--actor beside one value', ['deploy', MARKER, `--actor=${MARKER}`], TOGETHER],
    ['both flags and no value', ['deploy', ...FLAGS], TWO_VALUES],
    ['both flags and one value', ['deploy', MARKER, ...FLAGS], TWO_VALUES],
    ['both flags and three values', ['deploy', 'orders', TAG, MARKER, ...FLAGS], TWO_VALUES],
    ['two values and no flag', ['deploy', MARKER, TAG], 'deploy takes one tag and nothing else'],
    ['--actor twice', ['deploy', 'orders', TAG, ...FLAGS, `--actor=${MARKER}`], '--actor was given more than once'],
    ['--apps-file twice, with one value', ['deploy', 'orders', TAG, ...FLAGS, `--apps-file=${FILE}`], '--apps-file was given more than once'],
    ['an empty --actor', ['deploy', 'orders', TAG, `--apps-file=/${MARKER}`, '--actor='], '--actor needs a value, as --actor=<name>'],
    ['--actor with its value apart', ['deploy', 'orders', TAG, `--apps-file=/${MARKER}`, '--actor', MARKER], '--actor needs a value, as --actor=<name>'],
    ['an empty --apps-file', ['deploy', 'orders', TAG, '--apps-file=', `--actor=${MARKER}`], '--apps-file needs a value, as --apps-file=<path>'],
    ['an unknown flag beside both', ['deploy', 'orders', TAG, ...FLAGS, `--token=${MARKER}`], 'deploy takes no flag but --apps-file and --actor'],
    ['an unknown flag beside a tag', ['deploy', TAG, `--${MARKER}`], 'deploy takes no flag but --apps-file and --actor'],
    ['an unknown flag in place of a tag', ['deploy', `--${MARKER}`], 'deploy takes no flag but --apps-file and --actor'],
    ['a flag in capitals', ['deploy', 'orders', TAG, `--ACTOR=${MARKER}`, ...FLAGS], 'deploy takes no flag but --apps-file and --actor'],
  ])('%s is refused, without the value', (_case, argv, message) => {
    const lines = problemOf(argv);
    expect(lines[0]).toBe(message);
    expect(lines.join('\n')).not.toContain(MARKER);
    expect(lines.slice(1)).toEqual([...BOTH_FORMS, 'run "service-deploy --help" for the commands']);
  });

  it.each([
    ['check', ['check', TAG, `--apps-file=/${MARKER}`, `--actor=${MARKER}`]],
    ['check, in place of its tag', ['check', `--actor=${MARKER}`]],
    ['switch, without a value', ['switch', TAG, '--apps-file']],
    ['build', ['build', TAG, `--actor=${MARKER}`]],
    ['publish', ['publish', TAG, `--actor=${MARKER}`]],
    ['build-base', ['build-base', `--actor=${MARKER}`]],
    ['deploy:rollback', ['deploy:rollback', ...FLAGS]],
  ])('the flags of a deploy on %s are refused', (_case, argv) => {
    const lines = problemOf(argv);
    expect(lines[0]).toBe('only deploy takes --apps-file and --actor');
    expect(lines[1]).toMatch(new RegExp(`^usage: service-deploy ${argv[0]}(?: <tag>)?$`));
    expect(lines.join('\n')).not.toContain(MARKER);
  });

  it('flags without a command are no command, and their values are not repeated', () => {
    const lines = problemOf([`--apps-file=/${MARKER}`, `--actor=${MARKER}`]);
    expect(lines[0]).toBe('no command was given');
    expect(lines.join('\n')).not.toContain(MARKER);
  });
});

describe('the help', () => {
  it('shows both forms of deploy, one after the other', () => {
    const lines = help().split('\n');
    const first = lines.findIndex((line) => line.startsWith('  deploy <tag>  '));
    expect(first).toBeGreaterThan(0);
    expect(lines[first + 1]).toBe('  deploy <app> <tag> --apps-file=<path> --actor=<name>');
    expect(lines[first + 2]).toMatch(/^ {19}\S.* on the deploy host/);
  });

  it('says that the form for the host needs no package.json', () => {
    expect(help()).toMatch(/holds its package\.json\.\n[^\n]*--apps-file[^\n]*\n/);
  });
});
