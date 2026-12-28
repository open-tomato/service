import type { Command } from './runner.js';

/** The time limit of a command that only asks something: 30 seconds. */
export const QUICK_TIMEOUT_MS = 30_000;

/** The name of a command in {@link REMOTE_COMMANDS}. */
export type RemoteCommand = 'composeVersion' | 'appAccount' | 'daemonConfig' | 'dockerConfigKeys';

/**
 * Every command this package runs in a shell on the host. None takes a value:
 * whatever depends on input goes through Docker or sftp instead.
 */
export const REMOTE_COMMANDS: Readonly<Record<RemoteCommand, string>> = Object.freeze({
  /** Prints the version of Docker Compose, and fails when Compose is missing. */
  composeVersion: 'docker compose version',
  /** Prints the account with uid 1000, and fails when there is none. */
  appAccount: 'getent passwd 1000',
  /** Prints the settings of the Docker daemon. */
  daemonConfig: 'cat /etc/docker/daemon.json',
  /** Prints the key names in the login's Docker config, each as `"<key>":`, and no value. */
  dockerConfigKeys: 'grep -o \'"[^"\\\\]*"[[:space:]]*:\' ~/.docker/config.json',
});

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
const NO_TOKEN = { GIT_AUTH_TOKEN: undefined } as const;
const NO_PROMPT = ['-o', 'BatchMode=yes'] as const;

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

/**
 * Builds the `sftp` command that lists a folder on the host, dot files included.
 *
 * @param sshHost - The host's ssh alias.
 * @param folder - The folder, made of plain segments: sftp reads it unquoted.
 * @returns The command, with the folder on its stdin.
 */
export function sftpListCommand(sshHost: string, folder: string): Command {
  return {
    program: 'sftp',
    args: ['-b', '-', ...NO_PROMPT, '--', sshHost],
    stdin: `ls -lan ${folder}\n`,
    env: NO_TOKEN,
    timeoutMs: QUICK_TIMEOUT_MS,
  };
}

/**
 * Builds a `git` command that never asks for a user name or a password.
 *
 * @param args - The arguments after `git`.
 * @returns The command.
 */
export function gitCommand(args: readonly string[]): Command {
  return {
    program: 'git',
    args,
    env: { ...NO_TOKEN, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
    timeoutMs: QUICK_TIMEOUT_MS,
  };
}
