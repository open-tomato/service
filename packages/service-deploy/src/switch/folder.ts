import type { Listing } from '../checks/app-folder.js';
import type { HostAlias } from '../host-commands.js';
import type { Slot } from '../host-file.js';
import type { DeployInput } from '../input.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { ContainerState, DockerAnswer, ListedContainer } from './containers.js';

import { checkAppFolder, checkHostFiles, readListing } from '../checks/app-folder.js';
import { ask, askInOrder, gap, ok, unanswered, unreachable } from '../checks/reply.js';
import { QUICK_TIMEOUT_MS } from '../commands.js';
import { hostFolderCommand, listFolderCommands, listHooksCommands, typedOnHost } from '../host-commands.js';
import { otherSlot, readHeader } from '../host-file.js';

import { listContainers } from './containers.js';

/** The part of the checked input that says where the app is. */
export type FolderInput = Pick<DeployInput, 'appId' | 'sshHost' | 'root'>;

const HOOKS = ['pre-switch', 'start'] as const;

/** A program of the host's own in `hooks`, which a switch runs when it is there. */
export type Hook = typeof HOOKS[number];

/** Where an app stands on the host. */
export interface FolderReading {
  /** The slot `compose.yaml` names. `undefined` before the first deploy, and when a gap says that it is not known. */
  readonly slot: Slot | undefined;
  /** The IDs of the containers that run in that slot. */
  readonly running: readonly string[];
  /** The hooks that exist, in the order a switch runs them. */
  readonly hooks: readonly Hook[];
  /** Every reason a switch cannot start, each with its fix. Unless it is empty, the rest is not to be acted on. */
  readonly gaps: readonly Finding[];
  /** The gaps, and in the same order what is as it should be: the folder, its files and that no deploy is unfinished. */
  readonly findings: readonly Finding[];
  /** What the folder holds: nothing when it does not exist, and `undefined` when that is not known. */
  readonly listing: Listing | undefined;
}

/** A value read from the host, or the gap that says why it is not known. Neither when there is nothing to read. */
interface Reading<Value> {
  readonly value?: Value;
  readonly gap?: Finding;
}

/** Where the app is on the host. */
interface Place {
  readonly appId: string;
  readonly sshHost: HostAlias;
  readonly folder: string;
}

const COMPOSE = 'compose.yaml';
const PREVIOUS = 'compose.previous.yaml';
const NEXT = 'compose.next.yaml';

/** The states in which Docker holds a container's process, or is about to start it again. */
const RUNNING: ReadonlySet<ContainerState> = new Set(['running', 'restarting', 'paused']);

/** How a fix goes on once a repair is made. There is no check to run on the host itself: a deploy opens with one. */
function checkAgain({ sshHost }: Place): string {
  return sshHost === undefined
    ? 'start the deploy again'
    : 'check again';
}

const NO_OTHER_DEPLOY = 'make sure no deploy of this app is running';

function runs({ state }: ListedContainer): boolean {
  return RUNNING.has(state);
}

/** The Compose projects of `containers`, as a text, or `undefined` when there is no container. */
function projectsOf(appId: string, containers: readonly ListedContainer[]): string | undefined {
  const slots = [...new Set(containers.map(({ slot }) => slot))].sort();
  return slots.length === 0
    ? undefined
    : slots.map((slot) => `${appId}-${slot}`).join(' and ');
}

/** How the operator finds the containers a fix is about. */
function howToList(appId: string): string {
  return `"docker ps --all --filter label=open-tomato.app=${appId}" lists the app's containers on the host`;
}

async function readHooks(run: Runner, { sshHost, folder }: Place, listing: Listing | undefined): Promise<Reading<readonly Hook[]>> {
  if (!listing?.has('hooks')) return {};

  const name = 'hooks';
  const reply = await askInOrder(run, listHooksCommands(sshHost, folder));
  const reason = unanswered(reply);
  if (reason) return { gap: unreachable(name, 'the hooks in the app\'s folder', reason, sshHost, `ls -lan ${folder}/hooks/`) };

  const { exitCode, stdout } = reply.result;
  const entries = readListing(sshHost, stdout, `${folder}/hooks`);
  // A folder always lists itself, so no entry means that it is none.
  return exitCode === 0 && entries.has('.')
    ? { value: HOOKS.filter((hook) => entries.has(hook)) }
    : {
      gap: gap(
        name,
        'hooks in the app\'s folder could not be listed as a folder, so whether a hook has to run is not known',
        `make ${folder}/hooks on the host a folder that the login can read, or remove it when the app has no hook`,
      ),
    };
}

async function readSlot(run: Runner, { appId, sshHost, folder }: Place, listing: Listing | undefined): Promise<Reading<Slot>> {
  if (!listing?.has(COMPOSE)) return {};

  const name = 'compose-file';
  const reply = await ask(run, hostFolderCommand(sshHost, folder, 'composeFile', { timeoutMs: QUICK_TIMEOUT_MS }));
  const reason = unanswered(reply);
  if (reason) return { gap: unreachable(name, `${COMPOSE} in the app's folder`, reason, sshHost, `cat ${folder}/${COMPOSE}`) };
  if (reply.result.exitCode !== 0) {
    return {
      gap: gap(
        name,
        `${COMPOSE} in the app's folder could not be read, so the running slot is not known`,
        `make ${folder}/${COMPOSE} on the host a file that the login can read`,
      ),
    };
  }

  const header = readHeader(reply.result.stdout);
  const fix = `if a deploy wrote ${folder}/${COMPOSE}, give it back the first line it had; if not, stop the containers it started and move it out of the folder, so that the next deploy counts as the first`;
  if (!header) return { gap: gap(name, `${COMPOSE} in the app's folder does not open with the header a deploy writes, so the running slot is not known`, fix) };
  return header.app === appId
    ? { value: header.slot }
    : { gap: gap(name, `the header of ${COMPOSE} in the app's folder names another app, so the running slot is not known`, fix) };
}

function containersUnread({ appId, sshHost }: Place, { kind, reason }: Extract<DockerAnswer<never>, { ok: false }>): Finding {
  const name = 'containers';
  if (kind === 'unreachable') return unreachable(name, 'the app\'s containers', reason, sshHost, 'docker ps');
  return gap(
    name,
    `the app's containers could not be read: ${reason}`,
    kind === 'failed'
      ? `let the login use Docker on the host, until "${typedOnHost(sshHost, 'docker ps')}" prints a list`
      : `remove each container that no deploy started, or start it without the label open-tomato.app; ${howToList(appId)}`,
  );
}

const UNFINISHED = 'unfinished-deploy';

/** The gap of a `compose.next.yaml` that is still there. */
function unfinished(place: Place, listing: Listing, slot: Slot | undefined, containers: readonly ListedContainer[]): Finding {
  const { appId, folder } = place;
  const name = UNFINISHED;
  const left = `${NEXT} is left in the app's folder`;
  const removeFile = `remove ${folder}/${NEXT} on the host`;

  if (slot) {
    const project = projectsOf(appId, containers.filter((each) => each.slot === otherSlot(slot)));
    return project
      ? gap(
        name,
        `${left} and there are containers of the project ${project}: a deploy did not finish`,
        `${NO_OTHER_DEPLOY}, then remove the containers of ${project} and after them ${removeFile}; ${howToList(appId)}`,
      )
      : gap(name, `${left}: a deploy did not finish`, `${NO_OTHER_DEPLOY}, then ${removeFile}`);
  }
  if (listing.has(COMPOSE)) {
    return gap(
      name,
      `${left}: a deploy did not finish`,
      `repair ${COMPOSE} first, since its header says which slot serves; then ${checkAgain(place)}, which names what the deploy left`,
    );
  }
  if (listing.has(PREVIOUS)) {
    return gap(
      name,
      `${COMPOSE} is missing beside ${PREVIOUS} and ${NEXT}: a deploy ended halfway through renaming them`,
      `${NO_OTHER_DEPLOY}, then first rename ${folder}/${PREVIOUS} to ${COMPOSE} on the host; then ${checkAgain(place)}, which names what else the deploy left`,
    );
  }

  const projects = projectsOf(appId, containers);
  return projects
    ? gap(
      name,
      `${left} with no ${COMPOSE}, and there are containers of the project ${projects}: a first deploy did not finish`,
      `${NO_OTHER_DEPLOY}; if one of them serves the app, first put the file that started it in place as ${COMPOSE}, then ${checkAgain(place)}; if none does, remove them and after them ${removeFile}; ${howToList(appId)}`,
    )
    : gap(name, `${left} with no ${COMPOSE}: a first deploy did not finish`, `${NO_OTHER_DEPLOY}, then ${removeFile}`);
}

/** The gap of containers that run where the folder's files say that none does, if there are any. */
function outOfPlace({ appId, folder }: Place, listing: Listing, slot: Slot | undefined, containers: readonly ListedContainer[]): Finding | undefined {
  const name = 'containers';
  // Without a slot from a `compose.yaml` that is there, any of them may be the right one.
  if (!slot && listing.has(COMPOSE)) return undefined;
  const project = projectsOf(appId, containers.filter((each) => runs(each) && each.slot !== slot));
  if (!project) return undefined;

  return slot
    ? gap(
      name,
      `containers of the project ${project} run, but ${COMPOSE} names slot ${slot}`,
      `make sure the containers of ${appId}-${slot} serve the app, then stop those of ${project}; ${howToList(appId)}`,
    )
    : gap(
      name,
      `containers of the project ${project} run, but the app's folder has no ${COMPOSE} that says which version they are`,
      `put the file that started them back as ${folder}/${COMPOSE}, or stop them so that the next deploy counts as the first; ${howToList(appId)}`,
    );
}

/**
 * Reads where an app stands on the host: which slot runs, and whether a switch
 * can start. Writes nothing.
 *
 * @param run - Runs the commands, at most two at once.
 * @param input - The checked input. It is not checked again.
 * @returns The slot, its running containers, the hooks and every gap, always in
 * the same order. No gap quotes what the host printed.
 */
export async function readFolder(run: Runner, input: FolderInput): Promise<FolderReading> {
  const { appId, sshHost, root } = input;
  const place: Place = { appId, sshHost, folder: `${root}/${appId}` };

  const [reply, answer] = await Promise.all([
    askInOrder(run, listFolderCommands(sshHost, place.folder)),
    listContainers(run, sshHost, { app: appId }),
  ]);
  const { finding, listing } = checkAppFolder(reply, sshHost, place.folder);
  const containers = answer.ok
    ? answer.value
    : [];

  const [hooks, compose] = await Promise.all([readHooks(run, place, listing), readSlot(run, place, listing)]);
  const slot = compose.value;

  // An unfinished deploy's gap names what it left running. A second gap could have the operator stop the slot that serves.
  const leftover = listing?.has(NEXT);
  const findings = [
    finding,
    ...(listing
      ? checkHostFiles(place.folder, listing)
      : []),
    hooks.gap,
    listing && (leftover
      ? unfinished(place, listing, slot, containers)
      : ok(UNFINISHED, 'no unfinished deploy is left')),
    compose.gap,
    answer.ok
      ? undefined
      : containersUnread(place, answer),
    listing && !leftover
      ? outOfPlace(place, listing, slot, containers)
      : undefined,
  ].filter((each) => each !== undefined);

  return {
    slot,
    running: containers.filter((each) => each.slot === slot && runs(each)).map(({ id }) => id),
    hooks: hooks.value ?? [],
    gaps: findings.filter(({ status }) => status === 'gap'),
    findings,
    listing,
  };
}
