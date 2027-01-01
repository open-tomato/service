import type { FileHandle } from 'node:fs/promises';

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { readRepoUrl } from './input.js';

/** What the apps file says of one app, in the shape of a `package.json`, for the `manifest` of an `InputSource`. */
export interface AppManifest {
  /** The app's ID, which is its key in the file. */
  readonly name: string;
  /** The checked `https:` URL of its repo, which ends in `.git`. */
  readonly repository: string;
}

/** The app's manifest, or why there is none: one line that says what is wrong and one that says what to do. */
export type AppEntry = { readonly value: AppManifest } | { readonly problem: string };

/** A value, or what is wrong, in lines that repeat neither the file nor an error's message. */
type Attempt<Value> = { readonly value: Value } | { readonly problem: string };

/** The bits of a mode that let the group or others write. */
const WRITABLE_BY_MORE = 0o022;

/** The codes of an error that says there is no such file. */
const MISSING: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

function refuse(detail: string, fix: string): { readonly problem: string } {
  return { problem: `${detail}\n${fix}` };
}

/** The problem of a file that could not be opened or read. Of the error it repeats the code alone. */
function unreadable(error: unknown): { readonly problem: string } {
  const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
  return MISSING.has(code)
    ? refuse('there is no file where the apps file is looked for', 'correct the path of the apps file, or create the file there')
    : refuse(`the apps file could not be read (${code})`, 'put a regular file there that the user who runs the deploy can read');
}

/** The text of the open file, unless its type or its mode refuses it. */
async function readTrusted(handle: FileHandle): Promise<Attempt<string>> {
  const stats = await handle.stat();
  if (!stats.isFile()) return refuse('the apps file is not a regular file', 'put a regular file there, not a folder, a pipe or a device');
  if ((stats.mode & WRITABLE_BY_MORE) !== 0) {
    return refuse(
      'the apps file can be written by its group or by others, so its repos cannot be trusted',
      'check what it says, then let its owner alone write it, with chmod go-w',
    );
  }
  return { value: await handle.readFile('utf8') };
}

/** The text of the file at `path`, from one opening of it. */
async function readText(path: string): Promise<Attempt<string>> {
  try {
    // Without O_NONBLOCK the opening of a pipe waits for a writer.
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      return await readTrusted(handle);
    } finally {
      await handle.close();
    }
  } catch (error) {
    return unreadable(error);
  }
}

function isObject(json: unknown): json is Readonly<Record<string, unknown>> {
  return typeof json === 'object' && json !== null && !Array.isArray(json);
}

/** The apps that `text` holds, by their IDs. */
function parseApps(text: string): Attempt<Readonly<Record<string, unknown>>> {
  let apps: unknown;
  try {
    apps = JSON.parse(text);
  } catch {
    return refuse('the apps file is not valid JSON', 'correct it until a JSON parser takes it, with no comments and no trailing commas');
  }
  return isObject(apps)
    ? { value: apps }
    : refuse('the apps file does not hold a JSON object', 'make it one object that holds each app under its ID');
}

/**
 * Reads what the host's apps file says of one app.
 *
 * @param path - Where the file is. A link is followed.
 * @param app - The app's ID, already checked.
 * @returns The app's manifest, or the problem in two lines, which repeats
 * neither the path, nor the app, nor anything the file holds. It never throws.
 *
 * @example
 * ```ts
 * const entry = await readAppEntry('/etc/deploy/apps.json', 'orders');
 * ```
 */
export async function readAppEntry(path: string, app: string): Promise<AppEntry> {
  const text = await readText(path);
  if ('problem' in text) return text;
  const apps = parseApps(text.value);
  if ('problem' in apps) return apps;

  const example = 'its "repository", such as { "repository": "https://git.example.com/acme/orders.git" }';
  if (!Object.hasOwn(apps.value, app)) {
    return refuse('the apps file has no entry for this app', `check the app's ID, or add the app under it with ${example}`);
  }
  const entry = apps.value[app];
  if (!isObject(entry)) {
    return refuse('the entry of this app in the apps file is not a JSON object', `make it an object with ${example}`);
  }

  const repository = readRepoUrl(entry['repository'], 'the apps file');
  return 'problem' in repository
    ? refuse(repository.problem.detail, repository.problem.fix)
    : { value: { name: app, repository: repository.value } };
}
