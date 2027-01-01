import type { Finding } from './records.js';

/** The version of the base image this package builds and builds apps on. */
export const BASE_VERSION = '1.0.0';

/** The clone of the tag that a deploy on the host reads: its folder, or why there is none. */
export type TagClone = { readonly folder: string } | { readonly reason: string };

/** What a deploy is asked with, before any of it is checked. */
export interface InputSource {
  /** The tag from the command line. */
  readonly tag: string | undefined;
  /** The app's parsed `package.json`, or its `name` and `repository` from elsewhere; anything that is not an object holds no field. */
  readonly manifest: unknown;
  /** The operator's environment, such as `process.env`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * Says that this machine is the deploy host, and holds the clone of the tag.
   * `DEPLOY_SSH_HOST` is then not read, and the manifest is what the host's apps
   * file says of the app. Without it the host is reached over ssh.
   */
  readonly onHost?: TagClone | undefined;
}

/** The values a deploy runs on, each one checked. */
export interface DeployInput {
  readonly tag: string;
  /** The unscoped `name` of the manifest. */
  readonly appId: string;
  /** The manifest's `repository`, as an `https:` URL that ends in `.git`. */
  readonly repoUrl: string;
  /** The ssh alias of the host, from `DEPLOY_SSH_HOST`, or `undefined` when this machine is the host. */
  readonly sshHost: string | undefined;
  /** The registry's `host[:port]`, from `DEPLOY_REGISTRY`. */
  readonly registry: string;
  /** The host directory that holds one folder per app, from `DEPLOY_ROOT`. */
  readonly root: string;
  /** The proxy's Docker network, from `DEPLOY_PROXY_NETWORK`. */
  readonly proxyNetwork: string;
}

/** One value a deploy cannot run on. Never repeats the value. */
export interface InputProblem extends Finding {
  readonly name: 'tag' | 'app-id' | 'repo-url' | 'ssh-host' | 'registry' | 'deploy-root' | 'proxy-network';
  readonly status: 'gap';
  readonly fix: string;
}

/** What {@link validateInputWithoutTag} gives: a {@link DeployInput} with no tag. */
export type TaglessInput = Omit<DeployInput, 'tag'>;

/** The checked input, or every problem found in it. */
export type InputResult<Input = DeployInput> =
  | { readonly ok: true; readonly input: Input }
  | { readonly ok: false; readonly problems: readonly InputProblem[] };

/** One field's checked value, or its problem. */
export type Reading<Value = string> = { readonly value: Value } | { readonly problem: InputProblem };

/** The file that the operator repairs when the app's ID or its repo URL cannot be used. */
export type ManifestFile = 'package.json' | 'the apps file';

/** What a tag has to match as a whole: Docker's tag grammar. */
export const TAG_PATTERN: RegExp = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** What an app ID has to match as a whole. */
export const APP_ID_PATTERN: RegExp = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** What {@link readAppId} says of each file. The apps file holds an app under its ID, and has no `name`. */
const APP_ID_TEXTS = {
  'package.json': {
    missing: 'package.json has no "name"',
    unusable: 'the "name" in package.json cannot be used as an app ID',
    fix: 'set "name" in package.json to at most 63 lowercase letters, digits and "-", opening and closing with a letter or a digit; a scope before it is dropped',
  },
  'the apps file': {
    missing: 'no app ID from the apps file was given',
    unusable: 'the name of the app in the apps file cannot be used as an app ID',
    fix: 'name the app in the apps file with at most 63 lowercase letters, digits and "-", opening and closing with a letter or a digit, and deploy it by that name',
  },
} as const satisfies Record<ManifestFile, Record<'missing' | 'unusable' | 'fix', string>>;
const NPM_SCOPE = /^@[a-z0-9~-][a-z0-9._~-]*\//;
const SSH_ALIAS = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/;
const NETWORK = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

const HOST_AND_PORT = /^([^:]+)(?::([1-9][0-9]{0,4}))?$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HOST_LENGTH = 253;
const MAX_PORT = 65_535;

const HTTPS_URL = /^https:\/\/([^/]+)\/(.+)$/;
const URL_USER_INFO = /^https:\/\/[^/]*@/;
const URL_SEGMENT = /^[A-Za-z0-9_.~][A-Za-z0-9_.~-]*$/;

const PATH_SEGMENT = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,254}$/;
const MAX_ROOT_LENGTH = 1024;

function refuse(name: InputProblem['name'], detail: string, fix: string): { readonly problem: InputProblem } {
  return { problem: Object.freeze({ name, status: 'gap', detail, fix }) };
}

/** Whether `text` is a lowercase `host` or `host:port`, with a port from 1 to 65535. */
function isHostAndPort(text: string): boolean {
  const [, host, port] = HOST_AND_PORT.exec(text) ?? [];
  return host !== undefined
    && host.length <= MAX_HOST_LENGTH
    && host.split('.').every((label) => HOST_LABEL.test(label))
    && Number(port ?? 1) <= MAX_PORT;
}

/** Whether every part between slashes matches `segment` and none is `.` or `..`. */
function hasPlainSegments(path: string, segment: RegExp): boolean {
  return path.split('/').every((part) => segment.test(part) && part !== '.' && part !== '..');
}

/** The own field `key` of a parsed JSON value, or `undefined` when it has none. */
function field(json: unknown, key: string): unknown {
  return typeof json === 'object' && json !== null && Object.hasOwn(json, key)
    ? (json as Record<string, unknown>)[key]
    : undefined;
}

function readTag(tag: string | undefined): Reading {
  const fix = 'pass the git tag to deploy, such as v1.4.0';
  if (!tag) return refuse('tag', 'no tag was given', fix);
  if (TAG_PATTERN.test(tag)) return { value: tag };
  return refuse(
    'tag',
    'the tag does not fit Docker\'s tag grammar',
    'use a tag of at most 128 letters, digits, "_", "." and "-" that does not open with "." or "-"',
  );
}

function readAppId(name: unknown, file: ManifestFile): Reading {
  const { missing, unusable, fix } = APP_ID_TEXTS[file];
  if (typeof name !== 'string' || name === '') return refuse('app-id', missing, fix);
  const appId = name.replace(NPM_SCOPE, '');
  return APP_ID_PATTERN.test(appId)
    ? { value: appId }
    : refuse('app-id', unusable, fix);
}

/**
 * Checks the `repository` of a manifest, by the one set of rules for it.
 *
 * @param repository - The field as it was parsed: a URL, or an object with a `url`.
 * @param file - The file it stands in, which a problem names.
 * @returns The `https:` URL that ends in `.git`, or the problem, which never
 * repeats the value.
 */
export function readRepoUrl(repository: unknown, file: ManifestFile): Reading {
  const fix = `set "repository" in ${file} to the repo's plain https URL, such as https://git.example.com/acme/orders.git`;
  const given = typeof repository === 'string'
    ? repository
    : field(repository, 'url');
  if (typeof given !== 'string' || given === '') return refuse('repo-url', `${file} has no "repository" URL`, fix);

  const url = given.replace(/^git\+/, '');
  if (!url.startsWith('https://')) return refuse('repo-url', `the "repository" in ${file} is not an https URL`, fix);
  if (URL_USER_INFO.test(url)) {
    return refuse(
      'repo-url',
      `the "repository" URL in ${file} holds a user name or a password`,
      'take it out of the URL, revoke it if it was a real credential, and set GIT_AUTH_TOKEN in the environment for a private repo',
    );
  }

  const [, host = '', path = ''] = HTTPS_URL.exec(url) ?? [];
  if (!isHostAndPort(host.toLowerCase()) || !hasPlainSegments(path, URL_SEGMENT)) {
    return refuse('repo-url', `the "repository" URL in ${file} holds more than a host and a plain path`, fix);
  }
  return {
    value: url.endsWith('.git')
      ? url
      : `${url}.git`,
  };
}

function readSshHost(alias: string | undefined): Reading {
  const fix = 'set DEPLOY_SSH_HOST to the Host alias of the deploy host in your ssh config, with its user and port set there';
  if (!alias) return refuse('ssh-host', 'DEPLOY_SSH_HOST is not set', fix);
  return SSH_ALIAS.test(alias)
    ? { value: alias }
    : refuse('ssh-host', 'DEPLOY_SSH_HOST is not a plain ssh alias', fix);
}

function readRegistry(registry: string | undefined): Reading {
  const fix = 'set DEPLOY_REGISTRY to the registry\'s lowercase host[:port], with no scheme and no path, such as registry.example.com:5000';
  if (!registry) return refuse('registry', 'DEPLOY_REGISTRY is not set', fix);
  if (!isHostAndPort(registry)) return refuse('registry', 'DEPLOY_REGISTRY is not a lowercase host[:port]', fix);
  if (registry !== 'localhost' && !/[.:]/.test(registry)) {
    return refuse(
      'registry',
      'DEPLOY_REGISTRY is one bare name, which Docker reads as an owner on Docker Hub',
      'add the registry\'s port or use its full host name, such as registry.example.com',
    );
  }
  return { value: registry };
}

function readRoot(root: string | undefined): Reading {
  const fix = 'set DEPLOY_ROOT to the host directory that holds the app folders, such as /srv/apps: letters, digits, "_", "." and "-" between single slashes, no "..", no part that opens with "-", no slash at the end';
  if (!root) return refuse('deploy-root', 'DEPLOY_ROOT is not set', fix);
  return root.length <= MAX_ROOT_LENGTH && hasPlainSegments(root.replace(/^\//, ''), PATH_SEGMENT)
    ? { value: root }
    : refuse('deploy-root', 'DEPLOY_ROOT is not a plain path', fix);
}

function readProxyNetwork(network: string | undefined): Reading {
  const fix = 'set DEPLOY_PROXY_NETWORK to the name of the proxy\'s Docker network, as docker network ls prints it';
  if (!network) return refuse('proxy-network', 'DEPLOY_PROXY_NETWORK is not set', fix);
  return NETWORK.test(network)
    ? { value: network }
    : refuse('proxy-network', 'DEPLOY_PROXY_NETWORK is not a Docker network name', fix);
}

/** The reading of each field of `Input`. */
type Readings<Input> = { readonly [Key in keyof Input]: Reading<Input[Key]> };

function readTagless({ manifest, env, onHost }: Omit<InputSource, 'tag'>): Readings<TaglessInput> {
  const file: ManifestFile = onHost
    ? 'the apps file'
    : 'package.json';
  return {
    appId: readAppId(field(manifest, 'name'), file),
    repoUrl: readRepoUrl(field(manifest, 'repository'), file),
    sshHost: onHost
      ? { value: undefined }
      : readSshHost(env['DEPLOY_SSH_HOST']),
    registry: readRegistry(env['DEPLOY_REGISTRY']),
    root: readRoot(env['DEPLOY_ROOT']),
    proxyNetwork: readProxyNetwork(env['DEPLOY_PROXY_NETWORK']),
  };
}

/** The frozen values of `readings`, or every problem in them. */
function collect<Input extends object>(readings: Readings<Input>): InputResult<Readonly<Input>> {
  const entries = Object.entries<Reading<unknown>>(readings);
  const problems = entries.flatMap(([, reading]) => 'problem' in reading
    ? [reading.problem]
    : []);
  if (problems.length > 0) return Object.freeze({ ok: false, problems: Object.freeze(problems) });

  const values = entries.flatMap(([key, reading]) => 'value' in reading
    ? [[key, reading.value]]
    : []);
  const input = Object.freeze(Object.fromEntries(values) as Input);
  return Object.freeze({ ok: true, input });
}

/**
 * Checks everything a deploy is asked with, before any command runs.
 *
 * @param source - The tag, the app's parsed `package.json` and the environment,
 * and on the host the clone of the tag, which is not looked at.
 * @returns The frozen input, or every problem in it, each with its fix. A
 * problem names the field and never repeats its value.
 */
export function validateInput(source: InputSource): InputResult {
  return collect<DeployInput>({ tag: readTag(source.tag), ...readTagless(source) });
}

/**
 * Checks the same as {@link validateInput} but for the tag, for a step that
 * needs none.
 *
 * @param source - The app's parsed `package.json` and the environment. A tag in
 * it is not read.
 * @returns The frozen input without a tag, or every problem in the rest.
 */
export function validateInputWithoutTag(source: Omit<InputSource, 'tag'>): InputResult<TaglessInput> {
  return collect<TaglessInput>(readTagless(source));
}

/**
 * Reads what a deploy is known by, whatever else is wrong with its input.
 *
 * @param source - The tag and the app's parsed `package.json`.
 * @returns The app's ID and the tag, each `undefined` when it cannot be used.
 */
export function readNames(source: Pick<InputSource, 'tag' | 'manifest'>): { readonly appId: string | undefined; readonly tag: string | undefined } {
  const [appId, tag] = [readAppId(field(source.manifest, 'name'), 'package.json'), readTag(source.tag)].map((reading) => 'value' in reading
    ? reading.value
    : undefined);
  return { appId, tag };
}

/**
 * Names the base image in the registry.
 *
 * @param input - The checked input, read for its registry.
 * @returns `<registry>/open-tomato/service-base:<version>`, at {@link BASE_VERSION}.
 */
export function baseImage(input: Pick<DeployInput, 'registry'>): string {
  return `${input.registry}/open-tomato/service-base:${BASE_VERSION}`;
}

/**
 * Names the app's image in the registry.
 *
 * @param input - The checked input, read for its registry, app ID and tag.
 * @returns `<registry>/open-tomato/<APP_ID>:<tag>`.
 */
export function appImage(input: Pick<DeployInput, 'registry' | 'appId' | 'tag'>): string {
  return `${input.registry}/open-tomato/${input.appId}:${input.tag}`;
}
