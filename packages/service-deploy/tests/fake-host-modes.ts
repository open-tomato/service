/** What a suite of the fake host needs to run over both its modes. */

import type { BatchLine } from './fake-host-reading.js';
import type { Listing } from '../src/checks/app-folder.js';
import type { FolderCommand } from '../src/commands.js';
import type { HostAlias } from '../src/host-commands.js';
import type { Command } from '../src/runner.js';

import { FOLDER_WORDS } from '../src/commands.js';
import { hostFolderCommand } from '../src/host-commands.js';

import { readBatch, readFileCommand } from './fake-host-reading.js';
import { FAKE_FOLDER, FAKE_SSH_HOST } from './fake-host.js';

/** Each mode of a host, with the alias its commands take: none on the host itself. */
export const MODES: readonly (readonly [mode: string, sshHost: HostAlias])[] = [
  ['over ssh', FAKE_SSH_HOST],
  ['on the host', undefined],
];

const sameText = ({ program, args, cwd }: Command) => JSON.stringify([program, args, cwd]);

/** The name of each folder command, by its text in either mode. */
const FOLDER_COMMAND_NAMES: ReadonlyMap<string, FolderCommand> = new Map(MODES.flatMap(([, sshHost]) => (
  (Object.keys(FOLDER_WORDS) as FolderCommand[]).map((name) => [sameText(hostFolderCommand(sshHost, FAKE_FOLDER, name)), name] as const)
)));

function nameOfLine(line: BatchLine): string {
  if (line.step === 'upload') return `put ${line.name}`;
  if (line.step === 'rename') return `rename ${line.name} ${line.to}`;
  return line.step === 'remove'
    ? `rm ${line.name}`
    : `ls ${line.name}`;
}

/**
 * Names a command by what it does on the fake host, in the same words for both
 * modes: the name of a folder command, `docker` and its subcommand, or the work on
 * the files, such as `put compose.next.yaml`. `mkdir deploy-logs` has a name on
 * the host itself only, since a batch does it on the way.
 */
export function workOf(command: Command): string {
  const { program, args, stdin = '' } = command;
  const name = FOLDER_COMMAND_NAMES.get(sameText(command));
  if (name) return name;
  if (program === 'docker') return `docker ${args[0]}`;
  if (program === 'sftp') return readBatch(stdin, FAKE_FOLDER)?.map(nameOfLine)
    .join(', ') ?? stdin;

  const work = readFileCommand(command, FAKE_FOLDER);
  if (!work) return [program, ...args].join(' ');
  return work.step === 'makeLogs'
    ? 'mkdir deploy-logs'
    : nameOfLine(work);
}

/** The path of the file on this machine that a command puts on the host, if it does. */
export function localPathOf(command: Command): string | undefined {
  const lines = command.program === 'sftp'
    ? readBatch(command.stdin ?? '', FAKE_FOLDER) ?? []
    : [readFileCommand(command, FAKE_FOLDER)];
  return lines.find((line) => line?.step === 'upload')?.localPath;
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
