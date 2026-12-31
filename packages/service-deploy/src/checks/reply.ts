import type { HostAlias } from '../host-commands.js';
import type { Finding } from '../records.js';
import type { Command, CommandResult, Runner } from '../runner.js';

/** A command and how it ended. */
export interface Reply {
  readonly command: Command;
  readonly result: CommandResult;
}

/** Commands that make one step of work together, in the order they run. */
export type CommandList = readonly [Command, ...Command[]];

const NOT_STARTED = /: could not be started \([^)]*\)\n$/;
const STOPPED = /: stopped by \w+\n$/;
const TIMED_OUT = 124;
const SSH_FAILED = 255;
/** How Docker's client reports that the `ssh` it opened has failed. */
const DOCKER_SSH_FAILED = /exited with exit status 255/;

/** Whether a command reaches the host over ssh, so that its failure can be one of the connection. */
function usesSsh({ program, env }: Command): boolean {
  return program === 'ssh'
    || program === 'sftp'
    || (program === 'docker' && env?.['DOCKER_HOST']?.startsWith('ssh://') === true);
}

/** A finding that is as it should be. */
export function ok(name: string, detail: string): Finding {
  return { name, status: 'ok', detail };
}

/** A finding that stops a deploy, with what closes it. */
export function gap(name: string, detail: string, fix: string): Finding {
  return { name, status: 'gap', detail, fix };
}

/** A finding that lets a deploy go on, with what clears it. */
export function warning(name: string, detail: string, fix: string): Finding {
  return { name, status: 'warning', detail, fix };
}

/** Runs a command and keeps it beside its result. */
export async function ask(run: Runner, command: Command): Promise<Reply> {
  return { command, result: await run(command) };
}

/**
 * Runs commands one after the other, and stops at the first that does not end
 * with 0.
 *
 * @param run - Runs each command.
 * @param commands - The commands, at least one.
 * @returns The last command that ran, beside its result: the one that failed, or
 * the last of the list.
 */
export async function askInOrder(run: Runner, [first, ...rest]: CommandList): Promise<Reply> {
  let reply = await ask(run, first);
  for (const command of rest) {
    if (reply.result.exitCode !== 0) break;
    reply = await ask(run, command);
  }
  return reply;
}

/**
 * Why a command did not end by itself, or `undefined` when it did and its exit
 * code is an answer. Quotes no output.
 *
 * @param reply - The command and its result.
 * @param asked - Who was to answer, such as `the host`.
 */
export function cutShort({ command, result: { exitCode, stderr } }: Reply, asked: string): string | undefined {
  if (exitCode === 0) return undefined;
  if (NOT_STARTED.test(stderr)) return `${command.program} could not be started on this machine`;
  if (STOPPED.test(stderr)) return `${command.program} was stopped before it answered`;
  return exitCode === TIMED_OUT
    ? `${asked} did not answer in time`
    : undefined;
}

/**
 * Why a command got no answer from the host, or `undefined` when the host was
 * reached and a failure is its answer. Only a command that goes over ssh can fail
 * to reach it. Quotes no output: it can name the host.
 */
export function unanswered(reply: Reply): string | undefined {
  const { exitCode, stderr } = reply.result;
  if (exitCode === 0) return undefined;
  const lost = usesSsh(reply.command) && (exitCode === SSH_FAILED || DOCKER_SSH_FAILED.test(stderr));
  return cutShort(reply, 'the host') ?? (lost
    ? 'the ssh connection to the host failed'
    : undefined);
}

/**
 * The gap of a check that got no answer from the host.
 *
 * @param name - The finding's name.
 * @param unchecked - What could not be checked.
 * @param reason - Why, from {@link unanswered}.
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param command - What the reader runs to see the trouble when there is no
 * alias, as a shell reads it. With an alias it is not named: logging in is.
 */
export function unreachable(name: string, unchecked: string, reason: string, sshHost: string): Finding;
export function unreachable(name: string, unchecked: string, reason: string, sshHost: HostAlias, command: string): Finding;
export function unreachable(name: string, unchecked: string, reason: string, sshHost: HostAlias, command = ''): Finding {
  return gap(
    name,
    `${unchecked} could not be checked: ${reason}`,
    sshHost === undefined
      ? `run "${command}" on the host, as the user that deploys, and repair what keeps it from answering`
      : `run "ssh ${sshHost}" on this machine and repair what it reports: it has to log in without a prompt`,
  );
}
