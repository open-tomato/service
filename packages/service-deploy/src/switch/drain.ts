import type { Slot } from '../host-file.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { FolderInput, FolderReading } from './folder.js';

import { gap, ok } from '../checks/reply.js';
import { aliasOf } from '../host-commands.js';

import { stopContainers } from './containers.js';
import { POLL_INTERVAL_MS } from './verify.js';

/** What {@link drain} works on. */
export interface DrainOptions {
  /** Where the app is. It is not checked again. */
  readonly input: FolderInput;
  /** The slot of the new version. */
  readonly slot: Slot;
  /** The old slot and its running containers, read before the stage phase. */
  readonly folder: Pick<FolderReading, 'slot' | 'running'>;
  /** Waits for this many milliseconds. */
  readonly wait: (ms: number) => Promise<void>;
}

/** How the phase ended. */
export interface DrainResult {
  /** Whether nothing of the old slot runs any more. If not, `finding` is a gap. */
  readonly ok: boolean;
  /** What the phase did. */
  readonly finding: Finding;
}

const NAME = 'drain';

/**
 * Says how to stop a slot by hand, as a part of a fix.
 *
 * @param appId - The app's ID.
 * @param slot - The slot to stop.
 * @returns The text, without an end mark.
 */
export function stopByHand(appId: string, slot: Slot): string {
  return `stop with "docker stop" what "docker ps --filter label=open-tomato.app=${appId} --filter label=open-tomato.slot=${slot}" lists on the host`;
}

/**
 * Stops the old slot, one interval after the cut-over. Call it only when the
 * cut-over passed.
 *
 * @param run - Runs the one command. Nothing is streamed.
 * @param options - Both slots, the containers to stop and how to wait.
 * @returns Whether the old slot is stopped, and one finding named `drain`. When
 * no container ran in it, there is neither a wait nor a command. It never
 * rejects.
 */
export async function drain(run: Runner, options: DrainOptions): Promise<DrainResult> {
  const { input: { appId, sshHost }, slot, folder: { slot: old, running }, wait } = options;
  if (!old || running.length === 0) return { ok: true, finding: ok(NAME, 'no older version ran, so there was nothing to stop') };

  let reason: string;
  try {
    await wait(POLL_INTERVAL_MS);
    const stopped = await stopContainers(run, aliasOf(sshHost), running);
    if (stopped.ok) return { ok: true, finding: ok(NAME, `slot ${old} was stopped, and slot ${slot} serves alone`) };
    reason = stopped.reason;
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    reason = 'there was an unexpected error';
  }
  return {
    ok: false,
    finding: gap(
      NAME,
      `the new version serves from slot ${slot}, but the old slot ${old} may still run: ${reason}`,
      `${stopByHand(appId, old)}; while one of them runs, the next deploy does not start`,
    ),
  };
}
