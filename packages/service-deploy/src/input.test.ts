import type { DeployInput, InputProblem, InputSource, TagClone } from './input.js';

import { describe, expect, it } from 'vitest';

import { appImage, BASE_VERSION, baseImage, readNames, validateInput, validateInputWithoutTag } from './input.js';

/** The values a deploy reads, all valid and none of them an example a fix quotes. */
const VALID = {
  tag: 'v1.4.0',
  name: 'orders',
  repository: 'https://code.example.com/team/orders.git',
  sshHost: 'deploy-host',
  registry: 'images.example.com:5000',
  root: '/srv/stack',
  network: 'proxy_net',
};

type Values = typeof VALID;
type Field = keyof Values;

/** The problem each field reports under. */
const PROBLEM_NAMES: Readonly<Record<Field, InputProblem['name']>> = {
  tag: 'tag',
  name: 'app-id',
  repository: 'repo-url',
  sshHost: 'ssh-host',
  registry: 'registry',
  root: 'deploy-root',
  network: 'proxy-network',
};

const FIELDS = Object.keys(VALID) as Field[];

function source(changes: Partial<Record<Field, unknown>> = {}): InputSource {
  const values = { ...VALID, ...changes } as Values;
  return {
    tag: values.tag,
    manifest: { name: values.name, repository: values.repository },
    env: {
      DEPLOY_SSH_HOST: values.sshHost,
      DEPLOY_REGISTRY: values.registry,
      DEPLOY_ROOT: values.root,
      DEPLOY_PROXY_NETWORK: values.network,
    },
  };
}

function accepted(changes: Partial<Record<Field, unknown>> = {}): DeployInput {
  const result = validateInput(source(changes));
  if (!result.ok) throw new Error(`expected valid input, got: ${JSON.stringify(result.problems)}`);
  return result.input;
}

function refused(from: InputSource): readonly InputProblem[] {
  const result = validateInput(from);
  if (result.ok) throw new Error('expected problems, got valid input');
  return result.problems;
}

/** The one problem a source with a single bad field gives. */
function onlyProblem(changes: Partial<Record<Field, unknown>>): InputProblem {
  const problems = refused(source(changes));
  expect(problems).toHaveLength(1);
  return problems[0]!;
}

/** A host name of exactly `length` characters, in labels of at most 63. */
function hostOf(length: number): string {
  const label = `${'a'.repeat(62)}.`;
  const full = label.repeat(Math.floor(length / label.length));
  return full + 'b'.repeat(length - full.length);
}

describe('validateInput', () => {
  it('returns the seven values it checked', () => {
    expect(validateInput(source())).toEqual({
      ok: true,
      input: {
        tag: 'v1.4.0',
        appId: 'orders',
        repoUrl: 'https://code.example.com/team/orders.git',
        sshHost: 'deploy-host',
        registry: 'images.example.com:5000',
        root: '/srv/stack',
        proxyNetwork: 'proxy_net',
      },
    });
  });

  it('freezes the input, and the problems with each entry', () => {
    const good = validateInput(source());
    const bad = validateInput(source({ tag: '-v1' }));

    expect(Object.isFrozen(good)).toBe(true);
    expect(good.ok && Object.isFrozen(good.input)).toBe(true);
    expect(Object.isFrozen(bad)).toBe(true);
    expect(!bad.ok && Object.isFrozen(bad.problems) && bad.problems.every(Object.isFrozen)).toBe(true);
  });

  it('leaves the source it is given unchanged', () => {
    const given = source({ name: '@acme/orders', repository: 'git+https://git.example.com/acme/orders' });
    const before = structuredClone(given);
    validateInput(given);
    expect(given).toEqual(before);
  });

  it('names every problem in one go, in a fixed order', () => {
    const problems = refused({ tag: undefined, manifest: {}, env: {} });

    expect(problems.map(({ name }) => name)).toEqual(FIELDS.map((field) => PROBLEM_NAMES[field]));
  });

  it('gives each problem as a gap with a detail and a fix', () => {
    for (const problem of refused({ tag: ';', manifest: { name: ';', repository: ';' }, env: {} })) {
      expect(problem.status).toBe('gap');
      expect(problem.detail).not.toBe('');
      expect(problem.fix).not.toBe('');
    }
  });

  it('does not carry GIT_AUTH_TOKEN into the input', () => {
    const from = source();
    const result = validateInput({ ...from, env: { ...from.env, GIT_AUTH_TOKEN: 'fake-token-abcd' } });

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('fake-token-abcd');
  });
});

describe('validateInputWithoutTag', () => {
  it('returns the other six values, whatever the tag is', () => {
    const result = validateInputWithoutTag(source({ tag: ';' }));

    expect(result.ok && { tag: VALID.tag, ...result.input }).toEqual(accepted());
    expect(result.ok && result.input).not.toHaveProperty('tag');
  });

  it('gives the problems validateInput does, but for the tag', () => {
    const nothing = { manifest: {}, env: {} };
    const [tag, ...others] = refused({ tag: undefined, ...nothing });

    expect(tag?.name).toBe('tag');
    expect(validateInputWithoutTag(nothing)).toEqual({ ok: false, problems: others });
  });
});

describe('a shell character', () => {
  const characters = [
    ['a semicolon', ';'],
    ['a dollar sign', '$'],
    ['a space', ' '],
    ['a backtick', '`'],
    ['a newline', '\n'],
  ] as const;

  const cases = FIELDS.flatMap((field) => characters.flatMap(([label, character]) => {
    const value = VALID[field];
    const middle = value.length - 2;
    return [
      [field, `${label} at the start`, character + value],
      [field, `${label} inside`, value.slice(0, middle) + character + value.slice(middle)],
      [field, `${label} at the end`, value + character],
    ] as const;
  }));

  it.each(cases)('is refused in %s: %s', (field, _label, value) => {
    const problem = onlyProblem({ [field]: value });

    expect(problem.name).toBe(PROBLEM_NAMES[field]);
    expect(JSON.stringify(problem)).not.toContain(JSON.stringify(value).slice(1, -1));
  });
});

describe('a missing value', () => {
  it.each(FIELDS)('is named for %s, whether absent or empty', (field) => {
    const absent = onlyProblem({ [field]: undefined });

    expect(absent.name).toBe(PROBLEM_NAMES[field]);
    expect(onlyProblem({ [field]: '' })).toEqual(absent);
  });

  it.each([
    ['sshHost', 'DEPLOY_SSH_HOST'],
    ['registry', 'DEPLOY_REGISTRY'],
    ['root', 'DEPLOY_ROOT'],
    ['network', 'DEPLOY_PROXY_NETWORK'],
  ] as const)('names the variable to set for %s', (field, variable) => {
    const problem = onlyProblem({ [field]: undefined });

    expect(problem.detail).toBe(`${variable} is not set`);
    expect(problem.fix).toContain(variable);
  });

  it.each([[null], [undefined], ['orders'], [7], [[]]])('reads a package.json that is %j as one with no fields', (manifest) => {
    const names = refused({ ...source(), manifest }).map(({ name }) => name);

    expect(names).toEqual(['app-id', 'repo-url']);
  });

  it.each([[7], [null], [true], [['orders']], [{}]])('reads a field that is %j as absent', (value) => {
    expect(onlyProblem({ name: value })).toEqual(onlyProblem({ name: undefined }));
    expect(onlyProblem({ repository: value })).toEqual(onlyProblem({ repository: undefined }));
    expect(onlyProblem({ repository: { url: value } })).toEqual(onlyProblem({ repository: undefined }));
  });
});

describe('the tag', () => {
  it.each(['v1.4.0', '1', '_x', 'V1_4-rc.1', 'a'.repeat(128)])('may be %s', (tag) => {
    expect(accepted({ tag }).tag).toBe(tag);
  });

  it.each(['a'.repeat(129), '-v1', '.v1', 'v1/2', 'v1+build', '@open-tomato/service@2.1.0', 'v1.4.0; rm -rf /', 'vé'])('may not be %s', (tag) => {
    expect(onlyProblem({ tag }).name).toBe('tag');
  });
});

describe('the app ID', () => {
  it.each([
    ['orders', 'orders'],
    ['a', 'a'],
    ['2-orders-api', '2-orders-api'],
    ['orders--api', 'orders--api'],
    ['@acme/orders', 'orders'],
    ['@acme-2.x/orders', 'orders'],
    ['a'.repeat(63), 'a'.repeat(63)],
    [`@acme/${'a'.repeat(63)}`, 'a'.repeat(63)],
  ])('is read from the name %s', (name, appId) => {
    expect(accepted({ name }).appId).toBe(appId);
  });

  it.each([
    'a'.repeat(64), '-orders', 'Orders', 'orders_api', 'orders.api', 'acme/orders', '@acme/', '@acme',
    '@/orders', '@acme/orders/api', '@acme/../orders', '@acme;id/orders', '@acme\n/orders', '@$(id)/orders',
    'orders-', '@acme/orders-', '-', `${'a'.repeat(62)}-`,
  ])('is refused for the name %j', (name) => {
    expect(onlyProblem({ name }).name).toBe('app-id');
  });

  it('has a fix that says how it opens and closes', () => {
    expect(onlyProblem({ name: 'orders-' }).fix).toContain('opening and closing with a letter or a digit');
  });
});

describe('the repo URL', () => {
  it.each([
    'https://git.example.com/acme/orders',
    'https://git.example.com/acme/orders.git',
    'git+https://git.example.com/acme/orders',
    'git+https://git.example.com/acme/orders.git',
  ])('is brought to one form from %s', (repository) => {
    expect(accepted({ repository }).repoUrl).toBe('https://git.example.com/acme/orders.git');
    expect(accepted({ repository: { type: 'git', url: repository } }).repoUrl).toBe('https://git.example.com/acme/orders.git');
  });

  it.each([
    'https://git.example.com:8443/acme/orders.git',
    'https://git.example.com/~acme/group/sub_group/orders-2.x.git',
    'https://192.0.2.10/orders.git',
  ])('may be %s', (repository) => {
    expect(accepted({ repository }).repoUrl).toBe(repository);
  });

  it.each([
    'ext::sh -c id',
    'ext::https://git.example.com/acme/orders.git',
    'ssh://git.example.com/acme/orders.git',
    'ssh://git@example.com/acme/orders.git',
    'git+ssh://git@example.com/acme/orders.git',
    'git@example.com:acme/orders.git',
    'http://git.example.com/acme/orders.git',
    'git://git.example.com/acme/orders.git',
    'file:///srv/orders.git',
    'github:acme/orders',
    'acme/orders',
    '--upload-pack=id',
    'git+git+https://git.example.com/acme/orders.git',
  ])('is refused for %s, which is not https', (repository) => {
    expect(onlyProblem({ repository })).toMatchObject({
      name: 'repo-url',
      detail: expect.stringContaining('not an https URL'),
    });
  });

  it.each([
    'https://git.example.com',
    'https://git.example.com/',
    'https://git.example.com/acme/orders/',
    'https://git.example.com//orders',
    'https://git.example.com/acme/../orders',
    'https://git.example.com/acme/./orders',
    'https://git.example.com/-acme/orders',
    'https://git.example.com/acme/orders?ref=main',
    'https://git.example.com/acme/orders#main',
    'https://git.example.com/acme/orders%0a',
    'https://git.example.com/acme/orders\\x',
    'https://git.example.com:0/acme/orders',
    'https://git.example.com:65536/acme/orders',
    'https://-git.example.com/acme/orders',
    'https:///acme/orders',
    `https://${hostOf(254)}/orders`,
  ])('is refused for %s', (repository) => {
    expect(onlyProblem({ repository }).name).toBe('repo-url');
  });

  it.each([
    'https://deploy:fake-token-abcd@example.com/acme/orders.git',
    'https://fake-token-abcd@example.com/acme/orders.git',
    'git+https://deploy:fake-token-abcd@example.com/acme/orders.git',
    'https://deploy:fake-token-abcd/x@example.com/acme/orders.git',
    'https://deploy:fake-token-abcd@example.com/acme/orders.git\n',
    'http://deploy:fake-token-abcd@example.com/acme/orders.git',
    'ssh://deploy:fake-token-abcd@example.com/acme/orders.git',
    'https://git.example.com/acme/orders.git?token=fake-token-abcd',
  ])('never repeats the credential in %j', (repository) => {
    const problem = onlyProblem({ repository });

    expect(problem.name).toBe('repo-url');
    expect(JSON.stringify(problem)).not.toContain('fake-token-abcd');
  });

  it('says a URL holds credentials and where a token goes instead', () => {
    const problem = onlyProblem({ repository: 'https://deploy:fake-token-abcd@example.com/acme/orders.git' });

    expect(problem.detail).toContain('user name or a password');
    expect(problem.fix).toContain('GIT_AUTH_TOKEN');
  });
});

describe('DEPLOY_SSH_HOST', () => {
  it.each(['h', 'deploy-host', 'Deploy_Host.2', 'host.example.com', 'a'.repeat(253)])('may be %s', (sshHost) => {
    expect(accepted({ sshHost }).sshHost).toBe(sshHost);
  });

  it.each([
    '-oProxyCommand=id', '-', '.host', 'deploy@example.com', 'host:22', 'ssh://host', 'host/x', 'host%h', '*',
    'a'.repeat(254),
  ])('may not be %s', (sshHost) => {
    expect(onlyProblem({ sshHost }).name).toBe('ssh-host');
  });
});

describe('on the host', () => {
  const clones: ReadonlyArray<readonly [string, TagClone]> = [
    ['a clone', { folder: '/tmp/clone-of-the-tag' }],
    ['a reason in place of a clone', { reason: 'the tag could not be fetched' }],
  ];
  const [[, clone]] = clones as [readonly [string, TagClone]];

  /** What names the app or its repo, each in a form that cannot be used. */
  const unusable: ReadonlyArray<readonly [string, Partial<Record<Field, unknown>>]> = [
    ['no app ID', { name: undefined }],
    ['an app ID outside the pattern', { name: 'Orders_API' }],
    ['no repo URL', { repository: undefined }],
    ['a repo URL that is not https', { repository: 'ssh://git.example.com/acme/orders.git' }],
    ['a repo URL with a password', { repository: 'https://deploy:fake-token-abcd@example.com/acme/orders.git' }],
    ['a repo URL with a query', { repository: 'https://git.example.com/acme/orders?ref=main' }],
  ];

  describe.each(clones)('with %s', (_label, onHost) => {
    it.each([
      ['absent', undefined],
      ['empty', ''],
      ['usable', 'deploy-host'],
      ['unusable', '-oProxyCommand=id'],
    ])('does not read a DEPLOY_SSH_HOST that is %s', (_state, sshHost) => {
      const result = validateInput({ ...source({ sshHost }), onHost });

      expect(result).toStrictEqual({ ok: true, input: { ...accepted(), sshHost: undefined } });
      expect(Object.isFrozen(result.ok && result.input)).toBe(true);
    });

    it('checks the same without a tag', () => {
      const remote = validateInputWithoutTag(source());

      expect(validateInputWithoutTag({ ...source({ sshHost: ';' }), onHost }))
        .toStrictEqual({ ok: true, input: { ...(remote.ok && remote.input), sshHost: undefined } });
    });

    it('names every other problem, in the same order', () => {
      const problems = refused({ tag: undefined, manifest: {}, env: {}, onHost });

      expect(problems.map(({ name }) => name)).toEqual(FIELDS.filter((field) => field !== 'sshHost').map((field) => PROBLEM_NAMES[field]));
      expect(JSON.stringify(problems)).not.toMatch(/package\.json|ssh|sftp/i);
    });
  });

  it.each(unusable)('names the apps file for %s, and package.json in remote mode', (_label, changes) => {
    const [here, ...more] = refused({ ...source(changes), onHost: clone });
    const remote = onlyProblem(changes);

    expect(more).toEqual([]);
    expect(here?.name).toBe(remote.name);
    expect(here?.detail).toContain('the apps file');
    expect(JSON.stringify(here)).not.toContain('package.json');
    expect(remote.detail).toContain('package.json');
    expect(JSON.stringify(remote)).not.toContain('apps file');
    for (const value of Object.values(changes)) if (value) expect(JSON.stringify(here)).not.toContain(value);
    expect(JSON.stringify(here)).not.toContain('fake-token-abcd');
  });

  it.each(['name', 'repository'] as const)('says to repair %s in the apps file', (field) => {
    expect(refused({ ...source({ [field]: undefined }), onHost: clone })[0]?.fix).toContain('in the apps file');
  });

  it.each(['tag', 'registry', 'root', 'network'] as const)('has the problem of remote mode for %s', (field) => {
    expect(refused({ ...source({ [field]: ';' }), onHost: clone })).toEqual([onlyProblem({ [field]: ';' })]);
  });

  it.each([undefined, '', '-oProxyCommand=id'])('is not meant by an onHost that is undefined, so a DEPLOY_SSH_HOST of %j is refused', (sshHost) => {
    expect(refused({ ...source({ sshHost }), onHost: undefined })).toEqual([onlyProblem({ sshHost })]);
  });
});

describe('DEPLOY_REGISTRY', () => {
  it.each([
    'registry.example.com', 'registry.example.com:5000', 'registry:5000', 'localhost', 'localhost:5000',
    '192.0.2.10:5000', 'registry:1', 'registry:65535', `${'a'.repeat(63)}.example.com`, hostOf(253),
    `${hostOf(253)}:65535`,
  ])('may be %s', (registry) => {
    expect(accepted({ registry }).registry).toBe(registry);
  });

  it.each([
    'Registry.example.com', 'https://registry.example.com', 'registry.example.com/', 'registry.example.com/team',
    'registry.example.com:', 'registry:0', 'registry:0500', 'registry:65536', 'registry:100000', 'registry:5000:1',
    '-registry.example.com', 'registry-.example.com', '.example.com', 'registry..example.com', 'registry.example.com.',
    'reg_istry.example.com', 'deploy@example.com', '[2001:db8::1]:5000', `${'a'.repeat(64)}.example.com`, hostOf(254),
  ])('may not be %s', (registry) => {
    expect(onlyProblem({ registry }).name).toBe('registry');
  });

  it('may not be one bare name, which Docker reads as a Docker Hub owner', () => {
    expect(onlyProblem({ registry: 'registry' })).toMatchObject({
      name: 'registry',
      detail: expect.stringContaining('Docker Hub'),
      fix: expect.stringContaining('port'),
    });
  });
});

describe('DEPLOY_ROOT', () => {
  const longest = `/${'a'.repeat(255)}`.repeat(4);

  it.each(['/srv/apps', '/srv', 'apps', 'deploy/apps', '/srv/.apps/a_b-c.2', '/srv/..apps', `/${'a'.repeat(255)}`, longest])('may be %s', (root) => {
    expect(accepted({ root }).root).toBe(root);
  });

  it.each([
    '/', '..', '.', '/srv/../etc', '/srv/apps/..', '../apps', './apps', '/srv/./apps', '-apps', '/srv/-apps',
    '/srv/apps/', '/srv//apps', '~/apps', '/srv/*', '/srv/a?', '/srv/[ab]', '/srv/a"b', '/srv/a\\b', '/srv/a\tb',
    '/srv/a\u00a0b', '#apps', `/${'a'.repeat(256)}`, `${longest}/a`,
  ])('may not be %j', (root) => {
    expect(onlyProblem({ root }).name).toBe('deploy-root');
  });
});

describe('DEPLOY_PROXY_NETWORK', () => {
  it.each(['proxy', 'Proxy_net-1.x', '1a', 'ab'])('may be %s', (network) => {
    expect(accepted({ network }).proxyNetwork).toBe(network);
  });

  it.each(['a', '-proxy', '_proxy', '.proxy', '--help', 'proxy/net', 'proxy:net'])('may not be %s', (network) => {
    expect(onlyProblem({ network }).name).toBe('proxy-network');
  });
});

describe('the names alone', () => {
  it('are read without the environment', () => {
    const { tag, manifest } = source({ name: '@acme/orders' });
    expect(readNames({ tag, manifest })).toStrictEqual({ appId: 'orders', tag: 'v1.4.0' });
  });

  it('are undefined where they cannot be used, each on its own', () => {
    expect(readNames(source({ tag: 'v1;' }))).toStrictEqual({ appId: 'orders', tag: undefined });
    expect(readNames(source({ name: 'orders;' }))).toStrictEqual({ appId: undefined, tag: 'v1.4.0' });
  });
});

describe('the image names', () => {
  it('name the base by the version this package pins', () => {
    expect(BASE_VERSION).toBe('1.0.0');
    expect(baseImage(accepted())).toBe('images.example.com:5000/open-tomato/service-base:1.0.0');
  });

  it('name the app by its ID and the tag', () => {
    expect(appImage(accepted({ name: '@acme/orders' }))).toBe('images.example.com:5000/open-tomato/orders:v1.4.0');
  });
});

describe('the input types', () => {
  it('refuse a write, an alias taken for granted, an empty clone and a problem name outside the set', () => {
    const input = accepted();
    // @ts-expect-error -- the validated input is read-only
    expect(() => { input.tag = 'v2'; }).toThrow(TypeError);
    // @ts-expect-error -- there is no alias on the host
    const alias: string = input.sshHost;
    expect(alias).toBe('deploy-host');
    // @ts-expect-error -- a clone is a folder or a reason, and never neither
    const clone: TagClone = {};
    expect(clone).toEqual({});
    // @ts-expect-error -- not a field this module reads
    const name: InputProblem['name'] = 'unknown';
    expect(name).toBe('unknown');
  });
});
