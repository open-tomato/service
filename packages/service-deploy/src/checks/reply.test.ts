import type { Command } from '../runner.js';

import { describe, expect, it } from 'vitest';

import { createFakeRunner } from '../../tests/fake-runner.js';

import { askInOrder } from './reply.js';

const FIRST: Command = { program: 'mkdir', args: ['first'] };
const SECOND: Command = { program: 'cp', args: ['second'] };
const THIRD: Command = { program: 'mv', args: ['third'] };

describe('askInOrder', () => {
  it('asks every command in order and answers with the last reply', async () => {
    const fake = createFakeRunner([
      { when: 'mkdir', answer: { stdout: 'one' } },
      { when: 'cp', answer: { stdout: 'two' } },
      { when: 'mv', answer: { stdout: 'three' } },
    ]);

    const reply = await askInOrder(fake.run, [FIRST, SECOND, THIRD]);

    expect(fake.calls).toEqual([FIRST, SECOND, THIRD]);
    expect(reply).toEqual({ command: THIRD, result: { exitCode: 0, stdout: 'three', stderr: '' } });
  });

  it('stops at the first that fails and answers with its reply', async () => {
    const fake = createFakeRunner([{ when: 'mkdir' }, { when: 'cp', answer: { exitCode: 3, stderr: 'no' } }, { when: 'mv' }]);

    const reply = await askInOrder(fake.run, [FIRST, SECOND, THIRD]);

    expect(fake.calls).toEqual([FIRST, SECOND]);
    expect(reply).toEqual({ command: SECOND, result: { exitCode: 3, stdout: '', stderr: 'no' } });
  });

  it('does not ask the next one before the last has answered', async () => {
    const events: string[] = [];

    await askInOrder(async ({ program }) => {
      events.push(`${program} asked`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`${program} answered`);
      return { exitCode: 0, stdout: '', stderr: '' };
    }, [FIRST, SECOND]);

    expect(events).toEqual(['mkdir asked', 'mkdir answered', 'cp asked', 'cp answered']);
  });

  it.each([0, 1])('answers a single command that ends with %d', async (exitCode) => {
    const fake = createFakeRunner([{ when: 'mkdir', answer: { exitCode } }]);

    expect(await askInOrder(fake.run, [FIRST])).toMatchObject({ command: FIRST, result: { exitCode } });
  });

  it('takes no empty list, which has no reply', async () => {
    const fake = createFakeRunner([]);

    // @ts-expect-error -- a list needs at least one command
    await expect(askInOrder(fake.run, [])).rejects.toThrow();
  });
});
