import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { OPERATIONS, type Operation } from './operations.js';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const EXAMPLE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const METHOD_PATTERN = HTTP_METHODS.join('|');
const DECLARED = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let)\\s+(${METHOD_PATTERN})\\b`, 'g');
const LISTED = /export\s*\{([^}]*)\}/g;

/** Every `route.ts` under `dir`, as paths relative to `root`. */
function findRouteFiles(root: string, dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return findRouteFiles(root, full);
    return entry.name === 'route.ts'
      ? [relative(root, full)]
      : [];
  });
}

/** The HTTP methods a route file exports, by declaration or by an export list. */
function exportedMethods(source: string): string[] {
  const declared = [...source.matchAll(DECLARED)].map((match) => match[1] as string);
  const listed = [...source.matchAll(LISTED)]
    .flatMap((match) => (match[1] as string).split(','))
    .map((name) => (name.split(/\s+as\s+/).pop() ?? '').trim())
    .filter((name) => HTTP_METHODS.includes(name));
  return [...new Set([...declared, ...listed])];
}

/** The API path a route file answers: `app/api/docs/[asset]/route.ts` is `/api/docs/{asset}`. */
function routePath(file: string): string {
  const directory = file.split(sep).slice(1, -1)
    .join('/');
  return `/${directory}`.replace(/\[(\w+)\]/g, '{$1}');
}

/** One `METHOD path` line for each exported method of `files` that `operations` does not list. */
function missingOperations(root: string, files: readonly string[], operations: readonly Operation[]): string[] {
  const listed = new Set(operations.map((operation) => `${operation.method} ${operation.path}`));
  return files.flatMap((file) => exportedMethods(readFileSync(join(root, file), 'utf8'))
    .map((method) => `${method} ${routePath(file)}`)
    .filter((key) => !listed.has(key)));
}

describe('route coverage', () => {
  const scratch: string[] = [];

  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('fails for a fixture route file whose exported method has no operation', () => {
    const root = mkdtempSync(join(tmpdir(), 'route-coverage-'));
    scratch.push(root);
    mkdirSync(join(root, 'app/api/ghosts/[id]'), { recursive: true });
    writeFileSync(
      join(root, 'app/api/ghosts/[id]/route.ts'),
      'export async function GET() { return new Response(); }\nexport const POST = async () => new Response();\n',
    );

    const files = findRouteFiles(root, join(root, 'app/api'));

    expect(files).toHaveLength(1);
    expect(missingOperations(root, files, OPERATIONS))
      .toEqual(['GET /api/ghosts/{id}', 'POST /api/ghosts/{id}']);
  });

  it('reads a method exported through an export list', () => {
    expect(exportedMethods('const handler = () => 1;\nexport { handler as DELETE, other };'))
      .toEqual(['DELETE']);
  });

  it('passes for a fixture whose methods all have operations', () => {
    const root = mkdtempSync(join(tmpdir(), 'route-coverage-'));
    scratch.push(root);
    mkdirSync(join(root, 'app/api/quotes'), { recursive: true });
    writeFileSync(join(root, 'app/api/quotes/route.ts'), 'export async function GET() { return new Response(); }\n');

    expect(missingOperations(root, findRouteFiles(root, join(root, 'app/api')), OPERATIONS)).toEqual([]);
  });

  it('finds an operation for every method the real routes export', () => {
    const files = findRouteFiles(EXAMPLE_ROOT, join(EXAMPLE_ROOT, 'app/api'));

    expect(files.length).toBeGreaterThan(0);
    expect(missingOperations(EXAMPLE_ROOT, files, OPERATIONS)).toEqual([]);
  });

  it('has a route file for every operation', () => {
    const files = findRouteFiles(EXAMPLE_ROOT, join(EXAMPLE_ROOT, 'app/api'));
    const served = new Set(files.flatMap((file) => exportedMethods(readFileSync(join(EXAMPLE_ROOT, file), 'utf8'))
      .map((method) => `${method} ${routePath(file)}`)));

    expect(OPERATIONS.map((operation) => `${operation.method} ${operation.path}`).filter((key) => !served.has(key)))
      .toEqual([]);
  });
});
