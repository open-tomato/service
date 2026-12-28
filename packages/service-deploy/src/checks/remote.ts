import type { DeployInput } from '../input.js';
import type { Finding } from '../records.js';
import type { Command, CommandResult, Runner } from '../runner.js';

import { dockerCommand, QUICK_TIMEOUT_MS, sftpListCommand, sshCommand } from '../commands.js';

/** The part of the checked input the host is checked against. */
export type RemoteInput = Pick<DeployInput, 'appId' | 'sshHost' | 'root' | 'proxyNetwork'>;

/** One entry of a folder on the host. */
export interface ListedEntry {
  /** The type and the permissions, such as `drwxr-xr-x`. */
  readonly mode: string;
  /** The owner's name, or its number where the host has no name for it. */
  readonly owner: string;
}

type Listing = ReadonlyMap<string, ListedEntry>;

/** A command and how it ended. */
interface Reply {
  readonly command: Command;
  readonly result: CommandResult;
}

/** The uid an app runs as in its container. */
const APP_UID = '1000';

const NOT_STARTED = /: could not be started \([^)]*\)\n$/;
const STOPPED = /: stopped by \w+\n$/;
const TIMED_OUT = 124;
const SSH_FAILED = 255;
/** How Docker's client reports that the `ssh` it opened has failed. */
const DOCKER_SSH_FAILED = /exited with exit status 255/;

const NO_SUCH_NETWORK = /No such network|network \S+ not found/;
const NO_SUCH_FOLDER = /^Can't ls: .* not found/m;
/** `getent` ends with this when it ran and found no account. */
const NO_SUCH_ACCOUNT = 2;

const LISTED = /^([a-z-][rwxsStT-]{9})\S*\s+\S+\s+(\S+)\s/;

const GC_SIZES = ['defaultKeepStorage', 'defaultReservedSpace', 'defaultMaxUsedSpace'] as const;
const GC_RULE_SIZES = ['keepStorage', 'reservedSpace', 'maxUsedSpace'] as const;

function ok(name: string, detail: string): Finding {
  return { name, status: 'ok', detail };
}

function gap(name: string, detail: string, fix: string): Finding {
  return { name, status: 'gap', detail, fix };
}

function warning(name: string, detail: string, fix: string): Finding {
  return { name, status: 'warning', detail, fix };
}

/**
 * Why a command got no answer from the host, or `undefined` when the host was
 * reached and a failure is its answer. Quotes no output: it can name the host.
 */
function unanswered({ command, result: { exitCode, stderr } }: Reply): string | undefined {
  if (exitCode === 0) return undefined;
  if (NOT_STARTED.test(stderr)) return `${command.program} could not be started on this machine`;
  if (STOPPED.test(stderr)) return `${command.program} was stopped before it answered`;
  if (exitCode === TIMED_OUT) return 'the host did not answer in time';
  return exitCode === SSH_FAILED || DOCKER_SSH_FAILED.test(stderr)
    ? 'the ssh connection to the host failed'
    : undefined;
}

function unreachable(name: string, unchecked: string, reason: string, { sshHost }: RemoteInput): Finding {
  return gap(
    name,
    `${unchecked} could not be checked: ${reason}`,
    `run "ssh ${sshHost}" on this machine and repair what it reports: it has to log in without a prompt`,
  );
}

function checkDocker(reply: Reply, input: RemoteInput): Finding {
  const reason = unanswered(reply);
  if (reason) return unreachable('docker', 'Docker on the host', reason, input);
  return reply.result.exitCode === 0
    ? ok('docker', 'Docker on the host answers')
    : gap(
      'docker',
      'Docker on the host did not answer',
      `install and start Docker on the host and let the login use it, until "ssh ${input.sshHost} docker version" prints a server version`,
    );
}

function checkCompose(reply: Reply, input: RemoteInput): Finding {
  const reason = unanswered(reply);
  if (reason) return unreachable('compose', 'Docker Compose on the host', reason, input);
  return reply.result.exitCode === 0
    ? ok('compose', 'the host has Docker Compose')
    : gap(
      'compose',
      'the host has no Docker Compose that the login can run',
      'install Docker\'s Compose plugin on the host, until "docker compose version" prints a version there',
    );
}

function checkProxyNetwork(reply: Reply, input: RemoteInput): Finding {
  const name = 'proxy-network';
  const { proxyNetwork } = input;
  const reason = unanswered(reply);
  if (reason) return unreachable(name, 'the proxy network', reason, input);

  const { exitCode, stdout, stderr } = reply.result;
  // Docker also finds a network by the start of its ID, so the name it answers with is compared.
  if (exitCode === 0 && stdout.trim() === proxyNetwork) return ok(name, `the network ${proxyNetwork} exists`);
  if (exitCode === 0 || NO_SUCH_NETWORK.test(stderr)) {
    return gap(
      name,
      `the host has no network named ${proxyNetwork}`,
      `set DEPLOY_PROXY_NETWORK to the network the proxy is on, as docker network ls prints it on the host, or make it with "docker network create ${proxyNetwork}" and join the proxy to it`,
    );
  }
  return gap(
    name,
    'the proxy network could not be checked: Docker on the host did not answer',
    'close the docker gap first, then run the check again',
  );
}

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

function isFolder({ mode }: ListedEntry): boolean {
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

function checkUnfinished(folder: string, listing: Listing): Finding {
  const name = 'unfinished-deploy';
  return listing.has('compose.next.yaml')
    ? gap(
      name,
      'compose.next.yaml is left in the app\'s folder: a deploy did not finish',
      `make sure no deploy of this app is running, then remove ${folder}/compose.next.yaml on the host`,
    )
    : ok(name, 'no unfinished deploy is left');
}

/**
 * Whether an owner is uid 1000, or `undefined` when the owner is a name and the
 * host did not say which name uid 1000 has.
 */
function isAppUid(owner: string, { exitCode, stdout }: CommandResult): boolean | undefined {
  if (/^\d+$/.test(owner)) return owner === APP_UID;
  if (exitCode === NO_SUCH_ACCOUNT) return false;
  const [account, , uid] = stdout.split(':');
  return exitCode === 0
    ? account === owner && uid === APP_UID
    : undefined;
}

function checkData(folder: string, listing: Listing, account: Reply): Finding {
  const name = 'data-folder';
  const path = `${folder}/data`;
  const chown = `run "sudo chown -R ${APP_UID}:${APP_UID} ${path}" on the host`;
  const create = `create the folder ${path} on the host, then ${chown}`;
  const writable = ok(name, `uid ${APP_UID} can write the data folder`);

  const entry = listing.get('data');
  if (!entry) return gap(name, 'the app\'s folder has no data', create);
  if (entry.mode.startsWith('l')) {
    return warning(
      name,
      `data in the app's folder is a link, so whether uid ${APP_UID} can write its target was not checked`,
      `make sure on the host that the folder it points to belongs to uid ${APP_UID}`,
    );
  }
  if (!isFolder(entry)) return gap(name, 'data in the app\'s folder is not a folder', `move it away, then ${create}`);

  // An owner is held to the first three letters even where everyone else may do more. `s` and `t` stand in for an `x`.
  const ownerCan = /^d.w[xs]/.test(entry.mode);
  const othersCan = /w[xt]$/.test(entry.mode);
  if (ownerCan && othersCan) return writable;

  const owned = isAppUid(entry.owner, account.result);
  if (owned === undefined) {
    const reason = unanswered(account) ?? 'the account of that uid could not be read on the host';
    return gap(name, `whether the data folder belongs to uid ${APP_UID} could not be checked: ${reason}`, chown);
  }
  if (owned) {
    return ownerCan
      ? writable
      : gap(name, `the data folder belongs to uid ${APP_UID} but its mode keeps the owner from writing`, `run "sudo chmod u+rwx ${path}" on the host`);
  }
  return othersCan
    ? writable
    : gap(name, `the data folder does not belong to uid ${APP_UID}, which the app runs as`, chown);
}

function checkFolder(reply: Reply, account: Reply, input: RemoteInput, folder: string): readonly Finding[] {
  const name = 'app-folder';
  const reason = unanswered(reply);
  if (reason) return [unreachable(name, 'the app\'s folder and the files in it', reason, input)];

  const { exitCode, stdout, stderr } = reply.result;
  const missing = exitCode !== 0 && NO_SUCH_FOLDER.test(stderr);
  if (exitCode !== 0 && !missing) {
    return [gap(
      name,
      `the app's folder ${folder} could not be listed, so nothing in it was checked`,
      `let the login read ${folder} on the host`,
    )];
  }

  const listing = parseListing(stdout, folder);
  if (!missing && listing.size === 0) {
    return [gap(
      name,
      `${folder} on the host is not a folder, so nothing in it was checked`,
      'move it away and create the app\'s folder in its place, or correct DEPLOY_ROOT',
    )];
  }

  return [
    missing
      ? gap(
        name,
        `the app's folder ${folder} does not exist on the host, or the login cannot see it`,
        `create ${folder} on the host, or correct DEPLOY_ROOT`,
      )
      : ok(name, `the app's folder ${folder} exists`),
    checkFile('env-file', '.env', 'the app\'s settings', folder, listing),
    checkFile('compose-override', 'compose.override.yaml', 'what is particular to this host', folder, listing),
    checkUnfinished(folder, listing),
    checkData(folder, listing, account),
  ];
}

/** The field `key` of a parsed JSON value. Docker reads the names in any case, so this does too. */
function field(json: unknown, key: string): unknown {
  return typeof json === 'object' && json !== null
    ? Object.entries(json).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1]
    : undefined;
}

/** Whether one of `keys` holds a size, which is a text with a number other than 0. */
function hasSize(json: unknown, keys: readonly string[]): boolean {
  return keys.some((key) => {
    const size = field(json, key);
    return typeof size === 'string' && /[1-9]/.test(size);
  });
}

function checkBuildCache(reply: Reply, input: RemoteInput): Finding {
  const name = 'build-cache';
  const fix = 'set "builder": { "gc": { "enabled": true, "defaultKeepStorage": "20GB" } } in /etc/docker/daemon.json on the host, with a size that fits its disk, and restart Docker';
  const reason = unanswered(reply);
  if (reason) return unreachable(name, 'the build cache\'s size limit', reason, input);
  if (reply.result.exitCode !== 0) {
    return warning(name, 'the host\'s /etc/docker/daemon.json is missing or could not be read, so no build cache size is known', fix);
  }

  let settings: unknown;
  try {
    settings = JSON.parse(reply.result.stdout);
  } catch {
    // The error's message quotes the file, which can hold a proxy's password.
    return warning(name, 'the host\'s /etc/docker/daemon.json is not valid JSON, so no build cache size is known', `repair the file, then ${fix}`);
  }

  const gc = field(field(settings, 'builder'), 'gc');
  const policy = field(gc, 'policy');
  const sized = hasSize(gc, GC_SIZES) || (Array.isArray(policy) && policy.some((rule) => hasSize(rule, GC_RULE_SIZES)));
  return sized && field(gc, 'enabled') !== false
    ? ok(name, 'the host\'s build cache has a size limit')
    : warning(name, 'the host\'s Docker sets no build cache size, so the cache can fill the disk', fix);
}

/**
 * Checks the host a deploy goes to, over Docker, ssh and sftp. Writes nothing.
 *
 * @param run - Runs the commands, all at once.
 * @param input - The checked input. Its values reach no shell on the host.
 * @returns The findings, always in the same order. When the host cannot be
 * reached each check is a gap that says so; the app's folder is then one gap,
 * with none for the files in it.
 */
export async function checkRemote(run: Runner, input: RemoteInput): Promise<readonly Finding[]> {
  const { appId, sshHost, root, proxyNetwork } = input;
  const folder = `${root}/${appId}`;
  const onHost = { sshHost, timeoutMs: QUICK_TIMEOUT_MS };
  const ask = async (command: Command): Promise<Reply> => ({ command, result: await run(command) });

  const [docker, network, compose, account, daemon, listing] = await Promise.all([
    ask(dockerCommand(['version', '--format', '{{.Server.Version}}'], onHost)),
    ask(dockerCommand(['network', 'inspect', '--format', '{{.Name}}', proxyNetwork], onHost)),
    ask(sshCommand(sshHost, 'composeVersion')),
    ask(sshCommand(sshHost, 'appAccount')),
    ask(sshCommand(sshHost, 'daemonConfig')),
    ask(sftpListCommand(sshHost, folder)),
  ]);

  return [
    checkDocker(docker, input),
    checkCompose(compose, input),
    checkProxyNetwork(network, input),
    ...checkFolder(listing, account, input, folder),
    checkBuildCache(daemon, input),
  ];
}
