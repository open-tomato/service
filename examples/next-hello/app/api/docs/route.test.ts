import { describe, expect, it, vi } from 'vitest';

import { swaggerUiPage } from '../../../src/api/swagger-ui.js';

import { dynamic, GET } from './route.js';

/** How many times a route asked the faked holder to start. */
const held = vi.hoisted(() => ({ starts: 0 }));

vi.mock('../../../src/service/runtime.js', () => ({
  getRuntime: () => {
    throw new Error('the docs page reads no runtime on success');
  },
  getIdentity: async () => ({ version: '1.2.3', instanceId: 'instance-a' }),
  ensureStarted: async () => {
    held.starts += 1;
  },
}));

describe('GET /api/docs', () => {
  it('answers the Swagger UI page as HTML, bare', async () => {
    const response = await GET(new Request('https://app.example.com/api/docs'));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe(swaggerUiPage('next-hello'));
  });

  it('points the page at the document and at the files the asset route serves', async () => {
    const page = await (await GET(new Request('https://app.example.com/api/docs'))).text();

    expect(page).toContain('/api/openapi.json');
    expect(page).toContain('"/api/docs/swagger-ui.css"');
    expect(page).toContain('"/api/docs/swagger-ui-bundle.js"');
  });

  it('starts no dependency', async () => {
    await GET(new Request('https://app.example.com/api/docs'));

    expect(held.starts).toBe(0);
  });

  it('opts out of static rendering', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
