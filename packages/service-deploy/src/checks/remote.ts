import type { DeployInput } from '../input.js';
import type { Finding } from '../records.js';
import type { CommandResult, Runner } from '../runner.js';
import type { Listing } from './app-folder.js';
import type { Reply } from './reply.js';

import { QUICK_TIMEOUT_MS } from '../commands.js';
import { hostCommand, hostDockerCommand, typedOnHost } from '../host-commands.js';
import { readFolder } from '../switch/folder.js';

import { isFolder } from './app-folder.js';
import { ask, gap, ok, unanswered, unreachable, warning } from './reply.js';

/** The part of the checked input the host is checked against. */
export type RemoteInput = Pick<DeployInput, 'appId' | 'sshHost' | 'root' | 'proxyNetwork'>;

/** The uid an app runs as in its container. */
const APP_UID = '1000';

const NO_SUCH_NETWORK = /No such network|network \S+ not found/;
/** `getent` ends with this when it ran and found no account. */
const NO_SUCH_ACCOUNT = 2;

const GC_SIZES = ['defaultKeepStorage', 'defaultReservedSpace', 'defaultMaxUsedSpace'] as const;
const GC_RULE_SIZES = ['keepStorage', 'reservedSpace', 'maxUsedSpace'] as const;

function checkDocker(reply: Reply, input: RemoteInput): Finding {
  const reason = unanswered(reply);
  if (reason) return unreachable('docker', 'Docker on the host', reason, input.sshHost, 'docker version');
  return reply.result.exitCode === 0
    ? ok('docker', 'Docker on the host answers')
    : gap(
      'docker',
      'Docker on the host did not answer',
      `install and start Docker on the host and let the login use it, until "${typedOnHost(input.sshHost, 'docker version')}" prints a server version`,
    );
}

function checkCompose(reply: Reply, input: RemoteInput): Finding {
  const reason = unanswered(reply);
  if (reason) return unreachable('compose', 'Docker Compose on the host', reason, input.sshHost, 'docker compose version');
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
  const { proxyNetwork, sshHost } = input;
  const reason = unanswered(reply);
  if (reason) return unreachable(name, 'the proxy network', reason, sshHost, `docker network inspect ${proxyNetwork}`);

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
    // There is no check to run on the host itself: a deploy opens with one.
    `close the docker gap first, then ${sshHost === undefined
      ? 'start the deploy again'
      : 'run the check again'}`,
  );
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

function checkData(folder: string, listing: Listing, account: Reply | undefined): Finding {
  const name = 'data-folder';
  const path = `${folder}/data`;
  const chown = `run "sudo chown -R ${APP_UID}:${APP_UID} ${path}" on the host`;
  const create = `create the folder ${path} on the host, then ${chown}`;
  const writable = ok(name, `uid ${APP_UID} can write the data folder`);

  const entry = listing.get('data');
  if (!entry || !account) return gap(name, 'the app\'s folder has no data', create);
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

/** Checks the app's folder with at most two commands at once, and with none after a listing that gave no answer. */
async function checkFolder(run: Runner, { appId, sshHost, root }: RemoteInput): Promise<readonly Finding[]> {
  const { findings, listing } = await readFolder(run, { appId, sshHost, root });
  if (!listing) return findings;

  const account = listing.has('data')
    ? await ask(run, hostCommand(sshHost, 'appAccount'))
    : undefined;
  return [...findings, checkData(`${root}/${appId}`, listing, account)];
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
  if (reason) return unreachable(name, 'the build cache\'s size limit', reason, input.sshHost, 'cat /etc/docker/daemon.json');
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
 * Checks the host a deploy goes to, over ssh or on the host itself. Writes nothing.
 *
 * @param run - Runs the commands, at most six at once.
 * @param input - The checked input. Over ssh, only the app's folder reaches a shell on the host.
 * @returns The findings, always in the same order. When the host cannot be
 * reached each check is a gap that says so; the app's folder is then one gap,
 * with none for the files in it.
 */
export async function checkRemote(run: Runner, input: RemoteInput): Promise<readonly Finding[]> {
  const { proxyNetwork, sshHost } = input;
  const quick = { timeoutMs: QUICK_TIMEOUT_MS };

  const [docker, network, compose, daemon, folder] = await Promise.all([
    ask(run, hostDockerCommand(sshHost, ['version', '--format', '{{.Server.Version}}'], quick)),
    ask(run, hostDockerCommand(sshHost, ['network', 'inspect', '--format', '{{.Name}}', proxyNetwork], quick)),
    ask(run, hostCommand(sshHost, 'composeVersion')),
    ask(run, hostCommand(sshHost, 'daemonConfig')),
    checkFolder(run, input),
  ]);

  return [
    checkDocker(docker, input),
    checkCompose(compose, input),
    checkProxyNetwork(network, input),
    ...folder,
    checkBuildCache(daemon, input),
  ];
}
