import type { HostAlias } from '../host-commands.js';
import type { Finding } from '../records.js';
import type { Reply } from './reply.js';

import { gap, ok, unanswered, unreachable } from './reply.js';

/** One entry of a folder on the host. */
export interface ListedEntry {
  /** The type and the permissions, such as `drwxr-xr-x`. */
  readonly mode: string;
  /** The owner's name, or its number where the host has no name for it. */
  readonly owner: string;
}

/** The entries of a folder on the host, each by its name. */
export type Listing = ReadonlyMap<string, ListedEntry>;

const NO_SUCH_FOLDER = /^Can't ls: .* not found/m;
/** What `ls` says of the folder it was given. The slash at the end tells that from what it says of an entry. */
const LS_NO_SUCH_FOLDER = /^ls: .*\/['"]?: No such file or directory$/m;
const LS_NOT_A_FOLDER = /^ls: .*\/['"]?: Not a directory$/m;
const LISTED = /^([a-z-][rwxsStT-]{9})\S*\s+\S+\s+(\S+)\s/;

/**
 * Reads what sftp prints for `ls -lan <folder>`.
 *
 * @param stdout - The output, its echo of the command included.
 * @param folder - The folder as it was given to sftp, which opens every path with it.
 * @returns Each entry by its name, `.` and `..` included. Empty when the path is not a folder.
 */
export function parseListing(stdout: string, folder: string): Listing {
  const prefix = ` ${folder}/`;
  return new Map(stdout.split('\n').flatMap((line) => {
    const [, mode, owner] = LISTED.exec(line) ?? [];
    // A name cannot hold a slash, so the prefix marks where the path starts.
    const at = line.indexOf(prefix);
    return mode !== undefined && owner !== undefined && at !== -1
      ? [[line.slice(at + prefix.length), { mode, owner }] as const]
      : [];
  }));
}

/** An entry of `ls`: mode, links, owner, group, size or device numbers, date, and after one space the name. */
const LS_ENTRY = /^([a-z-][rwxsStT-]{9})\S*\s+\d+\s+(\S+)\s+\S+\s+(?:\d+,\s+)?\d+\s+[A-Z][a-z]{2}\s+\d+\s+[\d:]+ (.+)$/;
/** What `ls` puts between a link and its target. */
const ARROW = ' -> ';

/**
 * Reads what `ls -lan <folder>/` prints in the C locale.
 *
 * @param stdout - The output, its `total` line included.
 * @returns Each entry by its name, `.` and `..` included. A link is there by its
 * own name, up to the first ` -> ` in the line.
 */
export function parseLs(stdout: string): Listing {
  return new Map(stdout.split('\n').flatMap((line) => {
    const [, mode, owner, shown] = LS_ENTRY.exec(line) ?? [];
    if (mode === undefined || owner === undefined || shown === undefined) return [];
    // Only a link has a target: any other file can have an arrow in its name.
    const name = mode.startsWith('l')
      ? shown.split(ARROW, 1).join('')
      : shown;
    return [[name, { mode, owner }] as const];
  }));
}

/**
 * Reads the listing of a folder on the host.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host. It says which program listed.
 * @param stdout - What that program printed.
 * @param folder - The folder that was listed.
 * @returns Each entry by its name. A folder always has `.`, so an empty listing is none of a folder.
 */
export function readListing(sshHost: HostAlias, stdout: string, folder: string): Listing {
  return sshHost === undefined
    ? parseLs(stdout)
    : parseListing(stdout, folder);
}

/** Whether an entry is a folder itself, and not a link to one. */
export function isFolder({ mode }: ListedEntry): boolean {
  return mode.startsWith('d');
}

function checkFile(name: string, file: string, purpose: string, folder: string, listing: Listing): Finding {
  const entry = listing.get(file);
  const fix = `create the file ${folder}/${file} on the host, with ${purpose}`;
  if (!entry) return gap(name, `the app's folder has no ${file}`, fix);
  return isFolder(entry)
    ? gap(name, `${file} in the app's folder is a folder, not a file`, `remove that folder, then ${fix}`)
    : ok(name, `the app's folder holds ${file}`);
}

/** Checks the two files of an app's folder that only the operator writes. */
export function checkHostFiles(folder: string, listing: Listing): readonly Finding[] {
  return [
    checkFile('env-file', '.env', 'the app\'s settings', folder, listing),
    checkFile('compose-override', 'compose.override.yaml', 'what is particular to this host', folder, listing),
  ];
}

/**
 * Reads the answer to the listing of an app's folder.
 *
 * @param reply - The answer to `listFolderCommands`.
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param folder - The folder that was listed.
 * @returns The finding `app-folder`, and what the folder holds: nothing when it
 * does not exist, and `undefined` when that is not known.
 */
export function checkAppFolder(
  reply: Reply,
  sshHost: HostAlias,
  folder: string,
): { readonly finding: Finding; readonly listing: Listing | undefined } {
  const name = 'app-folder';
  const onHost = sshHost === undefined;
  const unknown = (finding: Finding) => ({ finding, listing: undefined });
  const reason = unanswered(reply);
  if (reason) return unknown(unreachable(name, 'the app\'s folder and the files in it', reason, sshHost, `ls -lan ${folder}/`));

  const { exitCode, stdout, stderr } = reply.result;
  const missing = onHost
    ? LS_NO_SUCH_FOLDER
    : NO_SUCH_FOLDER;
  if (exitCode !== 0 && missing.test(stderr)) {
    return {
      finding: gap(
        name,
        onHost
          ? `the app's folder ${folder} does not exist on the host`
          : `the app's folder ${folder} does not exist on the host, or the login cannot see it`,
        `create ${folder} on the host, or correct DEPLOY_ROOT`,
      ),
      listing: new Map(),
    };
  }

  const listing = readListing(sshHost, stdout, folder);
  // ls fails for a file and says so. sftp ends with 0 and lists the file alone.
  const notAFolder = onHost
    ? exitCode !== 0 && LS_NOT_A_FOLDER.test(stderr)
    : exitCode === 0 && listing.size === 0;
  if (notAFolder) {
    return unknown(gap(
      name,
      `${folder} on the host is not a folder, so nothing in it was checked`,
      'move it away and create the app\'s folder in its place, or correct DEPLOY_ROOT',
    ));
  }
  return exitCode === 0 && listing.size > 0
    ? { finding: ok(name, `the app's folder ${folder} exists`), listing }
    : unknown(gap(
      name,
      `the app's folder ${folder} could not be listed, so nothing in it was checked`,
      onHost
        ? `let the user that deploys read ${folder} on the host, until "ls -lan ${folder}/" lists it without an error`
        : `let the login read ${folder} on the host`,
    ));
}
