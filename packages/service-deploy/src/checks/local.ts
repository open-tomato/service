import type { DeployInput, InputSource, TagClone } from '../input.js';
import type { Finding } from '../records.js';
import type { Runner } from '../runner.js';
import type { Reply } from './reply.js';

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { dockerCommand, gitCommand, QUICK_TIMEOUT_MS, sshCommand, sshConfigCommand } from '../commands.js';
import { aliasOf } from '../host-commands.js';
import { baseImage } from '../input.js';

import { askRegistry, readRegistry } from './registry.js';
import { ask, cutShort, gap, ok, unanswered, unreachable, warning } from './reply.js';
import { readTemplate } from './template.js';

/** The part of the checked input this machine and the remotes are checked against. */
export type LocalInput = Pick<DeployInput, 'appId' | 'tag' | 'repoUrl' | 'sshHost' | 'registry'>;

type Env = InputSource['env'];

/** `git ls-remote --exit-code` ends with this when the remote answered and holds no such ref. */
const NO_SUCH_REF = 2;

/** One line of what the host prints for `dockerConfigKeys`. */
const KEY_NAME = /^"(.*)"\s*:$/;

const OCTET = '[0-9]{1,3}';
const PRIVATE_NETWORK = `10\\.${OCTET}|172\\.(1[6-9]|2[0-9]|3[01])|192\\.168|100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])`;
/**
 * An IPv4 address of a private or a carrier's shared range, as an extended
 * regular expression. With a further digit or a fifth part it is no address.
 */
const PRIVATE_ADDRESS = `(^|[^0-9.])(${PRIVATE_NETWORK})(\\.${OCTET}){2}($|[^0-9.]|\\.($|[^0-9]))`;

function checkBuildx(reply: Reply): Finding {
  const name = 'buildx';
  if (reply.result.exitCode === 0) return ok(name, 'this machine has docker buildx');
  const reason = cutShort(reply, 'docker');
  return gap(
    name,
    reason
      ? `docker buildx could not be checked: ${reason}`
      : 'docker on this machine has no working buildx',
    'install Docker\'s client and its buildx plugin on this machine, until "docker buildx version" answers',
  );
}

function checkGit(reply: Reply): Finding {
  const name = 'git';
  return reply.result.exitCode === 0
    ? ok(name, 'this machine has git')
    : gap(
      name,
      cutShort(reply, 'git') ?? 'git on this machine does not work',
      'install git on this machine, until "git --version" answers',
    );
}

function checkTag(reply: Reply, { tag, repoUrl, sshHost }: LocalInput, env: Env): Finding {
  const name = 'tag-on-remote';
  const onHost = sshHost === undefined;
  const { exitCode, stdout } = reply.result;
  // The pattern matches the end of a ref, so a ref that only ends like the tag is listed too.
  if (exitCode === 0 && stdout.split('\n').some((line) => line.endsWith(`\trefs/tags/${tag}`))) {
    return ok(name, `the tag ${tag} is on the app's remote`);
  }
  if (exitCode === 0 || exitCode === NO_SUCH_REF) {
    const push = `run "git push origin ${tag}"`;
    return gap(name, `the tag ${tag} is not on the app's remote`, `${onHost
      ? `${push} from a clone of the app's repo`
      : push}, or deploy a tag that is there`);
  }
  const reason = cutShort(reply, 'the app\'s remote');
  if (env['GIT_AUTH_TOKEN']) {
    return gap(
      name,
      `the tag ${tag} could not be checked: ${reason ?? 'the app\'s remote gave no answer, or refused GIT_AUTH_TOKEN'}`,
      `set GIT_AUTH_TOKEN in the environment to a token that can read ${repoUrl}, or unset it for a public repo, and make sure this machine can reach the remote; if the repo moved or was renamed, set "repository" in ${onHost
        ? 'the apps file'
        : 'package.json'} to its new URL`,
    );
  }
  return gap(
    name,
    `the tag ${tag} could not be checked: ${reason ?? 'the app\'s remote gave no answer, or asks for a login git has not stored'}`,
    `run "git ls-remote ${repoUrl}" on this machine and repair what it reports: it has to answer without a prompt${onHost
      ? '; if the URL is not the app\'s, correct "repository" in the apps file'
      : ''}`,
  );
}

function checkRepoAccess(reply: Reply, env: Env): Finding {
  const name = 'repo-access';
  const { exitCode } = reply.result;
  if (exitCode === 0 || exitCode === NO_SUCH_REF) return ok(name, 'the app\'s repo answers without a login');
  if (env['GIT_AUTH_TOKEN']) {
    return ok(name, 'the app\'s repo gave no answer without a login, and GIT_AUTH_TOKEN is set for the build');
  }
  const reason = cutShort(reply, 'the app\'s remote');
  return gap(
    name,
    reason
      ? `whether the build can read the app's repo could not be checked: ${reason}`
      : 'the app\'s repo gave no answer without a login, and GIT_AUTH_TOKEN is not set for the build',
    'for a private repo, set GIT_AUTH_TOKEN in the environment to a token that can read it; for a public one, make sure this machine can reach it',
  );
}

function checkRegistryAccess(reply: Reply, input: LocalInput): Finding {
  const name = 'registry-access';
  const lookAgain = `run "docker manifest inspect ${baseImage(input)}" on this machine and repair what it reports, other than an unknown manifest`;
  const answer = readRegistry(reply);
  switch (answer.state) {
    case 'held': return ok(name, 'the registry answers this machine, and holds the base image');
    case 'unknown': return ok(name, 'the registry answers this machine, and does not hold the base image yet');
    case 'cut-short': return gap(name, `the registry could not be checked: ${answer.reason}`, lookAgain);
    case 'refused': return gap(
      name,
      'the registry refused this machine',
      `run "docker login ${input.registry}" on this machine, with an account that can read and push the open-tomato images`,
    );
    case 'not-https': return gap(
      name,
      'the registry does not speak https, so Docker did not ask it',
      'serve the registry over https, or correct the port in DEPLOY_REGISTRY',
    );
    case 'unusable': return gap(name, 'the registry gave no usable answer', lookAgain);
  }
}

/** The name Docker stores a registry's login under. */
function loginName(registry: string): string {
  return registry === 'docker.io'
    ? 'index.docker.io'
    : registry;
}

/** Whether `key` of a Docker config is `name`, also in the older form of a URL. */
function isLoginKey(key: string, name: string): boolean {
  return key.replace(/^https?:\/\//, '').replace(/\/.*$/, '') === name;
}

/** The fields of a parsed JSON value, none when it is not an object. */
function fields(json: unknown): Readonly<Record<string, unknown>> {
  return typeof json === 'object' && json !== null
    ? json as Record<string, unknown>
    : {};
}

/** Whether a parsed Docker config holds a login for a registry, itself or in a credential store. */
function holdsLogin(json: unknown, registry: string): boolean {
  const { auths, credHelpers, credsStore } = fields(json);
  const name = loginName(registry);
  const has = (entries: unknown, holds: (value: unknown) => boolean) => Object.entries(fields(entries))
    .some(([key, value]) => isLoginKey(key, name) && holds(value));

  return has(credHelpers, Boolean)
    || has(auths, (entry) => Boolean(credsStore || fields(entry)['auth'] || fields(entry)['identitytoken']));
}

async function checkLogin(registry: string, env: Env): Promise<Finding> {
  const name = 'registry-login';
  const login = `run "docker login ${registry}" on this machine`;
  const folder = env['DOCKER_CONFIG'] || join(env['HOME'] || homedir(), '.docker');
  let config: unknown;
  try {
    config = JSON.parse(await readFile(join(folder, 'config.json'), 'utf8'));
  } catch (error) {
    // Only the code is read: a JSON error's message quotes the file.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return gap(
        name,
        'Docker\'s config.json on this machine could not be read, or is not valid JSON',
        `repair the file, then ${login}`,
      );
    }
  }
  return holdsLogin(config, registry)
    ? ok(name, 'this machine holds a stored login for the registry')
    : gap(name, 'this machine holds no stored login for the registry', login);
}

function checkHostLogin(reply: Reply, registry: string, sshHost: string): Finding {
  const name = 'host-registry-login';
  const reason = unanswered(reply);
  if (reason) return unreachable(name, 'the host\'s stored login for the registry', reason, sshHost);

  const stored = reply.result.stdout.split('\n').some((line) => {
    const [, key] = KEY_NAME.exec(line) ?? [];
    return key !== undefined && isLoginKey(key, loginName(registry));
  });
  return stored
    ? ok(name, 'the host holds a stored login for the registry; whether the registry accepts it was not checked')
    : gap(name, 'the host holds no stored login for the registry', `run "docker login ${registry}" on the host, as the account "ssh ${sshHost}" logs in to`);
}

/** The registry as a text that names it, or `undefined` for `localhost`, which names no machine. */
function registryText(registry: string): string | undefined {
  const [host = ''] = registry.split(':');
  if (host.includes('.')) return host;
  return registry.includes(':')
    ? registry
    : undefined;
}

function literally(text: string): string {
  return text.replace(/[.[\]{}()*+?^$|\\]/g, '\\$&');
}

async function checkTrackedFiles(run: Runner, registry: string, sshHost: string): Promise<Finding> {
  const name = 'tracked-files';
  const { result: { exitCode, stdout } } = await ask(run, sshConfigCommand(sshHost));
  const hostName = exitCode === 0
    ? /^hostname (\S+)$/m.exec(stdout)?.[1]
    : undefined;
  const names = [registryText(registry), hostName?.includes('.')
    ? hostName
    : undefined]
    .flatMap((text) => text === undefined
      ? []
      : ['-e', literally(text)]);

  const reply = await ask(run, gitCommand([
    '-c',
    'core.quotePath=false',
    'grep',
    '--no-color',
    '--full-name',
    '--files-with-matches',
    '--ignore-case',
    '--extended-regexp',
    ...names,
    '-e',
    PRIVATE_ADDRESS,
    '--',
    ':/',
  ]));

  const lookUp = `run "ssh -G ${sshHost}" on this machine and repair what it reports`;
  const unknownHost = 'the host\'s own name was not searched for, since "ssh -G" did not give it';
  const cleanUp = 'move what names a host or an address out of the tracked files, into the environment or a file on the host';

  if (reply.result.exitCode === 0) {
    const files = reply.result.stdout.split('\n').filter(Boolean)
      .join(', ');
    const found = `tracked files name the registry, the host or a private address: ${files}`;
    return hostName === undefined
      ? warning(name, `${found}; ${unknownHost}`, `${cleanUp}, and ${lookUp}`)
      : warning(name, found, cleanUp);
  }
  // 1 is git's answer for no match.
  if (reply.result.exitCode !== 1) {
    const reason = cutShort(reply, 'git') ?? 'git grep failed';
    return warning(name, `the tracked files could not be searched for a host or an address: ${reason}`, 'run the check in the app\'s folder, inside its git repo');
  }
  return hostName === undefined
    ? warning(name, `no tracked file names the registry or a private address, but ${unknownHost}`, lookUp)
    : ok(name, 'no tracked file names the registry, the host or a private address');
}

/**
 * The checks of a deploy that reaches its host over ssh. On the host itself its
 * stored login is this machine's own, and no clone's tracked files are at hand.
 */
async function checkFromAfar(run: Runner, { registry }: LocalInput, sshHost: string): Promise<readonly Finding[]> {
  const [hostKeys, trackedFiles] = await Promise.all([
    ask(run, sshCommand(sshHost, 'dockerConfigKeys')),
    checkTrackedFiles(run, registry, sshHost),
  ]);
  return [checkHostLogin(hostKeys, registry, sshHost), trackedFiles];
}

/** What keeps git's own settings from logging in, or from sending the URL elsewhere. */
function withoutLogin(repoUrl: string): readonly string[] {
  return ['-c', 'credential.helper=', '-c', `http.${repoUrl}.extraHeader=`, '-c', `url.${repoUrl}.insteadOf=${repoUrl}`];
}

/**
 * Checks what a deploy needs from the machine that runs it, and what that machine
 * can ask the app's remote, the registry and the host. Writes nothing.
 *
 * @param run - Runs the commands, in the app's folder unless this machine is the
 * host. They run at once, but for the search of the tracked files, which waits for
 * the host's name.
 * @param input - The checked input. Its values reach no shell on the host.
 * @param env - The operator's environment. Read for `GIT_AUTH_TOKEN`, which
 * the tag's lookup logs in with, for `GIT_CONFIG_COUNT` and for where Docker's
 * config is.
 * @param clone - On the host, the clone of the tag, which the template is read
 * from.
 * @returns The findings, always in the same order: nine, or on the host the first
 * seven of them.
 * @throws {Error} If the input has no alias and there is no clone, before any
 * command.
 */
export async function checkLocal(run: Runner, input: LocalInput, env: Env, clone?: TagClone): Promise<readonly Finding[]> {
  const { tag, repoUrl, registry } = input;
  const sshHost = clone
    ? undefined
    : aliasOf(input.sshHost);
  const ref = `refs/tags/${tag}`;
  const lookup = ['ls-remote', '--exit-code', '--tags', '--', repoUrl, ref];
  const quick = { timeoutMs: QUICK_TIMEOUT_MS };

  const [buildx, git, onRemote, anonymous, template, manifest, login, fromAfar] = await Promise.all([
    ask(run, dockerCommand(['buildx', 'version'], quick)),
    ask(run, gitCommand(['--version'])),
    ask(run, gitCommand(lookup, { login: { repoUrl, env } })),
    ask(run, gitCommand([...withoutLogin(repoUrl), ...lookup])),
    readTemplate(run, input, clone),
    askRegistry(run, baseImage(input)),
    checkLogin(registry, env),
    sshHost === undefined
      ? []
      : checkFromAfar(run, input, sshHost),
  ]);

  return [
    checkBuildx(buildx),
    checkGit(git),
    checkTag(onRemote, input, env),
    template.finding,
    checkRepoAccess(anonymous, env),
    checkRegistryAccess(manifest, input),
    login,
    ...fromAfar,
  ];
}
