import type { CommandList, Reply } from '../checks/reply.js';
import type { RandomSource, Slot } from '../host-file.js';
import type { DeployInput } from '../input.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { FolderInput, FolderReading, Hook } from './folder.js';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ask, askInOrder, gap, ok, unanswered, warning } from '../checks/reply.js';
import { hostFolderCommand, removeNextCommands, uploadCommands } from '../host-commands.js';
import { appRepo, fillTemplate, instanceSuffix, otherSlot } from '../host-file.js';
import { appImage } from '../input.js';

import { listContainers } from './containers.js';

/** The time limit of {@link startSlot}: 3 minutes. */
export const START_TIMEOUT_MS = 180_000;

/** What {@link stage} works on. */
export interface StageOptions {
  /** The checked input. It is not checked again. */
  readonly input: DeployInput;
  /** The text of the app's Compose template at the tag. */
  readonly template: string;
  /** The ID of this deploy. */
  readonly deploy: string;
  /** Where the app stands, from a reading without gaps. */
  readonly folder: Pick<FolderReading, 'slot' | 'hooks'>;
  /** Where the end of the instance names comes from. Defaults to `node:crypto`. */
  readonly random?: RandomSource | undefined;
}

/** How the phase ended. */
export interface StageResult {
  /** Whether the verify phase is next. If not, `finding` is a gap. */
  readonly ok: boolean;
  /** The slot of the new version. */
  readonly slot: Slot;
  /** The end of the new version's instance names. */
  readonly suffix: string;
  /** What the phase did: a warning when the start command failed and left containers. */
  readonly finding: Finding;
}

const NAME = 'stage';
const NEXT = 'compose.next.yaml';
const TIMED_OUT = 124;

/** Why a command failed. Quotes no output. */
function whyFailed(reply: Reply): string {
  const { command: { timeoutMs }, result: { exitCode } } = reply;
  const ended = `it ended with exit code ${exitCode}`;
  if (exitCode !== TIMED_OUT) return unanswered(reply) ?? ended;
  return timeoutMs === undefined
    ? ended
    : `it did not end within ${timeoutMs / 1000} seconds`;
}

function folderOf({ root, appId }: FolderInput): string {
  return `${root}/${appId}`;
}

/** What {@link startSlot} runs, as a text for the operator. */
function starterOf(hooks: readonly Hook[]): string {
  return hooks.includes('start')
    ? 'hooks/start'
    : 'docker compose up -d';
}

/**
 * Starts the slot of `compose.next.yaml`, through the host's own `hooks/start`
 * when there is one.
 *
 * @param run - Runs the command. Its output is not streamed.
 * @param input - Where the app is. It is not checked again.
 * @param hooks - The hooks the folder has.
 * @returns The command and how it ended. A failure does not say that nothing was
 * started, and after {@link START_TIMEOUT_MS} the host may still be at it.
 */
export function startSlot(run: Runner, input: FolderInput, hooks: readonly Hook[]): Promise<Reply> {
  const name = hooks.includes('start')
    ? 'startHook'
    : 'up';
  return ask(run, hostFolderCommand(input.sshHost, folderOf(input), name, { timeoutMs: START_TIMEOUT_MS }));
}

/** Uploads `text` as `compose.next.yaml`, or gives `undefined` when this machine could not hold it in a file first. */
async function upload(run: Runner, input: FolderInput, text: string): Promise<Reply | undefined> {
  let local: string | undefined;
  try {
    let commands: CommandList;
    try {
      local = await mkdtemp(join(tmpdir(), 'service-deploy-'));
      const path = join(local, NEXT);
      await writeFile(path, text);
      commands = uploadCommands(input.sshHost, folderOf(input), path, NEXT);
    } catch {
      return undefined;
    }
    return await askInOrder(run, commands);
  } finally {
    // The file holds no secret, so one that cannot be removed is no reason to stop a deploy.
    if (local !== undefined) await rm(local, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Removes `compose.next.yaml` again, and gives the gap of what went wrong before. */
async function takeBack(run: Runner, input: FolderInput, detail: string, fix: string): Promise<Finding> {
  const folder = folderOf(input);
  const { result: { exitCode } } = await askInOrder(run, removeNextCommands(input.sshHost, folder));
  return exitCode === 0
    ? gap(NAME, `${detail}; ${NEXT} was removed again`, fix)
    : gap(
      NAME,
      `${detail}; ${NEXT} could not be removed, and whether it is in the app's folder is not known`,
      `${fix}; then remove ${folder}/${NEXT} on the host if it is there, since it stops the next deploy`,
    );
}

/** Judges a start command that failed: a warning when a container of this deploy exists, otherwise a gap. */
async function afterFailedStart(run: Runner, { input, deploy, folder: { hooks } }: StageOptions, reply: Reply): Promise<Finding> {
  const starter = starterOf(hooks);
  const detail = `${starter} failed: ${whyFailed(reply)}`;
  const answer = await listContainers(run, input.sshHost, { deploy });

  // An answer that cannot be read has a line in it, so there is a container.
  const exists = answer.ok
    ? answer.value.length > 0
    : answer.kind === 'unusable';
  if (exists) {
    return warning(
      NAME,
      `${detail}, but there are containers of this deploy, so the verify phase judges them`,
      'go by what the verify phase says; when it passes and this warning comes with every deploy, the start command may give up before the app is healthy',
    );
  }

  const folder = folderOf(input);
  const repair = hooks.includes('start')
    ? `make sure that ${folder}/hooks/start can be run and starts the Compose file it is given, together with compose.override.yaml`
    : `make sure that the networks, volumes and ports which the template and ${folder}/compose.override.yaml name can be used on the host`;
  return takeBack(
    run,
    input,
    answer.ok
      ? `${detail}, and there is no container of this deploy`
      : `${detail}, and whether there is a container of this deploy is not known: ${answer.reason}`,
    `${repair}; before the next deploy, remove what "docker ps --all --filter label=open-tomato.deploy=${deploy}" lists on the host, since the command may have ended after this check`,
  );
}

async function stageSlot(run: Runner, options: StageOptions, slot: Slot, suffix: string): Promise<Finding> {
  const { input, template, deploy, folder: { slot: running, hooks } } = options;
  const { appId, sshHost, tag } = input;
  const folder = folderOf(input);

  if (hooks.includes('pre-switch')) {
    const command = hostFolderCommand(sshHost, folder, 'preSwitchHook');
    const result = await run(command, { stream: true });
    if (result.exitCode !== 0) {
      return gap(
        NAME,
        `hooks/pre-switch failed: ${whyFailed({ command, result })}; nothing of the new version was written to the host`,
        `repair what the hook printed, until ${folder}/hooks/pre-switch ends with 0 on the host`,
      );
    }
  }

  const filled = fillTemplate(template, { app: appId, tag, slot, deploy, suffix, repo: appRepo(input) });
  if (!filled.ok) return gap(NAME, `${NEXT} could not be written: ${filled.problem.detail}`, filled.problem.fix);

  const uploaded = await upload(run, input, filled.text);
  if (!uploaded) {
    return gap(
      NAME,
      sshHost === undefined
        ? `${NEXT} could not be uploaded: this machine could not keep it in a temporary file`
        : `${NEXT} could not be uploaded: this machine could not keep it in a temporary file that sftp can read`,
      sshHost === undefined
        ? 'make sure that the folder for temporary files, which TMPDIR names, can be written to'
        : 'make sure that the folder for temporary files, which TMPDIR names, can be written to and has a short, plain path',
    );
  }
  if (uploaded.result.exitCode !== 0) {
    return takeBack(
      run,
      input,
      `${NEXT} could not be uploaded: ${whyFailed(uploaded)}`,
      sshHost === undefined
        ? `make sure that the user that deploys can write to ${folder}, and that its disk has room`
        : `make sure that "sftp ${sshHost}" logs in without a prompt and can write to ${folder}`,
    );
  }

  const command = hostFolderCommand(sshHost, folder, 'pull');
  const result = await run(command, { stream: true });
  if (result.exitCode !== 0) {
    return takeBack(
      run,
      input,
      `the images of the new version could not be pulled: ${whyFailed({ command, result })}`,
      `repair what the pull printed, until "docker pull ${appImage(input)}" works on the host`,
    );
  }

  const started = await startSlot(run, input, hooks);
  if (started.result.exitCode !== 0) return afterFailedStart(run, options, started);
  return ok(NAME, running
    ? `slot ${slot} was started with ${starterOf(hooks)}, beside slot ${running}`
    : `slot ${slot} was started with ${starterOf(hooks)}, as the first version on the host`);
}

/**
 * Puts the new version on the host and starts it in the other slot, beside the
 * one that runs. No command it sends touches the running slot or its file.
 *
 * @param run - Runs the commands, one after the other. The output of
 * `hooks/pre-switch` and of the pull is streamed.
 * @param options - The input, the template, the deploy's ID and where the app
 * stands.
 * @returns The slot, the end of the instance names and one finding named
 * `stage`. A failure up to the pull has started nothing. It never rejects.
 */
export async function stage(run: Runner, options: StageOptions): Promise<StageResult> {
  const { deploy, input, folder, random } = options;
  const slot = folder.slot
    ? otherSlot(folder.slot)
    : 'a';
  const suffix = instanceSuffix(random);

  let finding: Finding;
  try {
    finding = await stageSlot(run, options, slot, suffix);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    finding = gap(
      NAME,
      'the phase ended in an unexpected error, so what it left on the host is not known',
      `remove what "docker ps --all --filter label=open-tomato.deploy=${deploy}" lists on the host, then ${folderOf(input)}/${NEXT} if it is there, and report it at https://github.com/open-tomato/service/issues when it stays`,
    );
  }
  return { ok: finding.status !== 'gap', slot, suffix, finding };
}
