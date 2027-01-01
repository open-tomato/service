import type { InputSource } from '../input.js';
import type { Command, CommandResult, Runner } from '../runner.js';

import { describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { FAKE_SSH_HOST } from '../../tests/fake-host.js';
import { createFakeRunner } from '../../tests/fake-runner.js';
import { BASE_VERSION } from '../input.js';

import { build } from './build.js';

const REGISTRY = 'registry.example.com:5000';
const REPO = 'https://git.example.com/acme/orders-app.git';
const TAG = 'v1.4.0';
const SECRET = 'fake-token-abcd';
const BASE = `${REGISTRY}/open-tomato/service-base:${BASE_VERSION}`;
const IMAGE = `${REGISTRY}/open-tomato/orders:${TAG}`;

type Answer = Partial<CommandResult>;

/** What no record may hold on the host itself: `undefined` is a missing alias in a text. */
const REMOTE_WORDS = /ssh|sftp|package\.json|undefined/i;

describe.each(MODES)('the build step %s', (_mode, sshHost) => {
  const onHost = sshHost === undefined;
  const PUBLIC: InputSource = {
    tag: TAG,
    manifest: { name: '@acme/orders', repository: REPO },
    env: {
      ...(!onHost && { DEPLOY_SSH_HOST: FAKE_SSH_HOST }),
      DEPLOY_REGISTRY: REGISTRY,
      DEPLOY_ROOT: '/srv/apps',
      DEPLOY_PROXY_NETWORK: 'proxy-net',
    },
    ...(onHost && { onHost: { folder: '/srv/clones/orders' } }),
  };

  function withToken(token: string): InputSource {
    return { ...PUBLIC, env: { ...PUBLIC.env, GIT_AUTH_TOKEN: token } };
  }

  const PRIVATE = withToken(SECRET);

  /** Runs the step against a build that answers as given. */
  async function runStep(answer: Answer = {}, source: InputSource = PUBLIC) {
    const fake = createFakeRunner([{ when: 'docker buildx build', answer }]);
    const record = await build(fake.run, source);
    // The step catches what a runner throws, so an unscripted command would not fail a test by itself.
    expect(fake.unscripted).toEqual([]);
    if (onHost) expect(JSON.stringify(record)).not.toMatch(REMOTE_WORDS);
    return { record, ...fake };
  }

  /** The detail of the one finding of a build that failed with `stderr`. */
  async function failedDetail(stderr: string, source: InputSource = PUBLIC): Promise<string> {
    const { record } = await runStep({ exitCode: 1, stderr }, source);
    expect(record.status).toBe('failed');
    expect(record.findings).toHaveLength(1);
    return record.findings[0]?.detail ?? '';
  }

  function expectedBuild(secretArgs: readonly string[], token: string | undefined): Command {
    return {
      program: 'docker',
      args: [
        'buildx',
        'build',
        '--builder',
        'default',
        ...secretArgs,
        '--build-arg',
        `BASE_IMAGE=${BASE}`,
        '--build-arg',
        `APP_VERSION=${TAG}`,
        '--tag',
        IMAGE,
        `${REPO}#refs/tags/${TAG}`,
      ],
      env: {
        DOCKER_HOST: onHost
          ? undefined
          : `ssh://${FAKE_SSH_HOST}`,
        DOCKER_CONTEXT: undefined,
        BUILDX_BUILDER: undefined,
        GIT_AUTH_TOKEN: token,
      },
    };
  }

  describe('the build', () => {
    it('runs on the host from the repo at the tag, on the base, under the app\'s registry name', async () => {
      const { record, calls, streamed } = await runStep();
      expect(calls).toStrictEqual([expectedBuild([], undefined)]);
      expect(streamed).toEqual(calls);
      expect(record).toMatchObject({ step: 'build', status: 'done', images: [IMAGE] });
      expect(record.summary).toContain(`orders at ${TAG}`);
      expect(record.findings.map(({ status }) => status)).toEqual(['ok']);
    });
  });

  describe('GIT_AUTH_TOKEN', () => {
    it('travels as a build secret, read from the environment', async () => {
      const { calls } = await runStep({}, PRIVATE);
      expect(calls).toStrictEqual([expectedBuild(['--secret', 'id=GIT_AUTH_TOKEN'], SECRET)]);
    });

    it('is no secret when it is set but empty', async () => {
      const { calls } = await runStep({}, withToken(''));
      expect(calls).toStrictEqual([expectedBuild([], undefined)]);
    });

    it.each<[string, Answer]>([
      ['a build', { stderr: SECRET }],
      ['a failed build', { exitCode: 1, stdout: SECRET, stderr: `fatal: ${SECRET}\n` }],
      ['a failed build that wrote to stdout only', { exitCode: 1, stdout: `fatal: ${SECRET}\n` }],
    ])('reaches no argument and no record of %s', async (_what, answer) => {
      const { record, calls } = await runStep(answer, PRIVATE);
      expect(calls).toHaveLength(1);
      expect(JSON.stringify([record, calls.map(({ args }) => args)])).not.toContain(SECRET);
    });
  });

  describe('a failed build', () => {
    it('fails the step, names the app and its tag, and quotes the end of the output', async () => {
      const { record } = await runStep({ exitCode: 1, stderr: '#5 [2/4] RUN bun install\nERROR: failed to solve: exit code: 1\n' });
      expect(record).toMatchObject({ step: 'build', status: 'failed', images: [] });
      expect(record.summary).toBe(`orders could not be built at ${TAG}: the build failed`);
      expect(record.findings).toEqual([expect.objectContaining({ name: 'app-build', status: 'gap', fix: expect.any(String) })]);
      expect(record.findings[0]?.detail).toMatch(/\n#5 \[2\/4\] RUN bun install\nERROR: failed to solve: exit code: 1$/);
    });

    it('quotes the last 30 lines only', async () => {
      const lines = Array.from({ length: 31 }, (_, index) => `line-${index + 1}.`);
      const detail = await failedDetail(`${lines.join('\n')}\n`);
      expect(detail.split('\n').slice(1)).toEqual(lines.slice(1));
    });

    it('quotes no more than the last 4000 characters', async () => {
      const detail = await failedDetail(`<${'x'.repeat(3999)}>\n`);
      expect(detail.split('\n')[1]).toBe(`${'x'.repeat(3999)}>`);
    });

    it('quotes stdout when stderr is empty, and says so when both are', async () => {
      const { record } = await runStep({ exitCode: 1, stdout: 'only here\n' });
      expect(record.findings[0]?.detail).toMatch(/\nonly here$/);
      expect(await failedDetail('')).toContain('wrote no output');
    });

    it.each<[string, string, string]>([
      ['as it is', SECRET, `fatal: ${SECRET} refused`],
      ['with the newline of the file it was read from', `${SECRET}\n`, `fatal: ${SECRET} refused`],
      ['percent-encoded', 'fake/token+abcd', 'fatal: https://git.example.com/?token=fake%2Ftoken%2Babcd refused'],
      [
        'in the header that BuildKit gives git',
        SECRET,
        `fatal: Authorization: basic ${Buffer.from(`x-access-token:${SECRET}`).toString('base64')} refused`,
      ],
    ])('has the token removed from the quote %s', async (_what, token, line) => {
      const detail = await failedDetail(`${line}\n`, withToken(token));
      expect(detail).toContain('***');
      expect(detail).toMatch(/\nfatal: .*refused$/);
      for (const form of [token.trim(), encodeURIComponent(token.trim()), Buffer.from(`x-access-token:${token.trim()}`).toString('base64')]) {
        expect(detail).not.toContain(form);
      }
    });

    it('leaves no half of a token that the cut falls in', async () => {
      // Cut before the removal, the quote would open with the token's second half.
      const detail = await failedDetail(`${SECRET}${'x'.repeat(3995)}\n`, PRIVATE);
      expect(detail).not.toContain('abcd');
      expect(detail).toContain('xxx');
    });

    it.each([
      [PUBLIC, 'for a private repo, set GIT_AUTH_TOKEN'],
      [PRIVATE, 'GIT_AUTH_TOKEN can read'],
    ])('says in its fix what to do about access to the repo (%#)', async (source, advice) => {
      const { record } = await runStep({ exitCode: 1, stderr: 'fatal\n' }, source);
      expect(record.findings[0]?.fix).toContain(advice);
      expect(record.findings[0]?.fix).toContain(`refs/tags/${TAG}`);
      expect(record.findings[0]?.fix).toMatch(onHost
        ? /holds \S+ and that "docker buildx version" answers on this machine$/
        : /answers on this machine and that "ssh deploy-host" logs in without a prompt$/);
    });

    it.each<[string, Answer, string]>([
      // On the host itself Docker opens no ssh, so these words come from what it ran.
      onHost
        ? ['a command ends with 255', { exitCode: 1, stderr: 'the command exited with exit status 255\n' }, 'the build failed']
        : [
          'the host cannot be reached',
          { exitCode: 1, stderr: 'command [ssh -T -- deploy-host docker system dial-stdio] has exited with exit status 255\n' },
          'the ssh connection to the host failed',
        ],
      ['docker is missing', { exitCode: 127, stderr: 'docker: could not be started (ENOENT)\n' }, 'docker could not be started'],
    ])('says so when %s', async (_what, answer, reason) => {
      const { record } = await runStep(answer);
      expect(record.summary).toContain(reason);
    });

    it('is a record too when the runner throws, without the error\'s text', async () => {
      const run: Runner = () => Promise.reject(new Error(SECRET));
      const record = await build(run, PRIVATE);
      expect(record.findings.at(-1)?.fix).toContain(onHost
        ? 'start the deploy again'
        : 'run the step again');
      if (onHost) expect(JSON.stringify(record)).not.toMatch(REMOTE_WORDS);
      expect(record).toMatchObject({ step: 'build', status: 'failed', images: [] });
      expect(record.findings.map(({ name }) => name)).toEqual(['app-build']);
      expect(JSON.stringify(record)).not.toContain(SECRET);
    });
  });

  describe('the input', () => {
    const bad = 'x; rm -rf /';

    it.each<[string, InputSource]>([
      ['tag', { ...PUBLIC, tag: bad }],
      ['tag', { ...PUBLIC, tag: undefined }],
      ['app-id', { ...PUBLIC, manifest: { name: bad, repository: REPO } }],
      ['repo-url', { ...PUBLIC, manifest: { name: 'orders', repository: `${REPO}#${bad}` } }],
      ...(onHost
        ? []
        : [['ssh-host', { ...PUBLIC, env: { ...PUBLIC.env, DEPLOY_SSH_HOST: bad } }] as [string, InputSource]]),
      ['registry', { ...PUBLIC, env: { ...PUBLIC.env, DEPLOY_REGISTRY: bad } }],
      ['deploy-root', { ...PUBLIC, env: { ...PUBLIC.env, DEPLOY_ROOT: bad } }],
      ['proxy-network', { ...PUBLIC, env: { ...PUBLIC.env, DEPLOY_PROXY_NETWORK: bad } }],
    ])('fails the step before any command when the %s cannot be used (%#)', async (name, source) => {
      const { record, calls } = await runStep({}, source);
      expect(calls).toEqual([]);
      expect(record).toMatchObject({ step: 'build', status: 'failed', images: [] });
      expect(record.findings.map((finding) => finding.name)).toEqual([name]);
      expect(JSON.stringify(record)).not.toContain(bad);
    });
  });
});
