/**
 * Integration test of the health routes through `createMCP` over a real health
 * server: `/health/ready`, `/health/live` and the unchanged `/health` across a
 * required client whose check fails then passes.
 */
import type { MCPHandle } from '../src/types.js';

import process from 'node:process';

import { createHttpClient } from '@open-tomato/service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMCP } from '../src/create-mcp.js';

const SERVICE_ID = 'health-integration';

describe('createMCP — health routes integration', () => {
  let handle: MCPHandle | null = null;

  beforeEach(() => {
    process.env['MCP_TRANSPORT'] = 'http';
    // Port 0 lets the system choose, so no other test's port is ever taken.
    process.env['PORT'] = '0';
  });

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    process.removeAllListeners('SIGTERM');
    delete process.env['MCP_TRANSPORT'];
    delete process.env['PORT'];
  });

  it('holds ready, live and /health across a required client whose check fails then passes', async () => {
    let failing = true;
    const check = vi.fn(async () => {
      if (failing) throw new Error('ECONNREFUSED');
    });
    const auth = createHttpClient({}, { name: 'auth', required: true, check });
    handle = createMCP({
      serviceId: SERVICE_ID,
      clients: [auth],
      setup: async () => {},
      health: { port: 0, checkCacheMs: 0 },
    });
    const { healthUrl: url } = await handle.ready();
    if (url === undefined) throw new Error('the health server reported no URL');
    const healthUrl = url;
    const get = (suffix: string) => fetch(`${healthUrl}${suffix}`);

    const failed = await get('/ready');
    // GUARD: the check ran on the real server, so the answers below are not a default.
    expect(check).toHaveBeenCalledTimes(1);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(await failed.json()).toEqual({ status: 'error', ready: false, dependencies: { auth: 'error' } });

    const liveFailing = await get('/live');
    expect(liveFailing.status).toBe(200);
    expect(await liveFailing.json()).toEqual({ live: true });

    const healthFailing = await fetch(healthUrl);
    expect(healthFailing.status).toBe(200);
    expect(await healthFailing.json()).toMatchObject({ status: 'ok', serviceId: SERVICE_ID, clients: { auth: { status: 'running' } } });
    expect(check).toHaveBeenCalledTimes(1);

    failing = false;
    const passed = await get('/ready');
    expect(check).toHaveBeenCalledTimes(2);
    expect(passed.status).toBe(200);
    expect(await passed.json()).toEqual({ status: 'ok', ready: true, dependencies: { auth: 'running' } });
    expect((await get('/live')).status).toBe(200);
    expect((await fetch(healthUrl)).status).toBe(200);
  });
});
