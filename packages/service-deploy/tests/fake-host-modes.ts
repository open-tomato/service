/** What a suite of the fake host needs to run over both its modes. */

import type { Listing } from '../src/checks/app-folder.js';
import type { HostAlias } from '../src/host-commands.js';
import type { Command } from '../src/runner.js';

import { hostDockerCommand } from '../src/host-commands.js';

import { FAKE_SSH_HOST } from './fake-host.js';

/** Each mode of a host, with the alias its commands take: none on the host itself. */
export const MODES: readonly (readonly [mode: string, sshHost: HostAlias])[] = [
  ['over ssh', FAKE_SSH_HOST],
  ['on the host', undefined],
];

/** A docker command of `switch/containers`, which only knows ssh, in the shape it takes on the host. */
export function onThisDocker(command: Command): Command {
  return command.env?.['DOCKER_HOST'] === `ssh://${FAKE_SSH_HOST}`
    ? hostDockerCommand(undefined, command.args, { timeoutMs: command.timeoutMs })
    : command;
}

/** A line `ls -lan` prints for one entry: the mode, the owner and the bare name. */
export const LS_LINE: RegExp = /^([dl-][rwx-]{9}) +\d+ +(\d+) +\d+ +\d+ \w{3} +\d+ +[\d:]+ (.+)$/;

/** The names `ls` printed, each with its mode and its owner. */
export function parseLs(stdout: string): Listing {
  return new Map(stdout.split('\n').flatMap((line) => {
    const [, mode = '', owner = '', name] = LS_LINE.exec(line) ?? [];
    return name === undefined
      ? []
      : [[name, { mode, owner }] as const];
  }));
}
