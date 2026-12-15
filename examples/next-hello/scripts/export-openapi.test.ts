import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { OPENAPI_VERSION } from '../src/api/openapi.js';

import { exportOpenApi, OPENAPI_OUTPUT } from './export-openapi.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('exportOpenApi', () => {
  it('writes the document as JSON, creating the directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openapi-'));
    dirs.push(dir);
    const target = join(dir, 'nested', 'openapi.json');

    const written = await exportOpenApi(target, { version: '9.9.9' });

    const document = JSON.parse(await readFile(written, 'utf8')) as {
      openapi: string;
      info: { version: string };
      paths: Record<string, unknown>;
    };
    expect(written).toBe(target);
    expect(document.openapi).toBe(OPENAPI_VERSION);
    expect(document.info.version).toBe('9.9.9');
    expect(Object.keys(document.paths)).toContain('/api/greetings');
  });

  it('defaults to .docs/openapi.json in the example', () => {
    expect(OPENAPI_OUTPUT.endsWith(join('next-hello', '.docs', 'openapi.json'))).toBe(true);
  });
});
