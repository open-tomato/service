import type { Command } from '../runner.js';

import { describe, expect, it } from 'vitest';

import { createFakeRunner } from '../../tests/fake-runner.js';
import { hostCommand, hostDockerCommand, hostFolderCommand, listFolderCommands } from '../host-commands.js';

import { askInOrder, unanswered, unreachable } from './reply.js';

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

describe('unanswered', () => {
  const FOLDER = '/srv/apps/orders';
  const LOST = 'the ssh connection to the host failed';
  const DOCKER_LOST = 'error during connect: command [ssh] has exited with exit status 255, make sure the URL is valid\n';

  const commandsOf = (sshHost: string | undefined): readonly (readonly [string, Command])[] => [
    ['docker', hostDockerCommand(sshHost, ['ps'])],
    ['a fixed command', hostCommand(sshHost, 'composeVersion')],
    ['a hook', hostFolderCommand(sshHost, FOLDER, 'preSwitchHook')],
    ['a listing', listFolderCommands(sshHost, FOLDER)[0]],
  ];
  const why = (command: Command, exitCode: number, stderr = '') => unanswered({ command, result: { exitCode, stdout: '', stderr } });

  it.each(commandsOf('deploy-host'))('blames ssh for the 255 of %s that uses it', (_case, command) => {
    expect(why(command, 255)).toBe(LOST);
    expect(why(command, 1)).toBeUndefined();
  });

  it.each(commandsOf(undefined))('takes the 255 of %s on the host for an answer', (_case, command) => {
    expect(why(command, 255)).toBeUndefined();
    expect(why(command, 1, DOCKER_LOST)).toBeUndefined();
  });

  it('knows Docker\'s own words for a lost connection, where Docker goes over ssh', () => {
    expect(why(hostDockerCommand('deploy-host', ['ps']), 1, DOCKER_LOST)).toBe(LOST);
    // With no DOCKER_HOST of its own, a command asks this machine's Docker.
    expect(why({ program: 'docker', args: ['ps'] }, 255, DOCKER_LOST)).toBeUndefined();
  });

  it.each([...commandsOf('deploy-host'), ...commandsOf(undefined)])('says that %s got no answer in time', (_case, command) => {
    expect(why(command, 124)).toBe('the host did not answer in time');
    expect(why(command, 0)).toBeUndefined();
  });
});

describe('unreachable', () => {
  it('names the alias to log in to, or the command to run on the host', () => {
    expect(unreachable('docker', 'Docker on the host', 'why', 'deploy-host', 'docker version')).toEqual({
      name: 'docker',
      status: 'gap',
      detail: 'Docker on the host could not be checked: why',
      fix: 'run "ssh deploy-host" on this machine and repair what it reports: it has to log in without a prompt',
    });
    expect(unreachable('docker', 'Docker on the host', 'why', undefined, 'docker version')).toEqual({
      name: 'docker',
      status: 'gap',
      detail: 'Docker on the host could not be checked: why',
      fix: 'run "docker version" on the host, as the user that deploys, and repair what keeps it from answering',
    });
  });
});
