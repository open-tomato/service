import type { Command } from '../src/runner.js';

import { describe, expect, it } from 'vitest';

import { createFakeRunner } from './fake-runner.js';

const push: Command = { program: 'docker', args: ['push', 'orders:v1'], env: { GIT_AUTH_TOKEN: 'fake-token-abcd' } };
const list: Command = { program: 'sftp', args: ['deploy-host'], stdin: 'ls -lan /srv/apps/orders\n' };

describe('createFakeRunner', () => {
  it('answers from the script, filling in a clean success', async () => {
    const { run } = createFakeRunner([
      { when: 'docker push', answer: { exitCode: 1, stderr: 'denied\n' } },
      { when: 'sftp' },
    ]);

    expect(await run(push)).toEqual({ exitCode: 1, stdout: '', stderr: 'denied\n' });
    expect(await run(list)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  it('takes the first entry that matches, as often as it is asked', async () => {
    const { run } = createFakeRunner([
      { when: /^docker .*orders/, answer: { stdout: 'first' } },
      { when: 'docker push', answer: { stdout: 'second' } },
    ]);

    expect((await run(push)).stdout).toBe('first');
    expect((await run(push)).stdout).toBe('first');
  });

  it('matches a text at whole words from the start', async () => {
    const { run } = createFakeRunner([{ when: 'docker pu' }, { when: 'push' }]);

    await expect(run(push)).rejects.toThrow('unscripted');
  });

  it('matches a global pattern on every call', async () => {
    const { run } = createFakeRunner([{ when: /push/g }]);

    await run(push);

    await expect(run(push)).resolves.toMatchObject({ exitCode: 0 });
  });

  it('works an answer out from the command, so a fake host can hold state', async () => {
    const pushed: string[] = [];
    const { run } = createFakeRunner([
      { when: 'docker push', answer: ({ args }) => ({ exitCode: pushed.push(args.join(' ')) }) },
    ]);

    expect((await run(push)).exitCode).toBe(1);
    expect((await run(push)).exitCode).toBe(2);
  });

  it('records every call in order, and which ones were streamed', async () => {
    const fake = createFakeRunner([{ when: 'docker' }, { when: 'sftp' }]);

    await fake.run(push, { stream: true });
    await fake.run(list);

    expect(fake.calls).toEqual([push, list]);
    expect(fake.streamed).toEqual([push]);
    expect(fake.unscripted).toEqual([]);
  });

  it('rejects a command the script does not hold, naming no environment, and records it', async () => {
    const fake = createFakeRunner([{ when: 'sftp' }]);

    const error = await fake.run(push).catch((reason: unknown) => reason);

    expect(error).toEqual(new Error('unscripted command: docker push orders:v1'));
    expect(fake.calls).toEqual([push]);
    expect(fake.unscripted).toEqual([push]);
  });
});
