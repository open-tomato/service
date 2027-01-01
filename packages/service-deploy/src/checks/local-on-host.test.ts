import type { TagClone } from '../input.js';
import type { Command, CommandResult, Runner } from '../runner.js';

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createFakeRunner } from '../../tests/fake-runner.js';
import { gitCommand, QUICK_TIMEOUT_MS } from '../commands.js';
import { createRunner } from '../runner.js';

import { checkLocal } from './local.js';
import { readTemplate } from './template.js';

const REPO = 'https://git.example.com/acme/orders.git';
const REGISTRY = 'registry.example.com:5000';
const IMAGE = `${REGISTRY}/open-tomato/service-base:1.0.0`;
const INPUT = { appId: 'orders', tag: 'v1.4.0', repoUrl: REPO, sshHost: undefined, registry: REGISTRY } as const;
const CLONE = { folder: '/tmp/clone-of-the-tag' } as const;
const REASON = 'the tag could not be fetched in time';
const SECRET = 'fake-token-abcd';
const ENCODED = Buffer.from(`x-access-token:${SECRET}`).toString('base64');
const LOOKUP = ['ls-remote', '--exit-code', '--tags', '--', REPO, 'refs/tags/v1.4.0'];
const TEMPLATE = readFileSync(new URL('../../tests/fixtures/compose.yaml', import.meta.url), 'utf8');

/** The findings on the host, in their order. */
const SEVEN = ['buildx', 'git', 'tag-on-remote', 'compose-template', 'repo-access', 'registry-access', 'registry-login'];

/** What a reader on the host has no use for: another way in, a file that is not there, a folder that holds no clone. */
const ELSEWHERE = /ssh|sftp|package\.json|undefined|git fetch|the app's folder|service-deploy check|check again|run the check/i;

type Answer = Partial<CommandResult>;

/** What this machine and the remotes answer; a key left out keeps the answer that leaves no gap. */
interface Machine {
  readonly buildx?: Answer;
  readonly git?: Answer;
  readonly tag?: Answer;
  readonly anonymous?: Answer;
  readonly tagHere?: Answer;
  readonly template?: Answer;
  readonly manifest?: Answer;
  /** Whether this machine's Docker config holds a login. */
  readonly login?: boolean;
  readonly token?: string;
}

const FOUND: Answer = { stdout: `${'a'.repeat(40)}\trefs/tags/v1.4.0\n` };
const NO_ANSWER: Answer = { exitCode: 128, stderr: 'fatal: could not read Username\n' };

const folders: string[] = [];

function scratch(): string {
  const folder = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  folders.push(folder);
  return folder;
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

function envOf({ login = true, token }: Machine): Record<string, string | undefined> {
  const folder = scratch();
  if (login) writeFileSync(join(folder, 'config.json'), JSON.stringify({ auths: { [REGISTRY]: { auth: SECRET } } }));
  // An alias that is set all the same is the operator's own, and nothing here may use it.
  return { DOCKER_CONFIG: folder, GIT_AUTH_TOKEN: token, DEPLOY_SSH_HOST: 'deploy-host' };
}

/** Answers what the host asks itself, and refuses every `ssh` and every search of tracked files. */
function fakeMachine(machine: Machine = {}) {
  return createFakeRunner([
    { when: 'docker buildx version', answer: machine.buildx ?? {} },
    { when: 'git --version', answer: machine.git ?? {} },
    { when: 'git ls-remote', answer: machine.tag ?? FOUND },
    { when: /^git -c credential\.helper= .* ls-remote /, answer: machine.anonymous ?? FOUND },
    { when: 'git rev-parse', answer: machine.tagHere ?? {} },
    { when: 'git show', answer: machine.template ?? { stdout: TEMPLATE } },
    { when: 'docker --debug manifest inspect', answer: machine.manifest ?? {} },
  ]);
}

async function run(machine: Machine = {}, clone: TagClone = CLONE) {
  const fake = fakeMachine(machine);
  const findings = await checkLocal(fake.run, INPUT, envOf(machine), clone);
  expect(fake.unscripted).toEqual([]);
  expect(findings.map(({ name }) => name)).toEqual(SEVEN);
  for (const { status, fix } of findings) expect(Boolean(fix)).toBe(status !== 'ok');
  expect(JSON.stringify(findings)).not.toMatch(ELSEWHERE);
  return { findings, calls: fake.calls, troubles: findings.filter(({ status }) => status !== 'ok') };
}

/** The only finding that is not `ok`. */
async function onlyTrouble(machine: Machine, clone?: TagClone) {
  const { troubles } = await run(machine, clone);
  expect(troubles).toHaveLength(1);
  return troubles[0]!;
}

const isTemplateRead = ({ args }: Command) => args[0] === 'rev-parse' || args[0] === 'show';

describe('checkLocal on the host', () => {
  it('has seven findings and no gap on a machine that is ready', async () => {
    const { findings } = await run();

    expect(findings.map(({ name, status }) => `${name}: ${status}`)).toEqual(SEVEN.map((name) => `${name}: ok`));
  });

  it('sends no ssh and no search of tracked files, and reads the template in the clone', async () => {
    const { calls } = await run({ token: SECRET });

    expect(calls.map(({ program, args, cwd }) => [cwd, program, ...args])).toEqual([
      [undefined, 'docker', 'buildx', 'version'],
      [undefined, 'git', '--version'],
      [undefined, 'git', ...LOOKUP],
      [undefined, 'git', '-c', 'credential.helper=', '-c', `http.${REPO}.extraHeader=`, '-c', `url.${REPO}.insteadOf=${REPO}`, ...LOOKUP],
      [CLONE.folder, 'git', 'rev-parse', '--verify', '--quiet', 'refs/tags/v1.4.0'],
      [CLONE.folder, 'git', 'show', 'refs/tags/v1.4.0:./deploy/compose.yaml'],
      [undefined, 'docker', '--debug', 'manifest', 'inspect', IMAGE],
    ]);
    expect(calls.every(({ timeoutMs }) => timeoutMs === QUICK_TIMEOUT_MS)).toBe(true);
    // The token is in the tag's lookup alone, and only in its environment.
    expect(calls.filter((call) => JSON.stringify(call).includes(ENCODED)).map(({ args }) => args)).toEqual([LOOKUP]);
    expect(JSON.stringify(calls.map(({ args }) => args))).not.toContain(ENCODED);
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  it('names every gap in one run', async () => {
    const { troubles } = await run({
      buildx: { exitCode: 1 },
      git: { exitCode: 1 },
      tag: { exitCode: 2 },
      anonymous: NO_ANSWER,
      tagHere: { exitCode: 1 },
      template: { exitCode: 128 },
      manifest: { exitCode: 1, stderr: 'denied: requested access to the resource is denied\n' },
      login: false,
    });

    expect(troubles.map(({ name, status }) => `${name}: ${status}`)).toEqual(SEVEN.map((name) => `${name}: gap`));
  });

  it.each([1, 2, 124, 127, 128, 255])('sends the reader nowhere else, and quotes nothing, when every command ends with %i', async (exitCode) => {
    const text = `${SECRET}\nAuthorization: Basic ${ENCODED}\n`;
    const answer: Answer = { exitCode, stdout: text, stderr: text };
    for (const token of [SECRET, undefined]) {
      // `run` holds the texts against what has no place on the host.
      const { findings, troubles } = await run({
        buildx: answer, git: answer, tag: answer, anonymous: answer, tagHere: answer, template: answer, manifest: answer, login: false, ...(token && { token }),
      });

      expect(troubles.length).toBeGreaterThan(4);
      for (const form of [SECRET, ENCODED]) expect(JSON.stringify(findings)).not.toContain(form);
    }
  });

  it('refuses an input without an alias that comes without a clone, before any command', async () => {
    const fake = fakeMachine();

    await expect(checkLocal(fake.run, INPUT, envOf({}))).rejects.toThrow('no ssh alias');
    expect(fake.calls).toEqual([]);
  });
});

describe('the tag on the remote, asked by the host', () => {
  it('has to be pushed from a clone, since the host holds none', async () => {
    const { name, detail, fix } = await onlyTrouble({ tag: { exitCode: 2 } });

    expect(name).toBe('tag-on-remote');
    expect(detail).toContain('v1.4.0 is not on the app\'s remote');
    expect(fix).toContain('from a clone of the app\'s repo');
    expect(fix).toContain('git push origin v1.4.0');
  });

  it.each([['with the token', SECRET], ['without a token', '']])('names the apps file for a repo that gave no answer %s', async (_how, token) => {
    const { name, fix } = await onlyTrouble({ tag: NO_ANSWER, token });

    expect(name).toBe('tag-on-remote');
    expect(fix).toContain('"repository" in the apps file');
    expect(fix?.includes('GIT_AUTH_TOKEN')).toBe(token !== '');
  });
});

describe('the template in the clone of the tag', () => {
  it('is a gap with the reason when there is no clone, and no git looks for one', async () => {
    const { calls, troubles } = await run({}, { reason: REASON });

    expect(calls.filter(isTemplateRead)).toEqual([]);
    expect(calls).toHaveLength(5);
    expect(troubles).toEqual([{
      name: 'compose-template',
      status: 'gap',
      detail: `deploy/compose.yaml of the tag v1.4.0 could not be read: ${REASON}`,
      fix: expect.stringContaining('start the deploy again'),
    }]);
  });

  it.each<[string, Machine, string, string]>([
    ['the clone does not hold the tag', { tagHere: { exitCode: 1 }, template: { exitCode: 128 } }, 'v1.4.0 is not in this clone', 'start the deploy again'],
    ['the folder is no repo', { tagHere: { exitCode: 128 }, template: { exitCode: 128 } }, 'git could not read a repo', 'start the deploy again'],
    ['git is too slow', { template: { exitCode: 124 } }, 'git did not answer in time', 'start the deploy again'],
    ['the tag holds no template', { template: { exitCode: 128 } }, 'no deploy/compose.yaml in the tag', 'to the app\'s repo'],
    ['the template cannot be filled in', { template: { stdout: '' } }, 'top-level "name"', 'deploy a tag that holds the change'],
  ])('is a gap that says how to go on from the host when %s', async (_when, machine, reason, next) => {
    const { name, detail, fix } = await onlyTrouble(machine);

    expect(name).toBe('compose-template');
    expect(detail).toContain(reason);
    expect(fix).toContain(next);
  });

  it('does not call the tag missing when the folder of the clone is gone', async () => {
    // The runner answers with 1 for such a folder, and git with 1 for a tag that is not there.
    const { finding, text } = await readTemplate(createRunner(), INPUT, { folder: join(scratch(), 'gone') });

    expect(text).toBeUndefined();
    expect(finding.status).toBe('gap');
    expect(finding.detail).toContain('the folder of the clone could not be used');
    expect(finding.detail).not.toContain('is not in this clone');
    expect(JSON.stringify(finding)).not.toMatch(ELSEWHERE);
  });

  it('is read by the real git in the folder of the clone, wherever the deploy runs', async () => {
    const folder = scratch();
    const real = createRunner();
    const isolated: Runner = (command) => real({
      ...command,
      // Nothing of the machine that runs the test, nor of a hook's repo.
      env: {
        ...command.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: undefined,
        GIT_CONFIG_PARAMETERS: undefined,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
      },
    });
    const setUp = async (...args: readonly string[]) => {
      expect(await isolated({ ...gitCommand(args), cwd: folder })).toMatchObject({ exitCode: 0 });
    };
    // No tag of this package's own repo has the name, so a git that ran here would find none.
    const tag = 'v0.0.0-on-host-test';
    mkdirSync(join(folder, 'deploy'));
    writeFileSync(join(folder, 'deploy', 'compose.yaml'), TEMPLATE);
    await setUp('init', '--quiet');
    await setUp('add', '--all');
    await setUp('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--message', 'template');
    await setUp('tag', tag);

    expect(await readTemplate(isolated, { ...INPUT, tag }, { folder })).toEqual({ finding: expect.objectContaining({ status: 'ok' }), text: TEMPLATE });
    // The control: without the clone the same two commands run in this process's own folder.
    expect((await readTemplate(isolated, { ...INPUT, tag }, undefined)).finding.status).toBe('gap');
  });
});
