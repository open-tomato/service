/** How the fake host reads what it is given: the files of an app's folder and the commands that change them. */

import type { Command } from '../src/runner.js';

/** The variables of a `.env` file, which Compose reads from the project's folder. */
export function variablesOf(env: string): Readonly<Record<string, string>> {
  return Object.fromEntries(Array.from(env.matchAll(/^([A-Za-z_]\w*)=(.*)$/gm), ([, name, value]) => [name, value]));
}

export interface Service {
  readonly name: string;
  readonly labels: Record<string, string>;
}

/** Reads the project's name and each service's labels from a filled template. */
export function readCompose(
  text: string,
  variables: Readonly<Record<string, string>>,
): { readonly project: string; readonly services: readonly Service[] } {
  const value = (raw: string) => raw
    .replace(/^(["'])(.*)\1$/, '$2')
    .replace(/\$\{(\w+)\}/g, (_, name: string) => variables[name] ?? '');
  const services: Service[] = [];
  let project = '';
  let inServices = false;

  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) inServices = /^services:\s*$/.test(line);
    project = value(/^name:\s*(\S+)/.exec(line)?.[1] ?? project);
    if (!inServices) continue;

    const service = /^ {2}([\w-]+):\s*$/.exec(line)?.[1];
    if (service) services.push({ name: service, labels: {} });
    const [, label, raw = ''] = /^\s+(open-tomato\.\w+):\s*(.*?)\s*$/.exec(line) ?? [];
    const current = services.at(-1);
    if (label && current) current.labels[label] = value(raw);
  }
  return { project, services };
}

/** How many containers the override asks of each service, as in `serve:` with `scale: 2` under it. */
export function readScales(text: string): Readonly<Record<string, number>> {
  const scales: Record<string, number> = {};
  let service: string | undefined;
  for (const line of text.split('\n')) {
    service = /^ {2}([\w-]+):\s*$/.exec(line)?.[1] ?? service;
    const scale = /^ {4}scale:\s*(\d+)\s*$/.exec(line)?.[1];
    if (service && scale) scales[service] = Number(scale);
  }
  return scales;
}

/** A line of an sftp batch the host can carry out. */
export type BatchLine =
  | { readonly step: 'list'; readonly name: string }
  | { readonly step: 'upload'; readonly name: string; readonly localPath: string }
  | { readonly step: 'rename'; readonly name: string; readonly to: string }
  | { readonly step: 'remove'; readonly name: string };

/** A name in the app's folder or in its `deploy-logs`. */
const FILE_NAME = /^(?:deploy-logs\/)?(?!\.\.?$)[\w.-]+$/;

function readLine(line: string, folder: string): BatchLine | undefined {
  const listed = /^ls -lan (\S+)$/.exec(line)?.[1];
  if (listed === folder || listed === `${folder}/hooks`) return { step: 'list', name: listed };

  const [, quoted, target = ''] = /^put "((?:[^"\\]|\\.)*)" (\S+)$/.exec(line) ?? [];
  if (quoted !== undefined && FILE_NAME.test(target)) {
    return { step: 'upload', name: target, localPath: quoted.replace(/\\(.)/g, '$1') };
  }
  const [, from = '', to = ''] = /^rename (\S+) (\S+)$/.exec(line) ?? [];
  if (FILE_NAME.test(from) && FILE_NAME.test(to)) return { step: 'rename', name: from, to };

  const removed = /^rm (\S+)$/.exec(line)?.[1] ?? '';
  return FILE_NAME.test(removed)
    ? { step: 'remove', name: removed }
    : undefined;
}

/** The lines of a batch for the app's `folder`, or `undefined` when the host does not know one of them. */
export function readBatch(stdin: string, folder: string): readonly BatchLine[] | undefined {
  const lines: BatchLine[] = [];
  let inFolder = false;
  for (const text of stdin.split('\n').filter((each) => each !== '')) {
    if (text === `cd ${folder}`) inFolder = true;
    else if (text !== '-mkdir deploy-logs' || !inFolder) {
      const line = readLine(text, folder);
      // A line that changes something names it from the app's folder.
      if (!line || (line.step !== 'list' && !inFolder)) return undefined;
      lines.push(line);
    }
  }
  return lines;
}

/**
 * What a command on a file of the host itself asks: the work of a batch line, or
 * the folder of the logs, which a batch makes on the way to an upload.
 */
export type FileWork = BatchLine | { readonly step: 'makeLogs' };

/**
 * Reads an `ls`, `cp`, `mkdir`, `mv` or `rm` of the host itself, in the shapes
 * `src/host-commands.ts` builds.
 *
 * @returns The work, or `undefined` for another shape, and for a path that is not
 * in the app's `folder`. Only the local file a `cp` reads can be elsewhere.
 */
export function readFileCommand({ program, args }: Command, folder: string): FileWork | undefined {
  /** The name a path has in the folder, or `''` for a path outside it. */
  const inFolder = (path = '') => {
    const name = path.slice(folder.length + 1);
    return path.startsWith(`${folder}/`) && FILE_NAME.test(name)
      ? name
      : '';
  };
  /** The arguments after `flags`, when the command has those and `count` more. */
  const after = (count: number, ...flags: readonly string[]) => args.length === flags.length + count
    && flags.every((flag, at) => args[at] === flag)
    ? args.slice(flags.length)
    : [];

  if (program === 'ls') {
    const [path] = after(1, '-lan');
    const listed = [folder, `${folder}/hooks`].find((each) => path === `${each}/`);
    return listed === undefined
      ? undefined
      : { step: 'list', name: listed };
  }
  if (program === 'cp') {
    const [localPath = '', target] = after(2, '-T', '--');
    const name = inFolder(target);
    return name
      ? { step: 'upload', name, localPath }
      : undefined;
  }
  if (program === 'mv') {
    const [from, to] = after(2, '-f', '-T', '--').map(inFolder);
    return from && to
      ? { step: 'rename', name: from, to }
      : undefined;
  }
  if (program === 'mkdir') {
    const [path] = after(1, '-p', '--');
    return path === `${folder}/deploy-logs`
      ? { step: 'makeLogs' }
      : undefined;
  }
  const name = inFolder(after(1, '--')[0]);
  return program === 'rm' && name
    ? { step: 'remove', name }
    : undefined;
}
