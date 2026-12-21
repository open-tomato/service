/**
 * Integration tests of the health routes through `createService`: `/health/ready`,
 * `/health/live` and `/health` over a dependency check that fails then passes, clients
 * with an open breaker, and a service whose own routes sit behind user-auth middleware.
 */
import type { ServiceHandle } from './types.js';

import { createDependency, createHttpClient } from '@open-tomato/service';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { createService } from './create-service.js';

process.env.NODE_ENV = 'test';

const AUTH_SECRET = 'x'.repeat(32);

/** A peer SDK whose one method always fails, to open its client's breaker. */
function brokenSdk() {
  return {
    async call(): Promise<void> {
      throw new Error('peer down');
    },
  };
}

/** A client whose breaker opens on the first failed call. */
function createOpenable(name: string, required?: boolean) {
  return createHttpClient(brokenSdk(), {
    name,
    retry: { attempts: 1 },
    circuitBreaker: { threshold: 1, timeout: 60_000 },
    ...(required === undefined
      ? {}
      : { required }),
  });
}

describe('createService — health routes integration', () => {
  let handle: ServiceHandle | undefined;

  afterEach(async () => {
    await handle?.stop();
    handle = undefined;
  });

  it('holds ready, live and /health across a dependency check that fails then passes', async () => {
    let failing = true;
    const db = createDependency({
      name: 'db',
      check: async () => {
        if (failing) throw new Error('ECONNREFUSED');
      },
    });
    handle = await createService({
      serviceId: 'test-svc',
      dependencies: [db],
      health: { checkCacheMs: 0 },
      register() {},
    });

    const failed = await request(handle.app).get('/health/ready');
    expect(failed.status).toBe(503);
    expect(failed.headers['cache-control']).toBe('no-store');
    expect(failed.body.ready).toBe(false);
    expect(failed.body.dependencies).toEqual({ db: 'error' });
    expect((await request(handle.app).get('/health/live')).body).toEqual({ live: true });
    const health = await request(handle.app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });
    expect(db.status).toBe('running');

    failing = false;
    const passed = await request(handle.app).get('/health/ready');
    expect(passed.status).toBe(200);
    expect(passed.body.ready).toBe(true);
    expect(passed.body.dependencies).toEqual({ db: 'running' });
    expect((await request(handle.app).get('/health/live')).status).toBe(200);
    expect((await request(handle.app).get('/health')).body).toEqual({ status: 'ok' });
  });

  it('keeps an unrequired client with an open breaker out of readiness, yet /health reads it', async () => {
    const peer = createOpenable('peer');
    handle = await createService({
      serviceId: 'test-svc',
      clients: [peer],
      health: { checkCacheMs: 0 },
      register() {},
    });
    await peer.call().catch(() => undefined);
    expect(peer.status).toBe('error');

    const ready = await request(handle.app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.ready).toBe(true);
    expect(ready.body.dependencies).toEqual({ peer: 'error' });
    expect((await request(handle.app).get('/health/live')).status).toBe(200);
    const health = await request(handle.app).get('/health');
    expect(health.status).toBe(503);
    expect(health.body).toEqual({ status: 'error' });
  });

  it('takes a required client with an open breaker out of readiness, never out of liveness', async () => {
    const peer = createOpenable('peer', true);
    handle = await createService({
      serviceId: 'test-svc',
      clients: [peer],
      health: { checkCacheMs: 0 },
      register() {},
    });
    await peer.call().catch(() => undefined);

    const ready = await request(handle.app).get('/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.ready).toBe(false);
    expect(ready.body.dependencies).toEqual({ peer: 'error' });
    const live = await request(handle.app).get('/health/live');
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ live: true });
  });

  it('answers the health routes without a token while a route behind user-auth middleware refuses', async () => {
    const db = createDependency({ name: 'db', check: async () => {} });
    handle = await createService({
      serviceId: 'test-svc',
      dependencies: [db],
      auth: { introspectUrl: 'http://127.0.0.1:1/introspect', introspectSecret: AUTH_SECRET },
      health: { checkCacheMs: 0 },
      register(app, ctx) {
        app.use(ctx.requireAuth);
        app.get('/private', (_req, res) => res.json({ secret: true }));
      },
    });

    // GUARD: the auth middleware is live, so the health answers below are not a bypass of nothing.
    const refused = await request(handle.app).get('/private');
    expect(refused.status).toBe(401);
    expect(refused.body).not.toHaveProperty('secret');

    const ready = await request(handle.app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.dependencies).toEqual({ db: 'running' });
    expect((await request(handle.app).get('/health/live')).body).toEqual({ live: true });
    expect((await request(handle.app).get('/health')).body).toEqual({ status: 'ok' });
  });
});
