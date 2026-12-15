import type { AssetRouteContext } from './route.js';

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createServiceLogger } from '../../../../src/service/logger.js';

import { CACHE_CONTROL, dynamic, GET } from './route.js';

/** Every log line the faked holder's logger wrote, parsed, and how many times a route asked it to start. */
const held = vi.hoisted(() => ({ lines: [] as Record<string, unknown>[], starts: 0 }));

vi.mock('../../../../src/service/runtime.js', () => ({
  getRuntime: () => ({ logger }),
  getIdentity: async () => ({ version: '1.2.3', instanceId: 'instance-a' }),
  ensureStarted: async () => {
    held.starts += 1;
  },
}));

/** The example's logger, capturing its lines into {@link held}. */
const logger = createServiceLogger({
  stream: { write: (line: string) => held.lines.push(JSON.parse(line) as Record<string, unknown>) },
});

/** The route's answer for the file named `asset`, as Next.js would call it. */
function get(asset: string): Promise<Response> {
  const context: AssetRouteContext = { params: Promise.resolve({ asset }) };
  return GET(new Request(`https://app.example.com/api/docs/${encodeURIComponent(asset)}`, {
    headers: { 'x-request-id': 'trace-abcd' },
  }), context);
}

/** The installed file's text, read straight from `node_modules`. */
function installed(name: string): Promise<string> {
  return readFile(join(process.cwd(), 'node_modules', 'swagger-ui-dist', name), 'utf8');
}

beforeEach(() => {
  held.lines.length = 0;
  held.starts = 0;
});

describe('GET /api/docs/{asset}', () => {
  it.each([
    ['swagger-ui.css', 'text/css; charset=utf-8'],
    ['swagger-ui-bundle.js', 'text/javascript; charset=utf-8'],
  ])('answers %s from swagger-ui-dist, as %s', async (name, contentType) => {
    const response = await get(name);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(contentType);
    expect(response.headers.get('cache-control')).toBe(CACHE_CONTROL);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe(await installed(name));
  });

  it('CONTROL: the package holds files the route refuses to serve', async () => {
    expect((await installed('package.json')).length).toBeGreaterThan(0);
  });

  it.each([
    ['a file of the package the page does not load', 'package.json'],
    ['a path out of the package', '../../package.json'],
    ['an empty name', ''],
  ])('answers %s as a 404 that does not echo the name', async (_label, name) => {
    const response = await get(name);
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body).toEqual({ success: false, error: { name: 'NotFoundError', message: 'No such Swagger UI file' } });
    expect(held.lines.filter((line) => line['traceId'] === 'trace-abcd')).toHaveLength(1);
  });

  it('starts no dependency', async () => {
    await get('swagger-ui.css');

    expect(held.starts).toBe(0);
  });

  it('opts out of static rendering', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
