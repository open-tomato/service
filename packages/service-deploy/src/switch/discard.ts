import type { CommandList } from '../checks/reply.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { DockerAnswer, ListedContainer } from './containers.js';
import type { FolderInput } from './folder.js';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { askInOrder, gap, ok, unanswered, warning } from '../checks/reply.js';
import { removeNextCommands, uploadLogCommands } from '../host-commands.js';

import { listContainers, readContainerLog, removeContainers } from './containers.js';

/** What {@link discard} works on. */
export interface DiscardOptions {
  /** Where the app is. It is not checked again. */
  readonly input: FolderInput;
  /** The ID of the deploy whose slot failed. */
  readonly deploy: string;
}

/** What is left of the new slot. */
export interface DiscardResult {
  /** Whether its containers and `compose.next.yaml` are gone. If not, `finding` is a gap. */
  readonly ok: boolean;
  /** What was done: a warning when a log could not be kept. */
  readonly finding: Finding;
}

/** Something that did not work, and what the operator does about it. */
interface Problem {
  readonly detail: string;
  readonly fix: string;
}

const NAME = 'discard';
const NEXT = 'compose.next.yaml';

function folderOf({ root, appId }: FolderInput): string {
  return `${root}/${appId}`;
}

/** The command that shows the operator the containers of this deploy. */
function listOf(deploy: string): string {
  return `"docker ps --all --filter label=open-tomato.deploy=${deploy}"`;
}

/** The instance names of `containers`, each once. */
function instancesOf(containers: readonly ListedContainer[]): readonly string[] {
  return [...new Set(containers.map(({ instance }) => instance))];
}

/** Uploads `text` as the log of `instance`. The temporary copy is on this machine only while the host takes it. */
async function upload(run: Runner, { input, deploy }: DiscardOptions, instance: string, text: string): Promise<readonly Problem[]> {
  const { sshHost } = input;
  const folder = folderOf(input);
  const detail = `the log of ${instance} could not be saved`;
  const problems: Problem[] = [];
  let local: string | undefined;
  try {
    let commands: CommandList | undefined;
    try {
      local = await mkdtemp(join(tmpdir(), 'service-deploy-'));
      const path = join(local, 'container.log');
      await writeFile(path, text, { mode: 0o600, flag: 'wx' });
      commands = uploadLogCommands(sshHost, folder, path, `${deploy}-${instance}.log`);
    } catch {
      problems.push({
        detail: sshHost === undefined
          ? `${detail}: this machine could not keep it in a temporary file`
          : `${detail}: this machine could not keep it in a temporary file that sftp can read`,
        fix: sshHost === undefined
          ? 'make sure that the folder for temporary files, which TMPDIR names, can be written to'
          : 'make sure that the folder for temporary files, which TMPDIR names, can be written to and has a short, plain path',
      });
    }
    if (commands) {
      const reply = await askInOrder(run, commands);
      if (reply.result.exitCode !== 0) {
        problems.push({
          detail: `${detail}: ${unanswered(reply) ?? 'the upload was refused'}`,
          fix: sshHost === undefined
            ? `make sure that the user that deploys can make ${folder}/deploy-logs and write to it, and that its disk has room`
            : `make sure that "sftp ${sshHost}" logs in without a prompt and can write to ${folder}/deploy-logs`,
        });
      }
    }
  } finally {
    // The file can hold a secret, so one that stays behind is reported.
    if (local !== undefined) {
      await rm(local, { recursive: true, force: true }).catch(() => {
        problems.push({
          detail: `the temporary copy of the log of ${instance} could not be removed on this machine`,
          fix: 'remove the folders service-deploy-* from this machine\'s folder for temporary files, since a log can hold a secret',
        });
      });
    }
  }
  return problems;
}

/** Saves the log of one instance, which is more than one container when the host's override scales a service. */
async function saveLog(run: Runner, options: DiscardOptions, instance: string, containers: readonly ListedContainer[]): Promise<readonly Problem[]> {
  const problems: Problem[] = [];
  const logs: string[] = [];
  try {
    for (const { id } of containers) {
      const answer = await readContainerLog(run, options.input.sshHost, id);
      if (answer.ok) logs.push(answer.value);
      else {
        problems.push({
          detail: `the log of ${instance} could not be read: ${answer.reason}`,
          fix: 'make sure that "docker logs" on the host prints the log of a container of the app',
        });
      }
    }
    if (logs.length > 0) problems.push(...await upload(run, options, instance, logs.join('')));
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    problems.push({
      detail: `the log of ${instance} could not be saved, because of an unexpected error`,
      fix: 'report it at https://github.com/open-tomato/service/issues when it stays',
    });
  }
  return problems;
}

/** What the containers are when the host does not list them. */
function unlisted({ kind, reason }: Extract<DockerAnswer<never>, { readonly ok: false }>, { input, deploy }: DiscardOptions): Problem {
  const file = `${folderOf(input)}/${NEXT}`;
  const repair = input.sshHost === undefined
    ? 'run "docker ps" on the host, as the user that deploys, and repair what keeps it from answering'
    : `run "ssh ${input.sshHost}" on this machine and repair what it reports`;
  const first = kind === 'unreachable'
    ? `${repair}; then remove`
    : 'remove';
  return {
    detail: `the containers of this deploy could not be listed: ${reason}; none was removed, and they and ${NEXT} are left on the host`,
    fix: `${first} what ${listOf(deploy)} lists on the host, and after it ${file}, which stops the next deploy until then`,
  };
}

/** Names what a removal that failed has left. */
async function leftBehind(run: Runner, { input, deploy }: DiscardOptions, wanted: readonly ListedContainer[], reason: string): Promise<Problem> {
  const detail = `the containers of this deploy could not be removed: ${reason}`;
  const file = `${folderOf(input)}/${NEXT}`;
  const answer = await listContainers(run, input.sshHost, { deploy });
  if (answer.ok && answer.value.length === 0) {
    return {
      detail: `${detail}; they are gone all the same, and only ${NEXT} is left on the host`,
      fix: `make sure that ${listOf(deploy)} lists nothing on the host, then remove ${file}, which stops the next deploy until then`,
    };
  }

  const names = [...instancesOf(answer.ok
    ? answer.value
    : wanted), NEXT].join(' and ');
  return {
    detail: answer.ok
      ? `${detail}; ${names} are left on the host`
      : `${detail}; ${names} may be left on the host`,
    fix: `remove what ${listOf(deploy)} lists on the host, and after it ${file}, which stops the next deploy until then`,
  };
}

function gapOf(problems: readonly Problem[]): Finding {
  return gap(NAME, problems.map(({ detail }) => detail).join('; '), [...new Set(problems.map(({ fix }) => fix))].join('; '));
}

async function clear(run: Runner, options: DiscardOptions): Promise<Finding> {
  const { input, deploy } = options;
  const { sshHost } = input;
  const folder = folderOf(input);

  const listed = await listContainers(run, sshHost, { deploy });
  if (!listed.ok) return gapOf([unlisted(listed, options)]);
  const containers = listed.value;
  const instances = instancesOf(containers);

  const lost: Problem[] = [];
  for (const instance of instances) {
    // Docker lists the newest first, and a log reads from the oldest on.
    const own = containers.filter((each) => each.instance === instance).reverse();
    lost.push(...await saveLog(run, options, instance, own));
  }

  const removed = await removeContainers(run, sshHost, containers.map(({ id }) => id));
  if (!removed.ok) return gapOf([await leftBehind(run, options, containers, removed.reason), ...lost]);

  const reply = await askInOrder(run, removeNextCommands(sshHost, folder));
  if (reply.result.exitCode !== 0) {
    const reason = unanswered(reply) ?? 'the removal was refused';
    return gapOf([
      {
        detail: `the new slot has no container left, but ${NEXT} could not be removed: ${reason}`,
        fix: `remove ${folder}/${NEXT} on the host if it is there, since it stops the next deploy`,
      },
      ...lost,
    ]);
  }

  const names = instances.join(' and ');
  const done = instances.length === 0
    ? `there was no container of this deploy, and ${NEXT} was removed`
    : `${names} and ${NEXT} were removed`;
  if (lost.length === 0) {
    return ok(NAME, instances.length === 0
      ? done
      : `${done}; the logs are in ${folder}/deploy-logs on the host`);
  }
  const { detail, fix = '' } = gapOf(lost);
  return warning(NAME, `${done}, but ${detail}`, fix);
}

/**
 * Clears a new slot that failed: saves the log of each container of this deploy
 * in `deploy-logs` on the host, removes those containers, and then
 * `compose.next.yaml`. No command it sends touches another container.
 *
 * @param run - Runs the commands, one after the other. Nothing is streamed.
 * @param options - Where the app is and which deploy failed.
 * @returns Whether the slot is clear, and one finding named `discard`. While a
 * container may be left, `compose.next.yaml` stays. It never rejects.
 */
export async function discard(run: Runner, options: DiscardOptions): Promise<DiscardResult> {
  let finding: Finding;
  try {
    finding = await clear(run, options);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    finding = gap(
      NAME,
      `the new slot could not be cleared, because of an unexpected error; its containers and ${NEXT} may be left on the host`,
      `remove what ${listOf(options.deploy)} lists on the host, then ${folderOf(options.input)}/${NEXT} if it is there, and report it at https://github.com/open-tomato/service/issues when it stays`,
    );
  }
  return { ok: finding.status !== 'gap', finding };
}
