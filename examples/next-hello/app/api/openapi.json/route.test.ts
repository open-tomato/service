import type { ServiceIdentity } from '@open-tomato/service';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenApiDocumentResponseSchema } from '../../../src/api/contracts/docs.js';
import { API_VERSION, DEFAULT_TITLE, OPENAPI_VERSION } from '../../../src/api/openapi.js';
import { OPERATIONS } from '../../../src/api/operations.js';
import { createServiceLogger } from '../../../src/service/logger.js';

import { dynamic, GET } from './route.js';

/** The identity the faked holder answers. */
const IDENTITY: ServiceIdentity = { version: '1.2.3', instanceId: 'instance-a' };

/** The faked holder: whether a route asked it to start, and every log line its logger wrote, parsed. */
const held = vi.hoisted(() => ({
  starts: 0,
  lines: [] as Record<string, unknown>[],
  failBuild: false,
}));

vi.mock('../../../src/service/runtime.js', () => ({
  getRuntime: () => ({ logger }),
  getIdentity: async () => IDENTITY,
  ensureStarted: async () => {
    held.starts += 1;
  },
}));

vi.mock('../../../src/api/openapi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/api/openapi.js')>();
  return {
    ...actual,
    buildOpenApiDocument: (...args: Parameters<typeof actual.buildOpenApiDocument>) => {
      if (held.failBuild) {
        throw new Error('two operations share GET /api/stub');
      }
      return actual.buildOpenApiDocument(...args);
    },
  };
});

/** The example's logger, capturing its lines into {@link held}. */
const logger = createServiceLogger({
  stream: { write: (line: string) => held.lines.push(JSON.parse(line) as Record<string, unknown>) },
});

/** A request to `GET /api/openapi.json`, with the trace id `trace-abcd`. */
function request(): Request {
  return new Request('https://app.example.com/api/openapi.json', { headers: { 'x-request-id': 'trace-abcd' } });
}

beforeEach(() => {
  held.starts = 0;
  held.lines.length = 0;
  held.failBuild = false;
});

describe('GET /api/openapi.json', () => {
  it('answers the OpenAPI 3.1 document bare, as JSON, at the example\'s version', async () => {
    const response = await GET(request());
    const body = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(body).not.toHaveProperty('success');
    expect(OpenApiDocumentResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ openapi: OPENAPI_VERSION, info: { title: DEFAULT_TITLE, version: API_VERSION } });
  });

  it('lists every operation, itself and the docs routes included', async () => {
    const body = await (await GET(request())).json() as { paths: Record<string, Record<string, unknown>> };

    for (const operation of OPERATIONS) {
      expect(body.paths[operation.path]).toHaveProperty(operation.method.toLowerCase());
    }
    expect(Object.keys(body.paths)).toEqual(expect.arrayContaining(['/api/openapi.json', '/api/docs', '/api/docs/{asset}']));
  });

  it('starts no dependency', async () => {
    await GET(request());

    expect(held.starts).toBe(0);
  });

  it('answers a failed build in the failure envelope, reported once by trace id', async () => {
    held.failBuild = true;

    const response = await GET(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, error: { name: 'Error', message: 'An unexpected error occurred' } });
    expect(held.lines.filter((line) => line['traceId'] === 'trace-abcd')).toHaveLength(1);
  });

  it('opts out of static rendering', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
