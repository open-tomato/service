import type { CommandList } from './checks/reply.js';
import type { DockerCommandOptions, FolderCommand, FolderCommandOptions, PlainRemoteCommand, RenameOptions } from './commands.js';
import type { Command } from './runner.js';

import {
  dockerCommand,
  FOLDER_WORDS,
  NO_TOKEN,
  QUICK_TIMEOUT_MS,
  REMOTE_WORDS,
  sftpListCommand,
  sftpListHooksCommand,
  sftpRemoveNextCommand,
  sftpRenameCommand,
  sftpUploadCommand,
  sftpUploadLogCommand,
  sshCommand,
  sshFolderCommand,
} from './commands.js';

/** The host's ssh alias, or `undefined` when this machine is the host. */
export type HostAlias = string | undefined;

/**
 * Gives the alias to a caller that only reaches a host over ssh, so that no
 * command of it runs against the wrong machine.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @returns The alias.
 * @throws {Error} On the host, where there is no alias.
 */
export function aliasOf(sshHost: HostAlias): string {
  if (sshHost === undefined) throw new Error('this machine is the host, so there is no ssh alias to reach it by');
  return sshHost;
}

/**
 * Writes a command as a fix names it, for a reader who types it.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param command - The command, as a shell on the host reads it.
 * @returns The command, through ssh when there is an alias.
 */
export function typedOnHost(sshHost: HostAlias, command: string): string {
  return sshHost === undefined
    ? command
    : `ssh ${sshHost} ${command}`;
}

/** Options for {@link hostDockerCommand}. */
export type HostDockerOptions = Omit<DockerCommandOptions, 'sshHost'>;

/** Has Docker, and what may call it, use this machine's own daemon and builder. */
const THIS_DOCKER = { DOCKER_HOST: undefined, DOCKER_CONTEXT: undefined, BUILDX_BUILDER: undefined } as const;

/** A command on a file of this machine, which is the host. */
function fileCommand(program: string, args: readonly string[]): Command {
  return { program, args, env: NO_TOKEN, timeoutMs: QUICK_TIMEOUT_MS };
}

/** Has `ls` print dates, names and errors in one form, whatever the deploy's own environment asks of it. */
const PLAIN_LS = { LC_ALL: 'C', TIME_STYLE: undefined, QUOTING_STYLE: undefined } as const;

/** Lists a folder of this machine. The slash has `ls` read a link to a folder as that folder, and refuse a file. */
function lsCommand(folder: string): Command {
  return { ...fileCommand('ls', ['-lan', `${folder}/`]), env: { ...NO_TOKEN, ...PLAIN_LS } };
}

/** Copies a file. With `-T` the target is never taken for a folder to copy into. */
function cpCommand(localPath: string, target: string): Command {
  return fileCommand('cp', ['-T', '--', localPath, target]);
}

/** Renames a file, over one that has the name. With `-T` the target is never taken for a folder to move into. */
function mvCommand(from: string, to: string): Command {
  return fileCommand('mv', ['-f', '-T', '--', from, to]);
}

/**
 * Builds a `docker` command for the host's Docker.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param args - The arguments after `docker`. Never put the token in them.
 * @param options - The token and the time limit.
 * @returns The command. On the host the variables that would point Docker or
 * buildx elsewhere are removed.
 */
export function hostDockerCommand(sshHost: HostAlias, args: readonly string[], options: HostDockerOptions = {}): Command {
  if (sshHost !== undefined) return dockerCommand(args, { ...options, sshHost });
  const command = dockerCommand(args, options);
  return { ...command, env: { ...THIS_DOCKER, ...command.env } };
}

/**
 * Builds the command that asks one fixed thing of the host.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param name - Which command to run.
 * @returns The command, which stops after {@link QUICK_TIMEOUT_MS}.
 */
export function hostCommand(sshHost: HostAlias, name: PlainRemoteCommand): Command {
  if (sshHost !== undefined) return sshCommand(sshHost, name);
  const [program, ...args] = REMOTE_WORDS[name];
  return { program, args, env: { ...THIS_DOCKER, ...NO_TOKEN }, timeoutMs: QUICK_TIMEOUT_MS };
}

/**
 * Builds the command that runs one of the folder commands in an app's folder.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The app's folder, made of plain segments: over ssh a shell reads it unquoted.
 * @param name - Which command to run.
 * @param options - The time limit, if any.
 * @returns The command. Where the folder is missing it runs nothing.
 */
export function hostFolderCommand(
  sshHost: HostAlias,
  folder: string,
  name: FolderCommand,
  options: FolderCommandOptions = {},
): Command {
  if (sshHost !== undefined) return sshFolderCommand(sshHost, folder, name, options);
  const { timeoutMs } = options;
  const [program, ...args] = FOLDER_WORDS[name];
  return {
    program,
    args,
    cwd: folder,
    env: { ...THIS_DOCKER, ...NO_TOKEN },
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
}

/**
 * Builds the commands that list an app's folder, dot files included.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The app's folder, made of plain segments.
 * @returns The commands. sftp prints each entry with its whole path, `ls` by its
 * bare name.
 */
export function listFolderCommands(sshHost: HostAlias, folder: string): CommandList {
  return [sshHost === undefined
    ? lsCommand(folder)
    : sftpListCommand(sshHost, folder)];
}

/**
 * Builds the commands that list the hooks in an app's folder.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The app's folder, made of plain segments.
 * @returns The commands, which fail when the folder has no `hooks`.
 */
export function listHooksCommands(sshHost: HostAlias, folder: string): CommandList {
  return [sshHost === undefined
    ? lsCommand(`${folder}/hooks`)
    : sftpListHooksCommand(sshHost, folder)];
}

/**
 * Builds the commands that put a file into an app's folder. They replace a file
 * that has the name already.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The app's folder, made of plain segments.
 * @param localPath - The absolute path of the file on this machine.
 * @param name - The file's name in the folder, one plain segment.
 * @returns The commands.
 * @throws {Error} With an alias, if the local path holds a control character or
 * is too long for one line of sftp. The message does not repeat the path.
 */
export function uploadCommands(sshHost: HostAlias, folder: string, localPath: string, name: string): CommandList {
  return [sshHost === undefined
    ? cpCommand(localPath, `${folder}/${name}`)
    : sftpUploadCommand(sshHost, folder, localPath, name)];
}

/**
 * Builds the commands that put a file into `deploy-logs` in an app's folder, and
 * make `deploy-logs` first when it is missing.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The app's folder, made of plain segments.
 * @param localPath - The absolute path of the file on this machine.
 * @param name - The file's name in `deploy-logs`, one plain segment.
 * @returns The commands.
 * @throws {Error} With an alias, if the local path holds a control character or
 * is too long for one line of sftp. The message does not repeat the path.
 */
export function uploadLogCommands(sshHost: HostAlias, folder: string, localPath: string, name: string): CommandList {
  if (sshHost !== undefined) return [sftpUploadLogCommand(sshHost, folder, localPath, name)];
  const logs = `${folder}/deploy-logs`;
  return [fileCommand('mkdir', ['-p', '--', logs]), cpCommand(localPath, `${logs}/${name}`)];
}

/**
 * Builds the commands that make `compose.next.yaml` the `compose.yaml` of an
 * app's folder.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The app's folder, made of plain segments.
 * @param options - Whether there is a `compose.yaml` to keep.
 * @returns The commands, the one that keeps `compose.yaml` first. Once a rename
 * has failed, the ones after it must not run.
 */
export function renameCommands(sshHost: HostAlias, folder: string, options: RenameOptions): CommandList {
  if (sshHost !== undefined) return [sftpRenameCommand(sshHost, folder, options)];
  const current = `${folder}/compose.yaml`;
  const next = mvCommand(`${folder}/compose.next.yaml`, current);
  return options.keepCurrent
    ? [mvCommand(current, `${folder}/compose.previous.yaml`), next]
    : [next];
}

/**
 * Builds the commands that remove `compose.next.yaml` from an app's folder.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The app's folder, made of plain segments.
 * @returns The commands, which fail when there is no such file.
 */
export function removeNextCommands(sshHost: HostAlias, folder: string): CommandList {
  return [sshHost === undefined
    ? fileCommand('rm', ['--', `${folder}/compose.next.yaml`])
    : sftpRemoveNextCommand(sshHost, folder)];
}
