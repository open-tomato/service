import type { Command, CommandResult, Runner } from '../runner.js';
import type { BuildBaseSource } from './build-base.js';

import { describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { FAKE_SSH_HOST } from '../../tests/fake-host.js';
import { createFakeRunner } from '../../tests/fake-runner.js';
import { dockerCommand, QUICK_TIMEOUT_MS } from '../commands.js';
import { BASE_VERSION } from '../input.js';

import { buildBase } from './build-base.js';

const REGISTRY = 'registry.example.com:5000';
const SECRET = 'fake-token-abcd';
const IMAGE = `${REGISTRY}/open-tomato/service-base:${BASE_VERSION}`;
const RELEASE_TAG = `@open-tomato/service-base@${BASE_VERSION}`;

const INSPECT = 'docker --debug manifest inspect';
const BUILD = 'docker buildx build';

type Answer = Partial<CommandResult>;

/** What no record may hold on the host itself: `undefined` is a missing alias in a text. */
const REMOTE_WORDS = /ssh|sftp|package\.json|undefined/i;

const HELD: Answer = { stdout: '{}\n' };
const UNKNOWN: Answer = {
  exitCode: 1,
  stderr: `level=debug msg="continuing on error (errcode.Errors) manifest unknown: manifest unknown"\nno such manifest: ${IMAGE}\n`,
};
const FAILED_BUILD: Answer = { exitCode: 1, stderr: `ERROR: failed to build: ${SECRET}\n` };

describe.each(MODES)('the build-base step %s', (_mode, sshHost) => {
  const onHost = sshHost === undefined;
  const SOURCE: BuildBaseSource = {
    manifest: { name: 'orders', repository: 'https://git.example.com/acme/orders-app.git' },
    env: {
      ...(!onHost && { DEPLOY_SSH_HOST: FAKE_SSH_HOST }),
      DEPLOY_REGISTRY: REGISTRY,
      DEPLOY_ROOT: '/srv/apps',
      DEPLOY_PROXY_NETWORK: 'proxy-net',
      GIT_AUTH_TOKEN: SECRET,
    },
    ...(onHost && { onHost: { folder: '/srv/clones/orders' } }),
  };

  /** Runs the step against a registry and a build that answer as given. */
  async function runStep(manifest: Answer, build: Answer = {}, source: BuildBaseSource = SOURCE) {
    const fake = createFakeRunner([{ when: INSPECT, answer: manifest }, { when: BUILD, answer: build }]);
    const record = await buildBase(fake.run, source);
    // The step catches what a runner throws, so an unscripted command would not fail a test by itself.
    expect(fake.unscripted).toEqual([]);
    if (onHost) expect(JSON.stringify(record)).not.toMatch(REMOTE_WORDS);
    return { record, ...fake };
  }

  function isBuild({ args }: Command): boolean {
    return args.includes('build');
  }

  describe('a base the registry holds', () => {
    it('is skipped, with no build command', async () => {
      const { record, calls } = await runStep(HELD);
      expect(record).toMatchObject({ step: 'build-base', status: 'skipped', images: [IMAGE] });
      expect(record.summary).toContain(`already holds service-base ${BASE_VERSION}`);
      expect(calls).toStrictEqual([
        dockerCommand(['--debug', 'manifest', 'inspect', IMAGE], { timeoutMs: QUICK_TIMEOUT_MS }),
      ]);
    });
  });

  describe('a base the registry does not hold', () => {
    it('is built on the host from the release tag, under its registry name', async () => {
      const { record, calls } = await runStep(UNKNOWN);
      expect(calls.filter(isBuild)).toStrictEqual([{
        program: 'docker',
        args: [
          'buildx',
          'build',
          '--builder',
          'default',
          '--tag',
          IMAGE,
          `https://github.com/open-tomato/service.git#refs/tags/${RELEASE_TAG}:images/service-base`,
        ],
        env: {
          DOCKER_HOST: onHost
            ? undefined
            : `ssh://${FAKE_SSH_HOST}`,
          DOCKER_CONTEXT: undefined,
          BUILDX_BUILDER: undefined,
          GIT_AUTH_TOKEN: undefined,
        },
      }]);
      expect(record).toMatchObject({ step: 'build-base', status: 'done', images: [IMAGE] });
      expect(record.summary).toContain('the registry does not hold it yet');
      expect(record.findings.map(({ status }) => status)).toEqual(['ok']);
    });

    it('shows the output of the build as it runs, and not that of the lookup', async () => {
      const { calls, streamed } = await runStep(UNKNOWN);
      expect(calls).toHaveLength(2);
      expect(streamed).toEqual(calls.filter(isBuild));
    });
  });

  describe('a registry that cannot be asked', () => {
    it.each<[string, Answer, string]>([
      ['is unreachable', { exitCode: 1, stderr: 'dial tcp 192.0.2.10:5000: connect: no route to host\n' }, 'gave no usable answer'],
      ['does not answer in time', { exitCode: 124, stderr: 'docker: stopped after 30000 ms without an end\n' }, 'did not answer in time'],
      [
        'refuses this machine, which Docker reports as an unknown manifest',
        { exitCode: 1, stderr: `level=debug msg="unauthorized: authentication required"\nno such manifest: ${IMAGE}\n` },
        'refused this machine',
      ],
      [
        'has no https, which Docker reports as an unknown manifest',
        { exitCode: 1, stderr: `level=debug msg="http: server gave HTTP response to HTTPS client"\nno such manifest: ${IMAGE}\n` },
        'does not speak https',
      ],
    ])('still has the base built when it %s, and the summary says so', async (_what, manifest, reason) => {
      const { record, calls } = await runStep(manifest);
      expect(calls.filter(isBuild)).toHaveLength(1);
      expect(record).toMatchObject({ status: 'done', images: [IMAGE] });
      expect(record.summary).toContain('the registry could not be asked');
      expect(record.summary).toContain(reason);
      expect(record.summary).not.toContain('does not hold it yet');
      expect(record.findings).toEqual([expect.objectContaining({ status: 'warning', fix: expect.any(String) })]);
    });
  });

  describe('a failed build', () => {
    it('fails the step and names the release tag', async () => {
      const { record } = await runStep(UNKNOWN, FAILED_BUILD);
      expect(record).toMatchObject({ step: 'build-base', status: 'failed', images: [] });
      expect(record.summary).toContain(RELEASE_TAG);
      expect(record.findings.at(-1)).toMatchObject({ name: 'base-build', status: 'gap' });
      expect(record.findings.at(-1)?.fix).toContain(`refs/tags/${RELEASE_TAG}`);
      expect(record.findings.at(-1)?.fix).toMatch(onHost
        ? /lists the tag and that "docker buildx version" answers on this machine$/
        : /answers on this machine and that "ssh deploy-host" logs in without a prompt$/);
    });

    it('still says that the registry could not be asked', async () => {
      const { record } = await runStep({ exitCode: 1, stderr: 'connection refused\n' }, FAILED_BUILD);
      expect(record.status).toBe('failed');
      expect(record.findings.map(({ status }) => status)).toEqual(['warning', 'gap']);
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
    ])('says so when %s, and still names the tag', async (_what, build, reason) => {
      const { record } = await runStep(UNKNOWN, build);
      expect(record.summary).toContain(reason);
      expect(record.summary).toContain(RELEASE_TAG);
    });

    it('is a record too when the runner throws, without the error\'s text', async () => {
      const run: Runner = () => Promise.reject(new Error(SECRET));
      const record = await buildBase(run, SOURCE);
      expect(record.findings.at(-1)?.fix).toContain(onHost
        ? 'start the deploy again'
        : 'run the step again');
      if (onHost) expect(JSON.stringify(record)).not.toMatch(REMOTE_WORDS);
      expect(record).toMatchObject({ step: 'build-base', status: 'failed', images: [] });
      expect(record.summary).toContain(RELEASE_TAG);
      expect(JSON.stringify(record)).not.toContain(SECRET);
    });
  });

  describe('GIT_AUTH_TOKEN', () => {
    it.each<[string, Answer, Answer]>([
      ['a skipped base', HELD, {}],
      ['a built one', UNKNOWN, {}],
      ['a failed build', UNKNOWN, FAILED_BUILD],
    ])('reaches no command and no record of %s', async (_what, manifest, build) => {
      const { record, calls } = await runStep(manifest, build);
      expect(calls.length).toBeGreaterThan(0);
      for (const { args, env } of calls) {
        expect(args).not.toContain('--secret');
        // The variable has to be there as undefined: that is what removes the operator's own.
        expect(env).toHaveProperty('GIT_AUTH_TOKEN', undefined);
      }
      expect(JSON.stringify([record, calls])).not.toContain(SECRET);
    });
  });

  describe('the input', () => {
    it.each<readonly [string, string]>([
      ['DEPLOY_REGISTRY', 'registry'],
      ...(onHost
        ? []
        : [['DEPLOY_SSH_HOST', 'ssh-host'] as const]),
      ['DEPLOY_ROOT', 'deploy-root'],
      ['DEPLOY_PROXY_NETWORK', 'proxy-network'],
    ])('fails the step before any command when %s cannot be used', async (setting, name) => {
      const bad = 'x; rm -rf /';
      const { record, calls } = await runStep(HELD, {}, { ...SOURCE, env: { ...SOURCE.env, [setting]: bad } });
      expect(calls).toEqual([]);
      expect(record).toMatchObject({ step: 'build-base', status: 'failed', images: [] });
      expect(record.findings.map((finding) => finding.name)).toEqual([name]);
      expect(JSON.stringify(record)).not.toContain(bad);
    });

    if (onHost) {
      it('is good on the host whatever DEPLOY_SSH_HOST holds', async () => {
        const { record, calls } = await runStep(UNKNOWN, {}, { ...SOURCE, env: { ...SOURCE.env, DEPLOY_SSH_HOST: 'x; rm -rf /' } });
        expect(record.status).toBe('done');
        expect(calls.filter(isBuild).map(({ env }) => env?.['DOCKER_HOST'])).toEqual([undefined]);
      });
    }

    it('is checked for the app too, as check does', async () => {
      const { record, calls } = await runStep(HELD, {}, { ...SOURCE, manifest: {} });
      expect(calls).toEqual([]);
      expect(record.summary).toContain('2 input values');
      expect(record.findings.map((finding) => finding.name)).toEqual(['app-id', 'repo-url']);
    });
  });
});
