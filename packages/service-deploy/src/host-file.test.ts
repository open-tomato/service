import type { TemplateProblem, TemplateValues } from './host-file.js';

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { appRepo, fillTemplate, instanceSuffix, otherSlot, readHeader } from './host-file.js';
import { deployId } from './records.js';

const TEMPLATE = readFileSync(new URL('../tests/fixtures/compose.yaml', import.meta.url), 'utf8');

const VALUES: TemplateValues = {
  app: 'orders',
  tag: 'v1.4.0',
  slot: 'b',
  deploy: 'orders-20261116-143552',
  suffix: 'k3f9a2',
  repo: 'acme/orders-app',
};

const HEADER = '# service-deploy app=orders tag=v1.4.0 slot=b deploy=orders-20261116-143552';

const BLANKS = ['APP_TAG', 'APP_SLOT', 'INSTANCE_SUFFIX', 'DEPLOY_ID', 'APP_REPO'] as const;

/** The fixture with every `from` replaced, which has to be there. */
function changed(from: string, to: string): string {
  expect(TEMPLATE).toContain(from);
  return TEMPLATE.replaceAll(from, () => to);
}

function filled(template: string, values = VALUES): string {
  const result = fillTemplate(template, values);
  if (!result.ok) throw new Error(`expected a filled template, got: ${JSON.stringify(result.problem)}`);
  return result.text;
}

function refused(template: string): TemplateProblem {
  const result = fillTemplate(template, VALUES);
  if (result.ok) throw new Error('expected a problem, got a filled template');
  return result.problem;
}

describe('fillTemplate', () => {
  it('puts the header line first and the filled template after it', () => {
    const expected = TEMPLATE
      .replaceAll('${APP_TAG}', 'v1.4.0')
      .replaceAll('${APP_SLOT}', 'b')
      .replaceAll('${INSTANCE_SUFFIX}', 'k3f9a2')
      .replaceAll('${DEPLOY_ID}', 'orders-20261116-143552')
      .replaceAll('${APP_REPO}', 'acme/orders-app');

    expect(filled(TEMPLATE)).toBe(`${HEADER}\n${expected}`);
  });

  it('leaves the names of both services to be read from the text', () => {
    const lines = filled(TEMPLATE).split('\n')
      .map((line) => line.trim());

    expect(lines).toContain('name: ${APP_ID}-b');
    expect(lines).toContain('INSTANCE_ID: ${APP_ID}-serve-k3f9a2');
    expect(lines).toContain('INSTANCE_ID: ${APP_ID}-mcp-k3f9a2');
    expect(lines).toContain('open-tomato.repo: acme/orders-app');
  });

  it('leaves the blanks Compose reads from the host as they are', () => {
    const text = filled(TEMPLATE);

    for (const blank of ['${APP_ID}', '${REGISTRY}']) {
      expect(text.split(blank)).toHaveLength(TEMPLATE.split(blank).length);
    }
    expect(text.match(/\$\{\w+\}/g)?.filter((blank) => blank !== '${APP_ID}' && blank !== '${REGISTRY}')).toEqual([]);
  });

  it('writes a header that readHeader reads back', () => {
    const { app, tag, slot, deploy } = VALUES;

    expect(readHeader(filled(TEMPLATE))).toEqual({ app, tag, slot, deploy });
  });

  it.each([
    ['double quotes', '"${APP_ID}-${APP_SLOT}"'],
    ['single quotes', '\'${APP_ID}-${APP_SLOT}\''],
    ['a comment after it', '${APP_ID}-${APP_SLOT} # one project per slot'],
  ])('takes a name with %s', (_, name) => {
    expect(filled(changed('name: ${APP_ID}-${APP_SLOT}', `name: ${name}`))).toContain('${APP_ID}-b');
  });

  it('takes a template with Windows line ends', () => {
    expect(filled(changed('\n', '\r\n'))).toContain('name: ${APP_ID}-b\r\n');
  });

  it('takes labels written as a list', () => {
    const list = TEMPLATE.replace(/^( +)(open-tomato\.\w+): "?([^"\n]+)"?$/gm, '$1- "$2=$3"');
    expect(list).toContain('- "open-tomato.role=mcp"');

    expect(filled(list)).toContain('- "open-tomato.slot=b"');
  });

  it('leaves what Compose hands to the container with "$$"', () => {
    const command = 'command: ["sh", "-c", "echo $$DEPLOY_ID $${DEPLOY_ID} $$${DEPLOY_ID}"]';

    expect(filled(changed('command: ["mcp"]', command)))
      .toContain('echo $$DEPLOY_ID $${DEPLOY_ID} $$orders-20261116-143552');
  });

  it('leaves a variable whose name only opens like a blank', () => {
    const text = filled(changed('command: ["mcp"]', 'command: ["$APP_TAGS", "${APP_TAG_OLD:-x}"]'));

    expect(text).toContain('["$APP_TAGS", "${APP_TAG_OLD:-x}"]');
  });

  it('takes a comment line that shows another form', () => {
    expect(filled(`# not \${APP_TAG:-x}, and not $APP_SLOT\n${TEMPLATE}`)).toContain('# not ${APP_TAG:-x}');
  });

  it.each([
    ['another order', 'name: ${APP_SLOT}-${APP_ID}'],
    ['more after it', 'name: ${APP_ID}-${APP_SLOT}-x'],
    ['a default for the app', 'name: ${APP_ID:-orders}-${APP_SLOT}'],
    ['a fixed app', 'name: orders-${APP_SLOT}'],
    ['no slot', 'name: ${APP_ID}'],
    ['no value', 'name:'],
    ['quotes that do not match', 'name: "${APP_ID}-${APP_SLOT}\''],
    ['a comment in its place', '# name: ${APP_ID}-${APP_SLOT}'],
    ['a second name', 'name: ${APP_ID}-${APP_SLOT}\nname: orders'],
    ['a name that is not at the top level', 'x-slot:\n  name: ${APP_ID}-${APP_SLOT}'],
  ])('refuses a name with %s', (_, line) => {
    const { detail, fix } = refused(changed('name: ${APP_ID}-${APP_SLOT}', line));

    expect(detail).toContain('"name"');
    expect(fix).toContain('${APP_ID}-${APP_SLOT}');
  });

  // The name's own check speaks first for the slot, so its blank is never the missing one.
  it.each(BLANKS.filter((name) => name !== 'APP_SLOT'))('refuses a template without ${%s}', (name) => {
    const { detail, fix } = refused(changed(`\${${name}}`, 'fixed'));

    expect(detail).toContain(`\${${name}}`);
    for (const other of BLANKS.filter((blank) => blank !== name)) expect(detail).not.toContain(other);
    expect(fix).toContain('deploy/compose.yaml');
  });

  it('names every missing blank at once', () => {
    const { detail } = refused(changed('${APP_REPO}', 'acme/x').replaceAll('${INSTANCE_SUFFIX}', 'x'));

    expect(detail).toContain('${APP_REPO}');
    expect(detail).toContain('${INSTANCE_SUFFIX}');
  });

  it('counts no blank that stands in a comment line only', () => {
    expect(refused(`${changed('${APP_REPO}', 'acme/x')}  # \${APP_REPO}\n`).detail).toContain('${APP_REPO}');
  });

  it.each(BLANKS.flatMap((name) => [
    [`$${name}`, name],
    [`\${${name}:-x}`, name],
    [`\${${name}-x}`, name],
    [`\${${name}:?x}`, name],
    [`\${${name}:+x}`, name],
    [`\${ ${name} }`, name],
    [`\${OTHER:-$${name}}`, name],
  ]))('refuses %s beside the good blanks', (form, name) => {
    const { detail, fix } = refused(changed('command: ["mcp"]', `command: ["mcp", "${form}"]`));

    expect(detail).toContain(name);
    for (const other of BLANKS.filter((blank) => blank !== name)) expect(detail).not.toContain(other);
    expect(fix).toContain(`\${${name}}`);
  });

  it('names the form rather than a missing blank when a blank has only the other form', () => {
    const { detail } = refused(changed('${APP_REPO}', '${APP_REPO:-acme/x}'));

    expect(detail).toContain('another form');
    expect(detail).toContain('APP_REPO');
    expect(detail).not.toContain('acme/x');
  });

  it.each(['app', 'role', 'slot', 'deploy'])('refuses a template without the label %s', (label) => {
    const problem = refused(changed(`open-tomato.${label}:`, `example.${label}:`));

    expect(problem.detail).toContain(`open-tomato.${label}`);
    expect(problem.fix).toContain('deploy/compose.yaml');
  });

  it.each([
    ['a comment line', '# open-tomato.role:'],
    ['a longer name before it', 'x.open-tomato.role:'],
    ['a longer name after it', 'open-tomato.role.name:'],
  ])('takes %s for no label', (_, line) => {
    expect(refused(changed('open-tomato.role:', line)).detail).toContain('open-tomato.role');
  });

  it.each(['repo', 'instance', 'version'])('asks for no label %s', (label) => {
    expect(filled(changed(`open-tomato.${label}:`, `example.${label}:`))).toContain(`example.${label}:`);
  });

  it.each([
    ['an empty text', ''],
    ['a text that is no Compose file', '$'],
  ])('answers with a problem for %s', (_, template) => {
    expect(refused(template).detail).not.toBe('');
  });
});

describe('readHeader', () => {
  it('gives the four values of the first line', () => {
    expect(readHeader(`${HEADER}\nname: x\n`)).toEqual({
      app: 'orders',
      tag: 'v1.4.0',
      slot: 'b',
      deploy: 'orders-20261116-143552',
    });
  });

  it('reads the ID that deployId gives', () => {
    const deploy = deployId('orders', new Date('2026-11-16T14:35:52.000Z'));

    expect(readHeader(`# service-deploy app=orders tag=v1.4.0 slot=a deploy=${deploy}`)?.deploy).toBe(deploy);
  });

  it.each([
    ['an empty file', ''],
    ['a file without one', TEMPLATE],
    ['one on the second line', `\n${HEADER}\n`],
    ['one after a space', ` ${HEADER}`],
    ['more after it', `${HEADER} by=someone`],
    ['another order', '# service-deploy tag=v1.4.0 app=orders slot=b deploy=orders-20261116-143552'],
    ['no deploy ID', '# service-deploy app=orders tag=v1.4.0 slot=b'],
    ['a carriage return at its end', `${HEADER}\r\n`],
  ])('gives nothing for %s', (_, text) => {
    expect(readHeader(text)).toBeUndefined();
  });

  it.each([
    ['an app in capitals', 'orders', 'Orders'],
    ['an app that ends in a hyphen', 'orders', 'orders-'],
    ['an empty app', 'orders', ''],
    ['a tag that opens with a hyphen', 'tag=v1.4.0', 'tag=-v1.4.0'],
    ['a tag with a shell character', 'tag=v1.4.0', 'tag=v1;id'],
    ['a tag of 129 characters', 'tag=v1.4.0', `tag=${'v'.repeat(129)}`],
    ['the slot c', 'slot=b', 'slot=c'],
    ['the slot B', 'slot=b', 'slot=B'],
    ['the slot ab', 'slot=b', 'slot=ab'],
    ['a deploy ID of another app', 'deploy=orders-', 'deploy=titles-'],
    ['a deploy ID without its time', '-143552', ''],
    ['a deploy ID with more after it', '-143552', '-143552-x'],
    ['a deploy ID with a path in it', 'deploy=orders-', 'deploy=../orders-'],
  ])('gives nothing for %s', (_, from, to) => {
    expect(HEADER).toContain(from);

    expect(readHeader(HEADER.replaceAll(from, to))).toBeUndefined();
  });
});

describe('otherSlot', () => {
  it('swaps the two', () => {
    expect(otherSlot('a')).toBe('b');
    expect(otherSlot('b')).toBe('a');
  });
});

describe('instanceSuffix', () => {
  it('takes six characters from the random source, asked for one of 36 each time', () => {
    const picks = [0, 25, 26, 35, 10, 1];
    const limits: number[] = [];

    const suffix = instanceSuffix((limit) => {
      limits.push(limit);
      return picks[limits.length - 1]!;
    });

    expect(suffix).toBe('az09kb');
    expect(limits).toEqual([36, 36, 36, 36, 36, 36]);
  });

  it('has a random source of its own', () => {
    const suffixes = Array.from({ length: 50 }, () => instanceSuffix());

    for (const suffix of suffixes) expect(suffix).toMatch(/^[a-z0-9]{6}$/);
    expect(new Set(suffixes).size).toBeGreaterThan(1);
  });
});

describe('appRepo', () => {
  it.each([
    ['https://git.example.com/acme/orders-app.git', 'acme/orders-app'],
    ['https://git.example.com:8443/acme/orders-app.git', 'acme/orders-app'],
    ['https://git.example.com/acme/shop/orders.git', 'acme/shop/orders'],
    ['https://git.example.com/acme/orders.github.git', 'acme/orders.github'],
  ])('gives the path of %s', (repoUrl, expected) => {
    expect(appRepo({ repoUrl })).toBe(expected);
  });
});
