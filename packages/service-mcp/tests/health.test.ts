import type { HealthServerConfig, HealthServerHandle } from '../src/health.js';
import type { ServiceIdentity, TypedClient } from '@open-tomato/service';
import type { AddressInfo } from 'node:net';

import { EventEmitter } from 'node:events';
import { createServer as createNetServer, Server } from 'node:net';

import { createConsoleLogger, PortInUseError } from '@open-tomato/service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildHealthResponse, startHealthServer } from '../src/health.js';

function makeClient(name: string, status: string): TypedClient<unknown> {
  return { name, status } as unknown as TypedClient<unknown>;
}

describe('buildHealthResponse', () => {
  it('returns status "ok" when all clients are running', () => {
    const clients = [makeClient('a', 'running'), makeClient('b', 'running')];
    const result = buildHealthResponse('my-service', clients);
    expect(result.status).toBe('ok');
    expect(result.serviceId).toBe('my-service');
    expect(result.clients).toEqual({
      a: { status: 'running' },
      b: { status: 'running' },
    });
  });

  it('returns status "error" when any client has status "error"', () => {
    const clients = [makeClient('a', 'running'), makeClient('b', 'error')];
    const result = buildHealthResponse('my-service', clients);
    expect(result.status).toBe('error');
  });

  it('returns status "degraded" when a client has status "starting" and none have "error"', () => {
    const clients = [makeClient('a', 'running'), makeClient('b', 'starting')];
    const result = buildHealthResponse('my-service', clients);
    expect(result.status).toBe('degraded');
  });

  it('returns status "degraded" when a client has status "degraded" (circuit half-open)', () => {
    const clients = [makeClient('a', 'running'), makeClient('b', 'degraded')];
    const result = buildHealthResponse('my-service', clients);
    expect(result.status).toBe('degraded');
  });

  it('returns status "ok" and empty clients map for an empty array', () => {
    const result = buildHealthResponse('my-service', []);
    expect(result.status).toBe('ok');
    expect(result.clients).toEqual({});
  });

  it('carries no identity key when none is given', () => {
    const result = buildHealthResponse('my-service', []);
    expect('identity' in result).toBe(false);
  });

  it('carries the given identity and leaves the other fields unchanged', () => {
    const identity: ServiceIdentity = {
      version: '1.2.3',
      revision: 'abc1234',
      deployId: 'deploy-7',
      instanceId: 'orders-1',
      environment: 'test',
    };
    const clients = [makeClient('a', 'starting')];
    const withIdentity = buildHealthResponse('my-service', clients, identity);
    const without = buildHealthResponse('my-service', clients);
    expect(withIdentity.identity).toEqual(identity);
    expect({ ...withIdentity, identity: undefined }).toEqual(without);
  });
});

/** Calls of a spied logger method, read as plain arrays. */
function callsOf(spy: { mock: { calls: unknown } }): unknown[][] {
  return spy.mock.calls as unknown[][];
}

/** Holds a port the system chose with a real server, resolving with the server and its port. */
async function holdPort(): Promise<{ held: Server; port: number }> {
  const held = createNetServer();
  await new Promise<void>((resolve) => held.listen(0, resolve));
  const address = held.address() as AddressInfo;
  return { held, port: address.port };
}

/** Closes `server`, resolving once it has stopped listening. */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('startHealthServer', () => {
  let server: HealthServerHandle | null = null;
  let held: Server | null = null;
  const logger = createConsoleLogger('svc', { level: 'silent' });

  afterEach(async () => {
    server?.stop();
    server = null;
    if (held) await closeServer(held);
    held = null;
    vi.restoreAllMocks();
  });

  function start(overrides: Partial<HealthServerConfig> = {}): Promise<HealthServerHandle> {
    return startHealthServer({
      port: 0, strict: false, path: '/health', serviceId: 'svc', clients: [], logger, ...overrides,
    });
  }

  it('responds with 200 and ok payload at the configured path', async () => {
    server = await start();
    const res = await fetch(`http://localhost:${server.port}/health`);
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; serviceId: string };
    expect(body.status).toBe('ok');
    expect(body.serviceId).toBe('svc');
  });

  it('serves the identity it is given on the body, and no identity key without one', async () => {
    const identity = { version: '1.2.0', instanceId: 'orders-1', revision: 'abc1234' };
    server = await start({ identity });
    const withIdentity = await (await fetch(`http://localhost:${server.port}/health`)).json() as Record<string, unknown>;
    expect(withIdentity['identity']).toEqual(identity);
    server.stop();

    server = await start();
    const without = await (await fetch(`http://localhost:${server.port}/health`)).json() as Record<string, unknown>;
    expect(without).not.toHaveProperty('identity');
  });

  it('responds with 503 when any client is in error state', async () => {
    server = await start({ clients: [makeClient('http-client', 'error')] });
    const res = await fetch(`http://localhost:${server.port}/health`);
    expect(res.status).toBe(503);
    const body = await res.json() as { status: string };
    expect(body.status).toBe('error');
  });

  it('responds with 200 when a client is degraded (circuit half-open)', async () => {
    server = await start({ clients: [makeClient('http-client', 'degraded')] });
    const res = await fetch(`http://localhost:${server.port}/health`);
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string };
    expect(body.status).toBe('degraded');
  });

  it('responds with 404 for unrecognised paths', async () => {
    server = await start();
    const res = await fetch(`http://localhost:${server.port}/other`);
    expect(res.status).toBe(404);
  });

  it('uses the configured path', async () => {
    server = await start({ path: '/healthz' });
    expect((await fetch(`http://localhost:${server.port}/healthz`)).status).toBe(200);
    expect((await fetch(`http://localhost:${server.port}/health`)).status).toBe(404);
  });

  it('resolves with the port it is bound to, the system\'s choice for port 0', async () => {
    server = await start();
    expect(server.port).toBeGreaterThan(0);
    expect(server.requested).toBe(0);
    expect(server.fellBack).toBe(false);
  });

  it('listens on the asked port when it is free, and logs no warning', async () => {
    const probe = await holdPort();
    await closeServer(probe.held);
    const warn = vi.spyOn(logger, 'warn');
    server = await start({ port: probe.port });
    expect(server.port).toBe(probe.port);
    expect(server.fellBack).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back past a taken port, serves on the next one, and logs the fallback warning', async () => {
    const taken = await holdPort();
    held = taken.held;
    const warn = vi.spyOn(logger, 'warn');
    server = await start({ port: taken.port });

    expect(server.port).toBeGreaterThan(taken.port);
    expect(server.requested).toBe(taken.port);
    expect(server.fellBack).toBe(true);
    expect((await fetch(`http://localhost:${server.port}/health`)).status).toBe(200);

    const calls = callsOf(warn);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toEqual({
      takenPort: taken.port,
      port: server.port,
      strictKey: 'health.strictPort',
      strictEnv: 'HEALTH_PORT_STRICT',
    });
    expect(calls[0]?.[1]).toBe(
      `port ${taken.port} is taken, falling back to ${server.port}; set health.strictPort or HEALTH_PORT_STRICT=true to fail instead`,
    );
  });

  it('rejects with PortInUseError naming health.port when the port is taken under strict', async () => {
    const taken = await holdPort();
    held = taken.held;
    const warn = vi.spyOn(logger, 'warn');
    const started = start({ port: taken.port, strict: true });
    await expect(started).rejects.toBeInstanceOf(PortInUseError);
    await expect(started).rejects.toMatchObject({ port: taken.port, configKey: 'health.port' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('names the config key it is given in the PortInUseError', async () => {
    const taken = await holdPort();
    held = taken.held;
    await expect(start({ port: taken.port, strict: true, configKey: 'HEALTH_PORT' }))
      .rejects.toMatchObject({ configKey: 'HEALTH_PORT' });
  });

  it('logs an error the server raises once listening instead of leaving it unhandled', async () => {
    const error = vi.spyOn(logger, 'error');
    const on = vi.spyOn(EventEmitter.prototype, 'on');
    server = await start();
    const errorListeners = callsOf(on).filter(call => call[0] === 'error');
    on.mockRestore();
    const listener = errorListeners.at(-1)?.[1] as ((err: Error) => void) | undefined;
    expect(listener).toBeTypeOf('function');
    const boom = new Error('boom');
    listener?.(boom);
    expect(callsOf(error)).toEqual([[{ err: boom }, 'Health server error']]);
  });
});

/** What a fake client's check is handed and answers. */
type Check = (signal: AbortSignal) => Promise<void>;

/** A fake client carrying a `check` and, when given, a `required` flag. */
function makeCheckedClient(
  name: string,
  check: Check,
  options: { status?: string; required?: boolean } = {},
): TypedClient<unknown> {
  return {
    name,
    status: options.status ?? 'running',
    check,
    ...(options.required === undefined
      ? {}
      : { required: options.required }),
  } as unknown as TypedClient<unknown>;
}

/** A check whose verdict the test flips: it rejects with a fault code while `failing` holds. */
function flippableCheck(): { check: ReturnType<typeof vi.fn<Check>>; setFailing: (value: boolean) => void } {
  let failing = false;
  const check = vi.fn<Check>(async () => {
    if (failing) throw new Error('ECONNREFUSED');
  });
  return { check, setFailing: (value) => { failing = value; } };
}

describe('startHealthServer — ready and live routes', () => {
  let server: HealthServerHandle | null = null;
  const logger = createConsoleLogger('svc', { level: 'silent' });

  afterEach(() => {
    server?.stop();
    server = null;
    vi.restoreAllMocks();
  });

  function start(overrides: Partial<HealthServerConfig> = {}): Promise<HealthServerHandle> {
    return startHealthServer({
      port: 0, strict: false, path: '/health', serviceId: 'svc', clients: [], logger, checkCacheMs: 0, ...overrides,
    });
  }

  function get(path: string): Promise<Response> {
    if (server === null) throw new Error('no server started');
    return fetch(`http://localhost:${server.port}${path}`);
  }

  it('answers live with 200 { live: true } under the configured path', async () => {
    server = await start({ path: '/healthz' });
    const res = await get('/healthz/live');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ live: true });
    expect((await get('/health/live')).status).toBe(404);
  });

  it('answers live with 200 while a required client fails its check, and runs no check', async () => {
    const { check, setFailing } = flippableCheck();
    setFailing(true);
    server = await start({ clients: [makeCheckedClient('auth', check, { required: true })] });
    const res = await get('/health/live');
    expect(res.status).toBe(200);
    expect(check).not.toHaveBeenCalled();
  });

  it('answers ready with 200, the report and Cache-Control: no-store when every check passes', async () => {
    const { check } = flippableCheck();
    server = await start({ clients: [makeCheckedClient('auth', check, { required: true })] });
    const res = await get('/health/ready');
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'ok', ready: true, dependencies: { auth: 'running' } });
  });

  it('answers ready with 503 while a required client fails its check, then 200 once it passes', async () => {
    const { check, setFailing } = flippableCheck();
    setFailing(true);
    server = await start({ clients: [makeCheckedClient('auth', check, { required: true })] });

    const failing = await get('/health/ready');
    expect(check).toHaveBeenCalledTimes(1);
    expect(failing.status).toBe(503);
    expect(failing.headers.get('cache-control')).toBe('no-store');
    expect(await failing.json()).toEqual({ status: 'error', ready: false, dependencies: { auth: 'error' } });

    setFailing(false);
    const recovered = await get('/health/ready');
    expect(check).toHaveBeenCalledTimes(2);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ status: 'ok', ready: true, dependencies: { auth: 'running' } });
  });

  it('logs the failing mark and its recovery through the config logger', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');
    const { check, setFailing } = flippableCheck();
    setFailing(true);
    server = await start({ clients: [makeCheckedClient('auth', check, { required: true })] });

    await get('/health/ready');
    setFailing(false);
    await get('/health/ready');

    expect(callsOf(warn)).toEqual([[{ dependency: 'auth', err: expect.any(Error) }, 'dependency check failed']]);
    expect(callsOf(info)).toEqual([[{ dependency: 'auth' }, 'dependency check recovered']]);
  });

  it('answers ready with 200 while a client with required unset fails its check, reading status error', async () => {
    const { check, setFailing } = flippableCheck();
    setFailing(true);
    server = await start({ clients: [makeCheckedClient('search', check)] });
    const res = await get('/health/ready');
    expect(check).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'error', ready: true, dependencies: { search: 'error' } });
  });

  it('answers ready with 200 for an open breaker on a client with required unset, and 503 when it is required', async () => {
    const { check } = flippableCheck();
    server = await start({
      clients: [makeCheckedClient('search', check, { status: 'error' })],
    });
    expect((await get('/health/ready')).status).toBe(200);
    server.stop();

    server = await start({
      clients: [makeCheckedClient('auth', check, { status: 'error', required: true })],
    });
    const res = await get('/health/ready');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'error', ready: false, dependencies: { auth: 'error' } });
  });

  it('keeps the health route on its 2.x answer while ready reads a failing check', async () => {
    const { check, setFailing } = flippableCheck();
    setFailing(true);
    server = await start({ clients: [makeCheckedClient('auth', check, { required: true })] });

    const health = await get('/health');
    expect(check).not.toHaveBeenCalled();
    expect(health.status).toBe(200);
    expect(health.headers.get('cache-control')).toBeNull();
    expect(await health.json()).toEqual({ status: 'ok', serviceId: 'svc', clients: { auth: { status: 'running' } } });

    expect((await get('/health/ready')).status).toBe(503);
    const after = await get('/health');
    expect(after.status).toBe(200);
    expect(((await after.json()) as { status: string }).status).toBe('ok');
  });

  it('shares one run across polls within checkCacheMs', async () => {
    const { check, setFailing } = flippableCheck();
    server = await start({ clients: [makeCheckedClient('auth', check, { required: true })], checkCacheMs: 60_000 });
    expect((await get('/health/ready')).status).toBe(200);
    setFailing(true);
    expect((await get('/health/ready')).status).toBe(200);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('uses the core default cache window when checkCacheMs is absent', async () => {
    const { check } = flippableCheck();
    server = await start({ clients: [makeCheckedClient('auth', check)], checkCacheMs: undefined });
    await get('/health/ready');
    await get('/health/ready');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('aborts a hanging check after checkTimeoutMs and answers 503 within a small margin', async () => {
    const timeoutMs = 20;
    let received: AbortSignal | undefined;
    const hanging = vi.fn<Check>((signal) => {
      received = signal;
      return new Promise<void>(() => {});
    });
    server = await start({
      clients: [makeCheckedClient('auth', hanging, { required: true })],
      checkTimeoutMs: timeoutMs,
    });

    const startedAt = Date.now();
    const res = await get('/health/ready');
    const elapsed = Date.now() - startedAt;

    expect(hanging).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(503);
    expect(received?.aborted).toBe(true);
    expect(elapsed).toBeLessThan(timeoutMs + 250);
  });

  it('serves ready and live at /ready and /live when the path is /', async () => {
    server = await start({ path: '/' });
    expect((await get('/')).status).toBe(200);
    expect((await get('/ready')).status).toBe(200);
    expect(await (await get('/live')).json()).toEqual({ live: true });
  });

  it('drops a trailing slash of the path before appending ready and live', async () => {
    server = await start({ path: '/health/' });
    expect((await get('/health/ready')).status).toBe(200);
    expect((await get('/health/live')).status).toBe(200);
  });

  it('answers 404 under the path for anything but ready and live', async () => {
    server = await start();
    expect((await get('/health/other')).status).toBe(404);
    expect((await get('/ready')).status).toBe(404);
  });

  it('answers ready with 503 and logs at error when the report cannot be built', async () => {
    const error = vi.spyOn(logger, 'error');
    const broken = {
      name: 'broken',
      get status(): string { throw new Error('status unreadable'); },
    } as unknown as TypedClient<unknown>;
    server = await start({ clients: [broken] });

    const res = await get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ status: 'error', ready: false });
    expect(callsOf(error)).toEqual([[{ err: expect.any(Error) }, 'Health readiness check error']]);
  });

  it('rejects a checkTimeoutMs of 0 with a TypeError before it listens', async () => {
    await expect(start({ checkTimeoutMs: 0 })).rejects.toBeInstanceOf(TypeError);
  });
});
