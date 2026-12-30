// Checks the core's error names in a minified bundle: a bundler renames or
// drops a class's own name, so a name read from the class is lost there.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const CORE_ENTRY = join(import.meta.dir, '..', 'packages', 'service', 'src', 'index.ts');

/** Options every exported error class can be made from; each reads the ones it takes. */
const OPTIONS = { message: 'stub-message', statusCode: 500, code: 'STUB', port: 3000, configKey: 'port' };

type ErrorClass = new (options: typeof OPTIONS) => Error;

function isErrorClass(value: unknown): value is ErrorClass {
  return typeof value === 'function' && value.prototype instanceof Error;
}

/** The error classes a module exports, each with the name it is exported under. */
function errorClasses(module: Readonly<Record<string, unknown>>): [string, ErrorClass][] {
  return Object.entries(module).filter((entry): entry is [string, ErrorClass] => isErrorClass(entry[1]));
}

describe('the core in a minified bundle', () => {
  let dir: string;
  let classes: [string, ErrorClass][];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'core-error-names-'));
    // An app's module that imports the core: bundling the core's own entry drops what it re-exports.
    const app = join(dir, 'app.ts');
    writeFileSync(app, `import * as core from ${JSON.stringify(CORE_ENTRY)};\nexport default { ...core };\n`);
    const built = await Bun.build({ entrypoints: [app], outdir: join(dir, 'dist'), minify: true, target: 'node' });
    const [bundle] = built.outputs;
    if (bundle === undefined) throw new Error('the core did not bundle');
    const { default: core } = await import(bundle.path) as { default: Record<string, unknown> };
    classes = errorClasses(core);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('GUARD: exports the error classes, AppError and its subclasses among them', () => {
    expect(classes.map(([name]) => name)).toEqual(expect.arrayContaining(['AppError', 'CircuitOpenError', 'NotFoundError', 'PortInUseError']));
  });

  test('names every error after the class it is exported as', () => {
    const names = classes.map(([exported, ErrorClass]) => [exported, new ErrorClass(OPTIONS).name]);

    expect(names).toEqual(classes.map(([exported]) => [exported, exported]));
  });

  test('names every class so too, which is what a log line\'s err.type reads', () => {
    const names = classes.map(([exported, ErrorClass]) => [exported, ErrorClass.name]);

    expect(names).toEqual(classes.map(([exported]) => [exported, exported]));
  });
});
