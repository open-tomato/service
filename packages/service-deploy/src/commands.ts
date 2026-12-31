import type { Command } from './runner.js';

/** The time limit of a command that only asks something: 30 seconds. */
export const QUICK_TIMEOUT_MS = 30_000;

/** A program and its arguments. Each word is plain, so a shell reads it as it is. */
export type Words = readonly [program: string, ...args: string[]];

/** Joins each command's words into the text that ssh hands to the host's shell. */
function shellTexts<Name extends string>(commands: Readonly<Record<Name, Words>>): Readonly<Record<Name, string>> {
  const texts = Object.entries<Words>(commands).map(([name, words]) => [name, words.join(' ')]);
  return Object.fromEntries(texts) as Record<Name, string>;
}

/** Freezes the words, so that no caller changes what runs on the host. */
function words(...all: Words): Words {
  return Object.freeze(all);
}

/** The name of a command in {@link REMOTE_COMMANDS}. */
export type RemoteCommand = 'composeVersion' | 'appAccount' | 'daemonConfig' | 'dockerConfigKeys';

/** The name of a command in {@link REMOTE_WORDS}: one that needs no shell. */
export type PlainRemoteCommand = Exclude<RemoteCommand, 'dockerConfigKeys'>;

/** The words of each command in {@link REMOTE_COMMANDS} that needs no shell. */
export const REMOTE_WORDS: Readonly<Record<PlainRemoteCommand, Words>> = Object.freeze({
  /** Prints the version of Docker Compose, and fails when Compose is missing. */
  composeVersion: words('docker', 'compose', 'version'),
  /** Prints the account with uid 1000, and fails when there is none. */
  appAccount: words('getent', 'passwd', '1000'),
  /** Prints the settings of the Docker daemon. */
  daemonConfig: words('cat', '/etc/docker/daemon.json'),
});

/**
 * The commands that ask something of the host itself, in a shell there. None
 * takes a value. The commands of an app's folder are {@link FOLDER_COMMANDS},
 * and there are no others: the rest goes through Docker or sftp.
 */
export const REMOTE_COMMANDS: Readonly<Record<RemoteCommand, string>> = Object.freeze({
  ...shellTexts(REMOTE_WORDS),
  /**
   * Prints the key names in the login's Docker config, each as `"<key>":`, and
   * no value. Its quotes and its `~` are for a shell, so it has no words.
   */
  dockerConfigKeys: 'grep -o \'"[^"\\\\]*"[[:space:]]*:\' ~/.docker/config.json',
});

/** The name of a command in {@link FOLDER_COMMANDS}. */
export type FolderCommand = 'composeFile' | 'previousComposeFile' | 'preSwitchHook' | 'pull' | 'up' | 'startHook';

/** The words of each command in {@link FOLDER_COMMANDS}. */
export const FOLDER_WORDS: Readonly<Record<FolderCommand, Words>> = Object.freeze({
  /** Prints the file of the running slot. */
  composeFile: words('cat', 'compose.yaml'),
  /** Prints the file of the slot that ran before. */
  previousComposeFile: words('cat', 'compose.previous.yaml'),
  /** Runs the host's own hook, such as a database dump. */
  preSwitchHook: words('./hooks/pre-switch'),
  /** Pulls the images of the new slot. */
  pull: words('env', 'COMPOSE_PROJECT_NAME=', 'docker', 'compose', '-f', 'compose.next.yaml', '-f', 'compose.override.yaml', 'pull'),
  /** Starts the new slot. */
  up: words('env', 'COMPOSE_PROJECT_NAME=', 'docker', 'compose', '-f', 'compose.next.yaml', '-f', 'compose.override.yaml', 'up', '-d'),
  /** Starts the new slot through the host's own hook. */
  startHook: words('env', 'COMPOSE_PROJECT_NAME=', './hooks/start', 'compose.next.yaml'),
});

/**
 * Every command this package runs in a shell on the host in an app's folder.
 * {@link sshFolderCommand} puts `cd <folder> &&` before it, and the folder is
 * the only value it takes.
 */
export const FOLDER_COMMANDS: Readonly<Record<FolderCommand, string>> = Object.freeze(shellTexts(FOLDER_WORDS));

/** Options for {@link dockerCommand}. */
export interface DockerCommandOptions {
  /** The ssh alias of the machine whose Docker runs it. Without it, this machine's own settings hold. */
  readonly sshHost?: string;
  /** Put in the environment as `GIT_AUTH_TOKEN`, for a build secret to read. */
  readonly gitAuthToken?: string;
  /** Milliseconds before it is stopped. Defaults to no limit, since a build or a push can take long. */
  readonly timeoutMs?: number;
}

/** Keeps the operator's token from a program that was not given it. */
export const NO_TOKEN = { GIT_AUTH_TOKEN: undefined } as const;
const NO_PROMPT = ['-o', 'BatchMode=yes'] as const;
/** Has ssh ask a silent host every 15 seconds whether it is still there, and end when it is not. */
const KEEP_ALIVE = ['-o', 'ServerAliveInterval=15'] as const;

/**
 * Builds a `docker` command.
 *
 * @param args - The arguments after `docker`. Never put the token in them.
 * @param options - The host, the token and the time limit.
 * @returns The command. With a host it carries `DOCKER_HOST=ssh://<alias>`, and
 * the variables that would point Docker or buildx elsewhere are removed.
 */
export function dockerCommand(args: readonly string[], options: DockerCommandOptions = {}): Command {
  const { sshHost, gitAuthToken, timeoutMs } = options;
  return {
    program: 'docker',
    args,
    env: {
      ...(sshHost !== undefined && {
        DOCKER_HOST: `ssh://${sshHost}`,
        DOCKER_CONTEXT: undefined,
        BUILDX_BUILDER: undefined,
      }),
      GIT_AUTH_TOKEN: gitAuthToken,
    },
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
}

/**
 * Builds the `ssh` command that runs one of {@link REMOTE_COMMANDS} on the host.
 *
 * @param sshHost - The host's ssh alias.
 * @param name - Which constant to run.
 * @returns The command, which fails rather than ask for a password.
 */
export function sshCommand(sshHost: string, name: RemoteCommand): Command {
  return {
    program: 'ssh',
    args: ['-T', ...NO_PROMPT, '--', sshHost, REMOTE_COMMANDS[name]],
    env: NO_TOKEN,
    timeoutMs: QUICK_TIMEOUT_MS,
  };
}

/** Options for {@link sshFolderCommand}. */
export interface FolderCommandOptions {
  /** Milliseconds before it is stopped. Defaults to no limit, since a hook or a pull can take long. */
  readonly timeoutMs?: number;
}

/**
 * Builds the `ssh` command that runs one of {@link FOLDER_COMMANDS} in an app's
 * folder on the host.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The app's folder, made of plain segments: the host's shell reads it unquoted.
 * @param name - Which command to run.
 * @param options - The time limit, if any.
 * @returns The command. It fails rather than ask for a password, and ends when
 * the connection is dead. Where the folder is missing it runs nothing.
 */
export function sshFolderCommand(
  sshHost: string,
  folder: string,
  name: FolderCommand,
  { timeoutMs }: FolderCommandOptions = {},
): Command {
  return {
    program: 'ssh',
    args: ['-T', ...NO_PROMPT, ...KEEP_ALIVE, '--', sshHost, `cd ${folder} && ${FOLDER_COMMANDS[name]}`],
    env: NO_TOKEN,
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
}

/**
 * Builds the `ssh` command that prints what an alias stands for in this
 * machine's ssh config, without a connection.
 *
 * @param sshHost - The host's ssh alias.
 * @returns The command.
 */
export function sshConfigCommand(sshHost: string): Command {
  return {
    program: 'ssh',
    args: ['-G', ...NO_PROMPT, '--', sshHost],
    env: NO_TOKEN,
    timeoutMs: QUICK_TIMEOUT_MS,
  };
}

/** The `sftp` command that sends `lines`. It stops at the first line that fails, but for one that opens with `-`. */
function sftpBatch(sshHost: string, lines: readonly string[]): Command {
  return {
    program: 'sftp',
    args: ['-b', '-', ...NO_PROMPT, '--', sshHost],
    stdin: lines.map((line) => `${line}\n`).join(''),
    env: NO_TOKEN,
    timeoutMs: QUICK_TIMEOUT_MS,
  };
}

/** The most bytes sftp reads as one line, less the newline. It takes the rest for another command. */
const MAX_BATCH_LINE = 2046;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** The line that uploads `localPath`, quoted, as `target`. Its errors leave the path out. */
function putLine(localPath: string, target: string): string {
  if (CONTROL_CHARACTER.test(localPath)) throw new Error('the local path holds a control character');
  const line = `put "${localPath.replace(/["\\]/g, '\\$&')}" ${target}`;
  if (Buffer.byteLength(line) > MAX_BATCH_LINE) throw new Error('the local path is too long for sftp');
  return line;
}

/**
 * Builds the `sftp` command that lists a folder on the host, dot files included.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The folder, made of plain segments: sftp reads it unquoted.
 * @returns The command, with the folder on its stdin.
 */
export function sftpListCommand(sshHost: string, folder: string): Command {
  return sftpBatch(sshHost, [`ls -lan ${folder}`]);
}

/**
 * Builds the `sftp` command that lists the hooks in an app's folder.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The app's folder, made of plain segments.
 * @returns The command, which fails when the folder has no `hooks`.
 */
export function sftpListHooksCommand(sshHost: string, folder: string): Command {
  return sftpListCommand(sshHost, `${folder}/hooks`);
}

/**
 * Builds the `sftp` command that uploads a file into an app's folder. It
 * replaces a file that has the name already.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The app's folder, made of plain segments.
 * @param localPath - The absolute path of the file on this machine, in any characters but control ones.
 * @param name - The file's name on the host, one plain segment.
 * @returns The command.
 * @throws {Error} If the local path holds a control character or is too long for
 * one line of sftp. The message does not repeat the path.
 */
export function sftpUploadCommand(sshHost: string, folder: string, localPath: string, name: string): Command {
  return sftpBatch(sshHost, [`cd ${folder}`, putLine(localPath, name)]);
}

/**
 * Builds the `sftp` command that uploads a file into `deploy-logs` in an app's
 * folder, and makes `deploy-logs` first when it is missing.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The app's folder, made of plain segments.
 * @param localPath - The absolute path of the file on this machine, in any characters but control ones.
 * @param name - The file's name on the host, one plain segment.
 * @returns The command.
 * @throws {Error} If the local path holds a control character or is too long for
 * one line of sftp. The message does not repeat the path.
 */
export function sftpUploadLogCommand(sshHost: string, folder: string, localPath: string, name: string): Command {
  return sftpBatch(sshHost, [`cd ${folder}`, '-mkdir deploy-logs', putLine(localPath, `deploy-logs/${name}`)]);
}

/** Options for {@link sftpRenameCommand}. */
export interface RenameOptions {
  /** Whether `compose.yaml` first becomes `compose.previous.yaml`. A first deploy has none to keep. */
  readonly keepCurrent: boolean;
}

/**
 * Builds the `sftp` command that makes `compose.next.yaml` the `compose.yaml` of
 * an app's folder.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The app's folder, made of plain segments.
 * @param options - Whether there is a `compose.yaml` to keep.
 * @returns The command. When its first rename fails it does not try the second.
 */
export function sftpRenameCommand(sshHost: string, folder: string, { keepCurrent }: RenameOptions): Command {
  return sftpBatch(sshHost, [
    `cd ${folder}`,
    ...(keepCurrent
      ? ['rename compose.yaml compose.previous.yaml']
      : []),
    'rename compose.next.yaml compose.yaml',
  ]);
}

/**
 * Builds the `sftp` command that removes `compose.next.yaml` from an app's folder.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The app's folder, made of plain segments.
 * @returns The command, which fails when there is no such file.
 */
export function sftpRemoveNextCommand(sshHost: string, folder: string): Command {
  return sftpBatch(sshHost, [`cd ${folder}`, 'rm compose.next.yaml']);
}

/** The login of a `git` command to one repo. */
export interface GitLogin {
  /** The URL the login is for, without a user name in it. */
  readonly repoUrl: string;
  /**
   * The operator's environment. Read for `GIT_AUTH_TOKEN`, and for the
   * `GIT_CONFIG_COUNT` the login's own settings are numbered after.
   */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Options for {@link gitCommand}. */
export interface GitCommandOptions {
  /** Logs in with `GIT_AUTH_TOKEN` instead of what git has stored, and refuses redirects. Changes nothing when the token is unset or empty. */
  readonly login?: GitLogin;
  /** The folder git runs in. Without it that is this process's own. */
  readonly cwd?: string | undefined;
  /** Milliseconds before it is stopped. Defaults to {@link QUICK_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
}

/** The settings that log git in to one repo with the token, as variables, or none without a token. */
function loginSettings({ repoUrl, env }: GitLogin): Readonly<Record<string, string>> {
  const token = env['GIT_AUTH_TOKEN'];
  if (!token) return {};

  const header = `http.${repoUrl}.extraHeader`;
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  // An empty value drops every earlier one: the stored logins, then the headers already set for this URL.
  const settings = [
    ['credential.helper', ''],
    [header, ''],
    [header, `Authorization: Basic ${basic}`],
    // git sends the header to whichever server a redirect leads to.
    [`http.${repoUrl}.followRedirects`, 'false'],
  ] as const;

  const count = env['GIT_CONFIG_COUNT'] ?? '';
  const first = /^\d+$/.test(count)
    ? Number(count)
    : 0;
  return Object.fromEntries([
    ['GIT_CONFIG_COUNT', String(first + settings.length)],
    ...settings.flatMap(([key, value], at) => [
      [`GIT_CONFIG_KEY_${first + at}`, key],
      [`GIT_CONFIG_VALUE_${first + at}`, value],
    ]),
  ]);
}

/**
 * Builds a `git` command that never asks for a user name or a password.
 *
 * @param args - The arguments after `git`. Never put the token in them.
 * @param options - The login, the folder and the time limit, if any.
 * @returns The command. A login is in its environment only, as git settings.
 */
export function gitCommand(
  args: readonly string[],
  { login, cwd, timeoutMs = QUICK_TIMEOUT_MS }: GitCommandOptions = {},
): Command {
  return {
    program: 'git',
    args,
    ...(cwd !== undefined && { cwd }),
    env: { ...NO_TOKEN, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', ...(login && loginSettings(login)) },
    timeoutMs,
  };
}
