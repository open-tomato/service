// Drift check for the /next skill: every code fence under a
// `<!-- from: <path> -->` line must equal that file of examples/next-hello/.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

const EXAMPLE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'next-hello');
const SKILL_DIR = join(EXAMPLE_DIR, '.claude', 'skills', 'next');

const MARKER = /^<!-- from: (.+) -->$/;
const FENCE_OPEN = /^(`{3,})/;

interface MarkedBlock {
  readonly path: string;
  readonly body: string;
  readonly line: number;
}

function readMarkedBlocks(markdown: string): MarkedBlock[] {
  const lines = markdown.split('\n');
  const blocks: MarkedBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const marker = MARKER.exec(lines[i] ?? '');
    const fence = FENCE_OPEN.exec(lines[i + 1] ?? '');
    if (marker?.[1] === undefined || fence?.[1] === undefined) continue;
    const close = lines.findIndex((l, j) => j > i + 1 && l === fence[1]);
    if (close === -1) {
      blocks.push({ path: marker[1], body: lines.slice(i + 2).join('\n'), line: i + 1 });
      continue;
    }
    blocks.push({ path: marker[1], body: lines.slice(i + 2, close).join('\n'), line: i + 1 });
  }
  return blocks;
}

function findDrift(skillDir: string, exampleDir: string): string[] {
  const problems: string[] = [];
  for (const name of readdirSync(skillDir).filter((n) => n.endsWith('.md'))
    .sort()) {
    const markdown = readFileSync(join(skillDir, name), 'utf8');
    for (const block of readMarkedBlocks(markdown)) {
      const where = `${name}:${block.line} (${block.path})`;
      let file: string;
      try {
        file = readFileSync(join(exampleDir, block.path), 'utf8');
      } catch {
        problems.push(`${where}: names a missing file`);
        continue;
      }
      if (file.replace(/\n$/, '') !== block.body) problems.push(`${where}: differs from its file`);
    }
  }
  return problems;
}

describe('findDrift', () => {
  let root: string;
  let skill: string;
  let example: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'next-skill-drift-'));
    skill = join(root, 'skill');
    example = join(root, 'example');
    mkdirSync(skill);
    mkdirSync(join(example, 'src'), { recursive: true });
    writeFileSync(join(example, 'src', 'a.ts'), 'export const a = 1;\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function skillWith(markdown: string): void {
    writeFileSync(join(skill, 'x.md'), markdown);
  }

  test('passes a block equal to its file', () => {
    skillWith('<!-- from: src/a.ts -->\n```ts\nexport const a = 1;\n```\n');
    expect(findDrift(skill, example)).toEqual([]);
  });

  test('fails a block that differs from its file', () => {
    skillWith('<!-- from: src/a.ts -->\n```ts\nexport const a = 2;\n```\n');
    expect(findDrift(skill, example)).toEqual(['x.md:1 (src/a.ts): differs from its file']);
  });

  test('fails a block that names a missing file', () => {
    skillWith('<!-- from: src/gone.ts -->\n```ts\nx\n```\n');
    expect(findDrift(skill, example)).toEqual(['x.md:1 (src/gone.ts): names a missing file']);
  });

  test('skips a fence with no marker', () => {
    skillWith('```ts\nanything\n```\n');
    expect(findDrift(skill, example)).toEqual([]);
  });

  test('ignores a marker mentioned inside prose', () => {
    skillWith('Under a `<!-- from: <path> -->` line.\n```ts\nx\n```\n');
    expect(findDrift(skill, example)).toEqual([]);
  });
});

describe('the real /next skill', () => {
  test('holds marked blocks', () => {
    const count = readdirSync(SKILL_DIR)
      .filter((n) => n.endsWith('.md'))
      .flatMap((n) => readMarkedBlocks(readFileSync(join(SKILL_DIR, n), 'utf8'))).length;
    expect(count).toBeGreaterThan(0);
  });

  test('has no marked block that drifted from its file', () => {
    expect(findDrift(SKILL_DIR, EXAMPLE_DIR)).toEqual([]);
  });
});
