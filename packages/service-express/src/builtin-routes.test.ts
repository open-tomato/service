import type { ResolvedServiceConfig } from './schema.js';
import type { Dependency, DependencyStatus, Logger } from '@open-tomato/service';

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { mountBuiltinRoutes } from './builtin-routes.js';

/** A fake dependency whose status a test moves by hand. */
interface FakeDep extends Dependency {
  status: DependencyStatus
}

interface FakeDepOpts {
  readonly check?: (signal: AbortSignal) => Promise<void>
  readonly required?: boolean
  readonly start?: () => Promise<void>
}

function makeDep(status: DependencyStatus, name = 'dep', opts: FakeDepOpts = {}): FakeDep {
  return {
    name,
    status,
    start: opts.start ?? (async () => {}),
    stop: async () => {},
    ...(opts.check
      ? { check: opts.check }
      : {}),
    ...(opts.required === undefined
      ? {}
      : { required: opts.required }),
  };
}

function makeLogger(): Logger {
  const logger: Logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return logger;
}

interface MakeAppOpts {
  readonly logger?: Logger
  readonly checkTimeoutMs?: number
  readonly checkCacheMs?: number
}

function makeApp(deps: Dependency[], clients: Dependency[], opts: MakeAppOpts = {}) {
  const app = express();
  const config = {
    dependencies: deps,
    clients,
    serviceId: 'test-service',
    health: { checkTimeoutMs: opts.checkTimeoutMs ?? 2_000, checkCacheMs: opts.checkCacheMs ?? 0 },
  } as unknown as ResolvedServiceConfig;
  mountBuiltinRoutes(app, config, opts.logger ?? makeLogger(), {} as never);
  return app;
}

describe('GET /health', () => {
  it('returns 200 when all dependencies are running', async () => {
    const app = makeApp([makeDep('running')], [makeDep('running', 'client')]);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('returns 200 when a dependency is degraded', async () => {
    const app = makeApp([makeDep('degraded')], []);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('returns 503 when a dependency is in error state', async () => {
    const app = makeApp([makeDep('running'), makeDep('error', 'db2')], []);
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error' });
  });

  it('returns 200 when only a client is degraded', async () => {
    const app = makeApp([makeDep('running')], [makeDep('degraded', 'auth-client')]);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('returns 503 when a client is in error state', async () => {
    const app = makeApp([makeDep('running')], [makeDep('error', 'auth-client')]);
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error' });
  });

  it('returns 200 when there are no dependencies or clients', async () => {
    const app = makeApp([], []);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});

describe('GET /health/live', () => {
  it('answers 200 { live: true }', async () => {
    const app = makeApp([], []);
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ live: true });
  });

  it('answers 200 while a dependency check fails and the service is not ready', async () => {
    const check = async () => { throw new Error('ECONNREFUSED'); };
    const app = makeApp([makeDep('running', 'db', { check })], []);
    expect((await request(app).get('/health/ready')).status).toBe(503);
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ live: true });
  });
});

describe('GET /health/ready', () => {
  it('answers 200 with the report and Cache-Control: no-store when every entry is running', async () => {
    const app = makeApp([makeDep('running', 'db')], [makeDep('running', 'auth')]);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running', auth: 'running' } });
  });

  it('answers 200 ready with no dependencies or clients', async () => {
    const res = await request(makeApp([], [])).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', ready: true, dependencies: {} });
  });

  it('answers 503 with no-store when a running dependency check rejects, leaving its own status running', async () => {
    const db = makeDep('running', 'db', { check: async () => { throw new Error('ECONNREFUSED'); } });
    const app = makeApp([db], []);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(db.status).toBe('running');
  });

  it('logs the failure and the recovery through the logger it is given, once each', async () => {
    let failing = true;
    const logger = makeLogger();
    const check = async () => { if (failing) throw new Error('ECONNREFUSED'); };
    const app = makeApp([makeDep('running', 'db', { check })], [], { logger });

    expect((await request(app).get('/health/ready')).status).toBe(503);
    expect((await request(app).get('/health/ready')).status).toBe(503);
    failing = false;
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { dependency: 'db', err: expect.objectContaining({ message: 'ECONNREFUSED' }) },
      'dependency check failed',
    );
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith({ dependency: 'db' }, 'dependency check recovered');
  });

  it('leaves /health at its 2.x answer while a check fails', async () => {
    const check = async () => { throw new Error('ECONNREFUSED'); };
    const app = makeApp([makeDep('running', 'db', { check })], []);
    expect((await request(app).get('/health/ready')).status).toBe(503);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('reads the service as started: a dependency stopped after the start is not ready', async () => {
    const res = await request(makeApp([makeDep('stopped', 'db')], [])).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', ready: false, dependencies: { db: 'stopped' } });
  });

  it('keeps a dependency with required: false out of readiness', async () => {
    const check = async () => { throw new Error('ECONNREFUSED'); };
    const app = makeApp([makeDep('running', 'cache', { check, required: false })], []);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'error', ready: true, dependencies: { cache: 'error' } });
  });

  it('keeps a client in error with required unset out of readiness', async () => {
    const app = makeApp([makeDep('running', 'db')], [makeDep('error', 'peer')]);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'error', ready: true, dependencies: { db: 'running', peer: 'error' } });
  });

  it('counts a client in error with required: true', async () => {
    const app = makeApp([makeDep('running', 'db')], [makeDep('error', 'peer', { required: true })]);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', ready: false, dependencies: { db: 'running', peer: 'error' } });
  });

  it('retries the start of a dependency in error, and never the start of a client', async () => {
    const db: FakeDep = makeDep('error', 'db', { start: async () => { db.status = 'running'; } });
    const peerStart = vi.fn(async () => {});
    const app = makeApp([db], [makeDep('error', 'peer', { start: peerStart })]);
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'error', ready: true, dependencies: { db: 'running', peer: 'error' } });
    expect(peerStart).not.toHaveBeenCalled();
  });

  it('runs one runner across requests: polls within checkCacheMs share one check', async () => {
    const check = vi.fn(async () => {});
    const app = makeApp([makeDep('running', 'db', { check })], [], { checkCacheMs: 60_000 });
    await request(app).get('/health/ready');
    await request(app).get('/health/ready');
    await Promise.all([request(app).get('/health/ready'), request(app).get('/health/ready')]);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('runs the checks again on each poll when checkCacheMs is 0', async () => {
    const check = vi.fn(async () => {});
    const app = makeApp([makeDep('running', 'db', { check })], [], { checkCacheMs: 0 });
    await request(app).get('/health/ready');
    await request(app).get('/health/ready');
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('fails a hanging check after checkTimeoutMs and aborts its signal', async () => {
    const logger = makeLogger();
    let seen: AbortSignal | undefined;
    const check = (signal: AbortSignal) => {
      seen = signal;
      return new Promise<void>(() => {});
    };
    const app = makeApp([makeDep('running', 'db', { check })], [], { logger, checkTimeoutMs: 20 });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(seen?.aborted).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      { dependency: 'db', err: expect.objectContaining({ message: 'health check timed out after 20 ms' }) },
      'dependency check failed',
    );
  });
});
