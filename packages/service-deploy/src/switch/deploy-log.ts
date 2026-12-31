import type { CommandList } from '../checks/reply.js';
import type { Slot } from '../host-file.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { FolderInput } from './folder.js';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { askInOrder, unanswered, warning } from '../checks/reply.js';
import { uploadLogCommands } from '../host-commands.js';

/** What the host keeps of one deploy. */
export interface DeployLog {
  /** The deploy's ID, checked by the caller: it names the file. */
  readonly deploy: string;
  /** The app's ID. */
  readonly app: string;
  readonly tag: string;
  /** The slot of the new version, or `null` when the stage phase gave none. */
  readonly slot: Slot | null;
  /** Who deployed. */
  readonly actor: string;
  /** The names of the new version's instances, also of those that were not started. */
  readonly instances: readonly string[];
  /** The finding of each phase that ran, in order. */
  readonly phases: readonly Finding[];
}

const NAME = 'deploy-log';

/** The fields of `log` and no others, as the text of the file. */
function textOf({ deploy, app, tag, slot, actor, instances, phases }: DeployLog): string {
  return `${JSON.stringify({ deploy, app, tag, slot, actor, instances, phases }, null, 2)}\n`;
}

async function upload(run: Runner, { root, appId, sshHost }: FolderInput, log: DeployLog): Promise<Finding | undefined> {
  const folder = `${root}/${appId}`;
  const detail = 'the log of this deploy could not be saved on the host';
  let local: string | undefined;
  try {
    let commands: CommandList;
    try {
      local = await mkdtemp(join(tmpdir(), 'service-deploy-'));
      const path = join(local, 'deploy.json');
      await writeFile(path, textOf(log));
      commands = uploadLogCommands(sshHost, folder, path, `${log.deploy}.json`);
    } catch {
      return warning(
        NAME,
        sshHost === undefined
          ? `${detail}: this machine could not keep it in a temporary file`
          : `${detail}: this machine could not keep it in a temporary file that sftp can read`,
        sshHost === undefined
          ? 'make sure that the folder for temporary files, which TMPDIR names, can be written to'
          : 'make sure that the folder for temporary files, which TMPDIR names, can be written to and has a short, plain path',
      );
    }

    const reply = await askInOrder(run, commands);
    return reply.result.exitCode === 0
      ? undefined
      : warning(
        NAME,
        `${detail}: ${unanswered(reply) ?? 'the upload was refused'}`,
        sshHost === undefined
          ? `make sure that the user that deploys can make ${folder}/deploy-logs and write to it, and that its disk has room`
          : `make sure that "sftp ${sshHost}" logs in without a prompt and can write to ${folder}/deploy-logs`,
      );
  } finally {
    // The file holds no secret, so one that cannot be removed is no reason for a warning.
    if (local !== undefined) await rm(local, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Saves the log of a deploy as `deploy-logs/<deploy id>.json` in the app's folder
 * on the host.
 *
 * @param run - Runs the commands, one after the other. Nothing is streamed.
 * @param input - Where the app is. It is not checked again.
 * @param log - What to save.
 * @returns A warning named `deploy-log` when it could not be saved, otherwise
 * `undefined`. It never rejects.
 */
export async function writeDeployLog(run: Runner, input: FolderInput, log: DeployLog): Promise<Finding | undefined> {
  try {
    return await upload(run, input, log);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    return warning(
      NAME,
      'the log of this deploy could not be saved on the host, because of an unexpected error',
      'report it at https://github.com/open-tomato/service/issues when it stays',
    );
  }
}
