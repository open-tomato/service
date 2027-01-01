import type { DeployLog } from './deploy-log.js';
import type { FakeHost, FakeHostOptions } from '../../tests/fake-host.js';
import type { Command, Runner } from '../runner.js';

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { localPathOf, MODES, workOf } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER } from '../../tests/fake-host.js';
import { uploadLogCommands } from '../host-commands.js';

import { writeDeployLog } from './deploy-log.js';

const DEPLOY = 'orders-20261116-143552';
const NAME = `${DEPLOY}.json`;
const FILE = `deploy-logs/${NAME}`;
const SECRET = 'fake-token-abcd';

const LOG: DeployLog = {
  deploy: DEPLOY,
  app: 'orders',
  tag: 'v1.5.0',
  slot: 'b',
  actor: 'casey',
  instances: ['orders-serve-aaaaaa', 'orders-mcp-aaaaaa'],
  phases: [
    { name: 'stage', status: 'ok', detail: 'slot b was started' },
    { name: 'verify', status: 'gap', detail: 'orders-serve-aaaaaa is exited', fix: 'read its log' },
  ],
};

/** The folder this machine's temporary files go to in a test, and nothing else does. */
let scratch: string;
const { TMPDIR } = process.env;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'service-deploy-'));
  process.env['TMPDIR'] = scratch;
});

afterEach(() => {
  if (TMPDIR === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = TMPDIR;
  rmSync(scratch, { recursive: true });
});

describe.each(MODES)('the log of a deploy %s', (_mode, sshHost) => {
  const INPUT = { appId: 'orders', sshHost, root: '/srv/apps' } as const;
  const onHost = sshHost === undefined;

  /** Writes `log`, and checks what holds however it ends. `onSend` runs before each command. */
  async function write(host: FakeHost, log: DeployLog = LOG, onSend: (command: Command) => unknown = () => undefined) {
    const kept = [...host.files].filter(([name]) => name !== FILE);
    const run: Runner = async (command, options) => {
      expect(options?.stream ?? false).toBe(false);
      onSend(command);
      return host.run(command, options);
    };

    const finding = await writeDeployLog(run, INPUT, log);

    expect(host.unscripted).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
    expect([...host.files].filter(([name]) => name !== FILE)).toEqual(kept);
    for (const secret of [SECRET, '192.0.2.10', scratch]) expect(JSON.stringify(finding) ?? '').not.toContain(secret);
    if (onHost) expect(JSON.stringify(finding) ?? '').not.toMatch(/ssh|sftp|package\.json/i);
    return finding;
  }

  function hostWith(files: FakeHostOptions['files'] = {}): FakeHost {
    return createFakeHost({ onHost, files: { 'compose.yaml': 'name: orders-b\n', ...files } });
  }

  describe('writeDeployLog', () => {
    it('uploads the log as deploy-logs/<deploy id>.json, and gives no finding', async () => {
      const host = hostWith();
      const paths: string[] = [];

      const finding = await write(host, LOG, (command) => {
        paths.push(...[localPathOf(command) ?? []].flat());
        // The folder on this machine is in use now, so an empty one at the end was cleared.
        expect(readdirSync(scratch)).toHaveLength(1);
      });

      expect(finding).toBeUndefined();
      expect(paths).toEqual([expect.stringContaining(scratch)]);
      expect(host.calls).toEqual(uploadLogCommands(sshHost, FAKE_FOLDER, paths[0] ?? '', NAME));
      expect(JSON.parse(host.files.get(FILE) ?? '')).toEqual(LOG);
    });

    it('writes JSON a person can read, with a newline at the end', async () => {
      const host = hostWith();

      await write(host);

      expect(host.files.get(FILE)).toMatch(/^\{\n {2}"deploy": "orders-20261116-143552",\n[^]*\n\}\n$/);
    });

    it('keeps an actor whose name holds quotes and line ends as one value', async () => {
      const host = hostWith();
      const actor = 'Casey "the\nboss" \\ \u0007';

      expect(await write(host, { ...LOG, actor })).toBeUndefined();

      expect(JSON.parse(host.files.get(FILE) ?? '')).toEqual({ ...LOG, actor });
    });

    it('writes a slot that is not known as null', async () => {
      const host = hostWith();

      await write(host, { ...LOG, slot: null, instances: [], phases: [] });

      expect(JSON.parse(host.files.get(FILE) ?? '')).toMatchObject({ slot: null, instances: [], phases: [] });
    });

    it('writes nothing that the log does not name', async () => {
      const host = hostWith();
      const more = { ...LOG, env: { GIT_AUTH_TOKEN: SECRET } };

      await write(host, more);

      expect(host.files.get(FILE)).not.toContain(SECRET);
    });
  });

  describe('writeDeployLog, when it fails', () => {
    it.each([
      ['refuses the upload', { exitCode: 1, stderr: `it broke ${SECRET}\n` }, 'refused'],
      ['answers with 255', { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: ${SECRET}\n` }, onHost
        ? 'the upload was refused'
        : 'the ssh connection to the host failed'],
      ['does not answer in time', { exitCode: 124, stderr: 'sftp: stopped after 30000 ms without an end\n' }, 'did not answer in time'],
    ])('warns when the host %s', async (_, answer, reason) => {
      const host = hostWith();
      host.fail({ step: 'upload', name: FILE, answer });

      expect(await write(host)).toEqual({
        name: 'deploy-log',
        status: 'warning',
        detail: expect.stringContaining(reason),
        fix: expect.stringContaining(`${FAKE_FOLDER}/deploy-logs`),
      });
      expect(host.files.has(FILE)).toBe(false);
    });

    it.skipIf(!onHost)('warns of one failed upload, and copies nothing, when deploy-logs cannot be made', async () => {
      const host = hostWith();
      const sent: string[] = [];
      const run: Runner = async (command, options) => {
        sent.push(workOf(command));
        return workOf(command) === 'mkdir deploy-logs'
          ? { exitCode: 1, stdout: '', stderr: `mkdir: cannot create directory: ${SECRET}\n` }
          : host.run(command, options);
      };

      expect(await write({ ...host, run })).toEqual({
        name: 'deploy-log',
        status: 'warning',
        detail: 'the log of this deploy could not be saved on the host: the upload was refused',
        fix: expect.stringContaining(`${FAKE_FOLDER}/deploy-logs`),
      });
      expect(sent).toEqual(['mkdir deploy-logs']);
      expect(host.files.has(FILE)).toBe(false);
    });

    it('warns, and sends nothing, when this machine has no place for the file', async () => {
      const host = hostWith();
      process.env['TMPDIR'] = join(scratch, 'missing');

      expect(await write(host)).toMatchObject({ name: 'deploy-log', status: 'warning', fix: expect.stringContaining('TMPDIR') });
      expect(host.calls).toEqual([]);
    });

    it('warns, and quotes nothing, when the runner throws', async () => {
      const host = hostWith();

      const finding = await write(host, LOG, (command) => {
        const path = localPathOf(command);
        if (path === undefined) return;
        expect(readFileSync(path, 'utf8')).toContain(DEPLOY);
        throw new Error(SECRET);
      });

      expect(finding).toMatchObject({ name: 'deploy-log', status: 'warning', detail: expect.stringContaining('unexpected error') });
    });
  });
});
