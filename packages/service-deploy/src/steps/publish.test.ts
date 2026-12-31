import type { InputSource } from '../input.js';
import type { Command, CommandResult, Runner } from '../runner.js';

import { describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { FAKE_SSH_HOST } from '../../tests/fake-host.js';
import { createFakeRunner } from '../../tests/fake-runner.js';
import { dockerCommand, QUICK_TIMEOUT_MS } from '../commands.js';
import { BASE_VERSION } from '../input.js';

import { publish } from './publish.js';

const REGISTRY = 'registry.example.com:5000';
const TAG = 'v1.4.0';
const SECRET = 'fake-token-abcd';
const BASE = `${REGISTRY}/open-tomato/service-base:${BASE_VERSION}`;
const IMAGE = `${REGISTRY}/open-tomato/orders:${TAG}`;

type Answer = Partial<CommandResult>;

/** What no record may hold on the host itself: `undefined` is a missing alias in a text. */
const REMOTE_WORDS = /ssh|sftp|package\.json|undefined/i;

const HELD: Answer = { stdout: '{}\n' };
const UNKNOWN: Answer = { exitCode: 1, stderr: `no such manifest: ${BASE}\n` };

describe.each(MODES)('the publish step %s', (_mode, sshHost) => {
  const onHost = sshHost === undefined;
  const SOURCE: InputSource = {
    tag: TAG,
    manifest: { name: '@acme/orders', repository: 'https://git.example.com/acme/orders-app.git' },
    env: {
      ...(!onHost && { DEPLOY_SSH_HOST: FAKE_SSH_HOST }),
      DEPLOY_REGISTRY: REGISTRY,
      DEPLOY_ROOT: '/srv/apps',
      DEPLOY_PROXY_NETWORK: 'proxy-net',
      GIT_AUTH_TOKEN: SECRET,
    },
    ...(onHost && { onHost: { folder: '/srv/clones/orders' } }),
  };

  interface Answers {
    readonly manifest?: Answer;
    readonly base?: Answer;
    readonly app?: Answer;
  }

  /** Runs the step against a registry and pushes that answer as given. */
  async function runStep({ manifest = UNKNOWN, base = {}, app = {} }: Answers = {}, source: InputSource = SOURCE) {
    const fake = createFakeRunner([
      { when: 'docker --debug manifest inspect', answer: manifest },
      { when: `docker push ${BASE}`, answer: base },
      { when: `docker push ${IMAGE}`, answer: app },
    ]);
    const record = await publish(fake.run, source);
    // The step catches what a runner throws, so an unscripted command would not fail a test by itself.
    expect(fake.unscripted).toEqual([]);
    if (onHost) expect(JSON.stringify(record)).not.toMatch(REMOTE_WORDS);
    return { record, ...fake };
  }

  /** The gap of an app push that failed with `stderr`. */
  async function failedPush(stderr: string) {
    const { record } = await runStep({ manifest: HELD, app: { exitCode: 1, stderr } });
    expect(record).toMatchObject({ step: 'publish', status: 'failed', images: [] });
    const finding = record.findings.at(-1);
    expect(finding).toMatchObject({ name: 'app-push', status: 'gap' });
    return { summary: record.summary, detail: finding?.detail ?? '', fix: finding?.fix ?? '' };
  }

  function expectedPush(image: string): Command {
    return {
      program: 'docker',
      args: ['push', image],
      env: {
        DOCKER_HOST: onHost
          ? undefined
          : `ssh://${FAKE_SSH_HOST}`,
        DOCKER_CONTEXT: undefined,
        BUILDX_BUILDER: undefined,
        GIT_AUTH_TOKEN: undefined,
      },
    };
  }

  const LOOKUP = dockerCommand(['--debug', 'manifest', 'inspect', BASE], { timeoutMs: QUICK_TIMEOUT_MS });

  describe('the pushes', () => {
    it('send the base and then the app from the host, once the registry was asked for the base', async () => {
      const { record, calls, streamed } = await runStep();
      expect(calls).toStrictEqual([LOOKUP, expectedPush(BASE), expectedPush(IMAGE)]);
      expect(streamed).toEqual(calls.slice(1));
      expect(record).toMatchObject({ step: 'publish', status: 'done', images: [BASE, IMAGE] });
      expect(record.summary).toBe(`pushed service-base ${BASE_VERSION} and orders ${TAG}`);
      expect(record.findings.map(({ name, status }) => [name, status])).toEqual([
        ['base-in-registry', 'ok'],
        ['base-push', 'ok'],
        ['app-push', 'ok'],
      ]);
    });

    it('leave out a base the registry already holds', async () => {
      const { record, calls } = await runStep({ manifest: HELD });
      expect(calls).toStrictEqual([LOOKUP, expectedPush(IMAGE)]);
      expect(record).toMatchObject({ status: 'done', images: [IMAGE] });
      expect(record.summary).toBe(`pushed orders ${TAG}; the registry already holds service-base ${BASE_VERSION}`);
      expect(record.findings.map(({ name }) => name)).toEqual(['base-in-registry', 'app-push']);
    });

    it.each<[string, Answer, string]>([
      ['gives no usable answer', { exitCode: 1, stderr: 'dial tcp 192.0.2.10:5000: connect: no route to host\n' }, 'it gave no usable answer'],
      ['refuses this machine', { exitCode: 1, stderr: `level=debug msg="unauthorized: authentication required"\nno such manifest: ${BASE}\n` }, 'it refused this machine'],
    ])('include the base, with a warning, when the registry %s', async (_what, manifest, reason) => {
      const { record, calls } = await runStep({ manifest });
      expect(calls).toHaveLength(3);
      expect(record).toMatchObject({ status: 'done', images: [BASE, IMAGE] });
      expect(record.findings[0]).toMatchObject({ name: 'base-in-registry', status: 'warning', fix: expect.any(String) });
      expect(record.findings[0]?.detail).toContain(reason);
    });
  });

  describe('a failed push', () => {
    const FAILED: Answer = { exitCode: 1, stderr: 'something else\n' };

    it('of the base stops the step before the app and names the base', async () => {
      const { record, calls } = await runStep({ base: FAILED });
      expect(calls).toStrictEqual([LOOKUP, expectedPush(BASE)]);
      expect(record).toMatchObject({ step: 'publish', status: 'failed', images: [] });
      expect(record.summary).toBe(`${BASE} could not be pushed: the push failed`);
      expect(record.findings.map(({ name, status }) => [name, status])).toEqual([['base-in-registry', 'ok'], ['base-push', 'gap']]);
      expect(record.findings.at(-1)?.detail).toContain(BASE);
    });

    it('of the app names the app, and keeps the base that was pushed', async () => {
      const { record } = await runStep({ app: FAILED });
      expect(record).toMatchObject({ status: 'failed', images: [BASE] });
      expect(record.summary).toContain(IMAGE);
      expect(record.summary).not.toContain(BASE);
    });
  });

  // Docker 29.1.3 printed these for a scratch registry, with its names replaced, except the ones marked "unseen":
  // those are written after Docker's and nginx's known texts, and no push here gave them.
  describe('the reason of a failed push', () => {
    const UPLOAD = 'https://registry.example.com:5000/v2/open-tomato/orders/blobs/uploads/u0?digest=sha256%3A413c';
    const LIMIT = 'upload size limit';

    it.each<[string, string]>([
      ['a 413', `unknown: failed to copy: unexpected status from PUT request to ${UPLOAD}: 413 Payload Too Large\n`],
      ['an unseen 413 of the other image store', 'error parsing HTTP 413 response body: invalid character \'<\' looking for beginning of value: "<html>"\n'],
      ['the unseen words without the number', 'received unexpected HTTP status: Request Entity Too Large\n'],
      ['a reset', `failed commit on ref "x": failed to do request: Put "${UPLOAD}": read tcp 192.0.2.1:49536->192.0.2.10:5000: read: connection reset by peer\n`],
      ['an unseen broken pipe', `failed to do request: Put "${UPLOAD}": write tcp 192.0.2.1:49536->192.0.2.10:5000: write: broken pipe\n`],
      ['an end', `failed commit on ref "x": failed to do request: Put "${UPLOAD}": EOF\n`],
      ['an unseen unexpected end', `Patch "${UPLOAD}": unexpected EOF\n`],
    ])('is the proxy\'s size limit for %s during an upload', async (_what, stderr) => {
      const { summary, detail, fix } = await failedPush(stderr);
      expect(fix).toContain(LIMIT);
      expect(fix).toContain('proxy');
      expect(summary).toMatch(/too large|cut off/);
      // The upload's URL can hold a state token.
      expect(summary + detail + fix).not.toContain('/uploads/');
    });

    it.each<[string, string]>([
      ['no login', 'push access denied, repository does not exist or may require authorization: authorization failed: no basic auth credentials\n'],
      ['a refused account', 'error from registry: denied\n'],
      ['an unseen refused upload', `unexpected status from POST request to ${UPLOAD}: 403 Forbidden\n`],
      ['an unseen missing login', 'unauthorized: authentication required\n'],
      ['an unseen refused account', 'denied: requested access to the resource is denied\n'],
    ])('is the login for %s', async (_what, stderr) => {
      const { summary, fix } = await failedPush(stderr);
      expect(summary).toContain('the registry refused the login');
      expect(fix).toContain(`docker login ${REGISTRY}`);
      expect(fix).not.toContain(LIMIT);
    });

    it('is a lost connection when Docker\'s client only says that its answer ended', async () => {
      const { summary, fix } = await failedPush('unexpected EOF\n');
      expect(summary).toContain('the connection was lost');
      // It can be either end, so the fix names the host first and the proxy too.
      expect(fix).toMatch(new RegExp(`${onHost
        ? '"docker version" answers on this machine'
        : `ssh ${FAKE_SSH_HOST}`}.*${LIMIT}`));
    });

    it.each<[string, string]>([
      ['an unseen mix of a digest, a port and a tag that hold 413', 'Head "https://registry.example.com:413/v2/x/blobs/sha256:413": dial tcp 192.0.2.10:413: connect: connection refused, tag x:413\n'],
      ['a reset before any upload', 'failed to do request: Post "https://registry.example.com:5000/v2/open-tomato/orders/blobs/uploads/": read: connection reset by peer\n'],
      ['another status', `unexpected status from PUT request to ${UPLOAD}: 502 Bad Gateway\n`],
      ['an image the host does not hold', `tag does not exist: ${IMAGE}\n`],
      ['an unseen refusal of Docker\'s socket', 'dial unix /var/run/docker.sock: connect: permission denied\n'],
    ])('is neither for %s', async (_what, stderr) => {
      const { summary, fix } = await failedPush(stderr);
      expect(summary).toBe(`${IMAGE} could not be pushed: the push failed`);
      expect(fix).not.toContain(LIMIT);
      expect(fix).not.toContain('docker login');
    });

    it.each<[string, Answer, string]>([
      // On the host itself Docker opens no ssh, so these words come from what it ran.
      onHost
        ? ['a command ends with 255', { exitCode: 1, stderr: 'the command exited with exit status 255\n' }, 'the push failed']
        : [
          'the host cannot be reached',
          { exitCode: 1, stderr: 'command [ssh -T -- deploy-host docker system dial-stdio] has exited with exit status 255\n' },
          'the ssh connection to the host failed',
        ],
      ['docker is missing', { exitCode: 127, stderr: 'docker: could not be started (ENOENT)\n' }, 'docker could not be started'],
    ])('says so when %s', async (_what, app, reason) => {
      const { record } = await runStep({ app });
      expect(record.summary).toContain(reason);
    });

    // `publish` has no form of its own on the host: only a whole deploy runs there.
    it.each<[string, Answer]>([
      ['docker that is missing', { exitCode: 127, stderr: 'docker: could not be started (ENOENT)\n' }],
      ['a layer that is too large', { exitCode: 1, stderr: 'Payload Too Large\n' }],
      ['a layer that was cut off', { exitCode: 1, stderr: `Put "${UPLOAD}": EOF\n` }],
      ['a refused login', { exitCode: 1, stderr: 'denied: no\n' }],
      ['a lost connection', { exitCode: 1, stderr: 'unexpected EOF\n' }],
    ])('has a fix that says how to go on after %s', async (_what, app) => {
      const { record } = await runStep({ app });
      const fix = record.findings.at(-1)?.fix;
      expect(fix).toContain(onHost
        ? 'start the deploy again'
        : 'publish again');
      if (onHost) expect(fix).not.toContain('publish');
    });
  });

  describe('a runner that throws', () => {
    it('gives a record too, without the error\'s text', async () => {
      const run: Runner = () => Promise.reject(new Error(SECRET));
      const record = await publish(run, SOURCE);
      expect(record.findings.at(-1)?.fix).toContain(onHost
        ? 'start the deploy again'
        : 'run the step again');
      if (onHost) expect(JSON.stringify(record)).not.toMatch(REMOTE_WORDS);
      expect(record).toMatchObject({ step: 'publish', status: 'failed', images: [] });
      expect(record.findings.map(({ status }) => status)).toEqual(['gap']);
      expect(JSON.stringify(record)).not.toContain(SECRET);
    });

    it('after the base was pushed still lists the base', async () => {
      const fake = createFakeRunner([{ when: /inspect/, answer: UNKNOWN }, { when: `docker push ${BASE}` }]);
      const record = await publish(fake.run, SOURCE);
      expect(fake.unscripted).toHaveLength(1);
      expect(record).toMatchObject({ status: 'failed', images: [BASE] });
      expect(record.findings.map(({ name }) => name)).toEqual(['base-in-registry', 'base-push', 'publish']);
    });
  });

  describe('credentials', () => {
    it.each<[string, Answers]>([
      ['a push', { app: { stderr: SECRET } }],
      ['a failed push', { app: { exitCode: 1, stdout: SECRET, stderr: `${SECRET}\n` } }],
      ['a failed lookup', { manifest: { exitCode: 1, stderr: SECRET } }],
    ])('reach no command and no record of %s', async (_what, answers) => {
      const { record, calls } = await runStep(answers);
      expect(calls).toHaveLength(3);
      for (const { env } of calls) {
        // The variable has to be there as undefined: that is what removes the operator's own.
        expect(env).toHaveProperty('GIT_AUTH_TOKEN', undefined);
      }
      expect(JSON.stringify([record, calls])).not.toContain(SECRET);
    });
  });

  describe('the input', () => {
    const bad = 'x; rm -rf /';

    it.each<[string, InputSource]>([
      ['tag', { ...SOURCE, tag: bad }],
      ['tag', { ...SOURCE, tag: undefined }],
      ['app-id', { ...SOURCE, manifest: { ...(SOURCE.manifest as object), name: bad } }],
      ['repo-url', { ...SOURCE, manifest: { name: 'orders', repository: bad } }],
      ...(onHost
        ? []
        : [['ssh-host', { ...SOURCE, env: { ...SOURCE.env, DEPLOY_SSH_HOST: bad } }] as [string, InputSource]]),
      ['registry', { ...SOURCE, env: { ...SOURCE.env, DEPLOY_REGISTRY: bad } }],
      ['deploy-root', { ...SOURCE, env: { ...SOURCE.env, DEPLOY_ROOT: bad } }],
      ['proxy-network', { ...SOURCE, env: { ...SOURCE.env, DEPLOY_PROXY_NETWORK: bad } }],
    ])('fails the step before any command when the %s cannot be used (%#)', async (name, source) => {
      const { record, calls } = await runStep({}, source);
      expect(calls).toEqual([]);
      expect(record).toMatchObject({ step: 'publish', status: 'failed', images: [] });
      expect(record.findings.map((finding) => finding.name)).toEqual([name]);
      expect(JSON.stringify(record)).not.toContain(bad);
    });
  });
});
