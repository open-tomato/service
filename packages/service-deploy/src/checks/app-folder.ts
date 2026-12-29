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
 * @param reply - The answer to `sftpListCommand`.
 * @param sshHost - The host's ssh alias.
 * @param folder - The folder that was listed.
 * @returns The finding `app-folder`, and what the folder holds: nothing when it
 * does not exist, and `undefined` when that is not known.
 */
export function checkAppFolder(
  reply: Reply,
  sshHost: string,
  folder: string,
): { readonly finding: Finding; readonly listing: Listing | undefined } {
  const name = 'app-folder';
  const unknown = (finding: Finding) => ({ finding, listing: undefined });
  const reason = unanswered(reply);
  if (reason) return unknown(unreachable(name, 'the app\'s folder and the files in it', reason, sshHost));

  const { exitCode, stdout, stderr } = reply.result;
  if (exitCode !== 0 && NO_SUCH_FOLDER.test(stderr)) {
    return {
      finding: gap(
        name,
        `the app's folder ${folder} does not exist on the host, or the login cannot see it`,
        `create ${folder} on the host, or correct DEPLOY_ROOT`,
      ),
      listing: new Map(),
    };
  }
  if (exitCode !== 0) {
    return unknown(gap(
      name,
      `the app's folder ${folder} could not be listed, so nothing in it was checked`,
      `let the login read ${folder} on the host`,
    ));
  }

  const listing = parseListing(stdout, folder);
  return listing.size === 0
    ? unknown(gap(
      name,
      `${folder} on the host is not a folder, so nothing in it was checked`,
      'move it away and create the app\'s folder in its place, or correct DEPLOY_ROOT',
    ))
    : { finding: ok(name, `the app's folder ${folder} exists`), listing };
}
