import type { Listing } from '../checks/app-folder.js';
import type { Slot } from '../host-file.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { FolderInput, FolderReading } from './folder.js';

import { checkAppFolder } from '../checks/app-folder.js';
import { askInOrder, gap, ok, unanswered } from '../checks/reply.js';
import { listFolderCommands, renameCommands } from '../host-commands.js';

import { stopByHand } from './drain.js';

/** What {@link cutOver} works on. */
export interface CutOverOptions {
  /** Where the app is. It is not checked again. */
  readonly input: FolderInput;
  /** The slot of the new version, which is healthy. */
  readonly slot: Slot;
  /** The old slot and its running containers, read before the stage phase. */
  readonly folder: Pick<FolderReading, 'slot' | 'running'>;
}

/** How the phase ended. */
export interface CutOverResult {
  /** Whether the renames ended with 0, so that the drain is next. If not, `finding` is a gap. */
  readonly ok: boolean;
  /** What the phase did, or how to finish it by hand. */
  readonly finding: Finding;
}

const NAME = 'cut-over';
const COMPOSE = 'compose.yaml';
const PREVIOUS = 'compose.previous.yaml';
const NEXT = 'compose.next.yaml';

function folderOf({ root, appId }: FolderInput): string {
  return `${root}/${appId}`;
}

/** Renames the files, and gives the reason when that did not end with 0. */
async function rename(run: Runner, { input, folder: { slot: old } }: CutOverOptions): Promise<string | undefined> {
  try {
    const reply = await askInOrder(run, renameCommands(input.sshHost, folderOf(input), { keepCurrent: old !== undefined }));
    return reply.result.exitCode === 0
      ? undefined
      : unanswered(reply) ?? 'the host refused a rename';
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    return 'there was an unexpected error';
  }
}

/** Lists the app's folder, or gives `undefined` when what it holds is not known. */
async function list(run: Runner, input: FolderInput): Promise<Listing | undefined> {
  const { sshHost } = input;
  const folder = folderOf(input);
  try {
    return checkAppFolder(await askInOrder(run, listFolderCommands(sshHost, folder)), sshHost, folder).listing;
  } catch {
    return undefined;
  }
}

/** Says which Compose files are there. */
function filesIn(listing: Listing | undefined): string {
  if (!listing) return 'which files are there is not known, since the folder could not be listed';
  const names = [COMPOSE, PREVIOUS, NEXT].filter((name) => listing.has(name));
  if (names.length === 0) return 'the folder holds no Compose file of a deploy';
  const last = names.pop();
  return `the folder holds ${names.length === 0
    ? last
    : `${names.join(', ')} and ${last}`}`;
}

/** What the operator does, from the files that are there. */
function byHand({ input, slot, folder: { slot: old, running } }: CutOverOptions, listing: Listing | undefined): string {
  const { appId, sshHost } = input;
  const folder = folderOf(input);
  const move = (from: string, to: string) => `rename ${folder}/${from} to ${to}`;
  const finish = [
    `make sure that the first line of ${folder}/${COMPOSE} names slot=${slot}`,
    ...(old && running.length > 0
      ? [`only after that ${stopByHand(appId, old)}`]
      : []),
  ];

  if (!listing) {
    return [
      sshHost === undefined
        ? `run "ls -lan ${folder}/" on the host, as the user that deploys, and repair what keeps it from listing the files`
        : `run "ssh ${sshHost}" on this machine and repair what it reports`,
      ...(old
        ? [`if ${NEXT} is there and ${COMPOSE} is too, ${move(COMPOSE, PREVIOUS)}`]
        : []),
      `if ${NEXT} is there, ${move(NEXT, COMPOSE)}`,
      ...finish,
    ].join('; then ');
  }
  if (listing.has(NEXT)) {
    return [
      ...(listing.has(COMPOSE)
        ? [move(COMPOSE, PREVIOUS)]
        : []),
      move(NEXT, COMPOSE),
      ...finish,
    ].join('; then ');
  }
  if (listing.has(COMPOSE)) return finish.join('; then ');

  // The file of the new version is gone, so the only way is back.
  return [
    ...(old && listing.has(PREVIOUS)
      ? [`if the first line of ${folder}/${PREVIOUS} names slot=${old}, ${move(PREVIOUS, COMPOSE)}`]
      : []),
    stopByHand(appId, slot),
    'deploy again',
  ].join('; then ');
}

/**
 * Makes the file of the new version the app's `compose.yaml`, and keeps the one
 * before as `compose.previous.yaml`. No command it sends touches a container.
 *
 * @param run - Runs the commands, one after the other. Nothing is streamed.
 * @param options - Where the app is, the new slot and the old one.
 * @returns Whether the drain is next, and one finding named `cut-over`. A gap
 * names the files that are there, how to finish by hand and what still runs. It
 * never rejects.
 */
export async function cutOver(run: Runner, options: CutOverOptions): Promise<CutOverResult> {
  const { input, slot, folder: { slot: old, running } } = options;
  const reason = await rename(run, options);
  if (reason === undefined) {
    return {
      ok: true,
      finding: ok(NAME, old
        ? `${COMPOSE} is now the file of slot ${slot}, and ${PREVIOUS} that of slot ${old}`
        : `${COMPOSE} is now the file of slot ${slot}`),
    };
  }

  const listing = await list(run, input);
  const serving = old && running.length > 0
    ? `both slots still run, ${old} with the old version and ${slot} with the new one`
    : `slot ${slot} still runs, with the new version`;
  return {
    ok: false,
    finding: gap(NAME, `the renames did not end well: ${reason}; ${filesIn(listing)}; ${serving}`, byHand(options, listing)),
  };
}
