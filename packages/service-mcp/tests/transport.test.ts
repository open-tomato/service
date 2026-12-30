/**
 * Unit tests for resolveTransport and wireHttpTransport.
 *
 * Covers:
 * - Returns 'stdio' when MCP_TRANSPORT=stdio
 * - Returns 'http' when MCP_TRANSPORT is absent or any other value
 * - wireHttpTransport picks its port through listenOnPickedPort, falls back
 *   past a taken port with a warning, and rejects under strict
 * - wireHttpTransport asks `authorize` about every request before the session
 *   table sees it, and answers a refusal and a failed check itself
 */
import type { HttpTransportConfig, HttpTransportHandle } from '../src/transport.js';
import type { AddressInfo, Server } from 'node:net';

import { EventEmitter, once } from 'node:events';
import { createServer as createNetServer } from 'node:net';
import process from 'node:process';
import { inspect } from 'node:util';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createConsoleLogger, PortInUseError } from '@open-tomato/service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveTransport, wireHttpTransport } from '../src/transport.js';

describe('resolveTransport', () => {
  const original = process.env['MCP_TRANSPORT'];

  beforeEach(() => {
    delete process.env['MCP_TRANSPORT'];
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env['MCP_TRANSPORT'];
    } else {
      process.env['MCP_TRANSPORT'] = original;
    }
  });

  it('returns "stdio" when MCP_TRANSPORT is "stdio"', async () => {
    process.env['MCP_TRANSPORT'] = 'stdio';
    vi.resetModules();
    const { resolveTransport: resolve } = await import('../src/transport.js');
    expect(resolve()).toBe('stdio');
  });

  it('returns "http" when MCP_TRANSPORT is absent', () => {
    expect(resolveTransport()).toBe('http');
  });

  it('returns "http" when MCP_TRANSPORT is an unrecognised value', () => {
    process.env['MCP_TRANSPORT'] = 'websocket';
    expect(resolveTransport()).toBe('http');
  });
});

/** Calls of a spied method, read as plain arrays. */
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

describe('wireHttpTransport', () => {
  let handle: HttpTransportHandle | null = null;
  let held: Server | null = null;
  const logger = createConsoleLogger('svc', { level: 'silent' });

  afterEach(async () => {
    await handle?.close();
    handle = null;
    if (held) await closeServer(held);
    held = null;
    vi.restoreAllMocks();
  });

  function wire(overrides: Partial<HttpTransportConfig> = {}): Promise<HttpTransportHandle> {
    const createSessionServer = (): McpServer => new McpServer({ name: 'svc', version: '1.0.0' });
    return wireHttpTransport({ createSessionServer, port: 0, strict: false, logger, ...overrides });
  }

  it('resolves with the port it is bound to, the system\'s choice for port 0', async () => {
    handle = await wire();
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.requested).toBe(0);
    expect(handle.fellBack).toBe(false);
  });

  it('listens on the asked port when it is free, and logs no warning', async () => {
    const probe = await holdPort();
    await closeServer(probe.held);
    const warn = vi.spyOn(logger, 'warn');
    handle = await wire({ port: probe.port });
    expect(handle.port).toBe(probe.port);
    expect(handle.fellBack).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back past a taken port, serves on the next one, and logs the fallback warning', async () => {
    const taken = await holdPort();
    held = taken.held;
    const warn = vi.spyOn(logger, 'warn');
    handle = await wire({ port: taken.port });

    expect(handle.port).toBeGreaterThan(taken.port);
    expect(handle.requested).toBe(taken.port);
    expect(handle.fellBack).toBe(true);
    // An MCP request without the initialize handshake still reaches the transport, which answers it.
    const res = await fetch(`http://localhost:${handle.port}/mcp`, { method: 'GET' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);

    const calls = callsOf(warn);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toEqual({
      takenPort: taken.port,
      port: handle.port,
      strictKey: 'strictPort',
      strictEnv: 'PORT_STRICT',
    });
    expect(calls[0]?.[1]).toBe(
      `port ${taken.port} is taken, falling back to ${handle.port}; set strictPort or PORT_STRICT=true to fail instead`,
    );
  });

  it('rejects with PortInUseError naming port when the port is taken under strict', async () => {
    const taken = await holdPort();
    held = taken.held;
    const warn = vi.spyOn(logger, 'warn');
    const wired = wire({ port: taken.port, strict: true });
    await expect(wired).rejects.toBeInstanceOf(PortInUseError);
    await expect(wired).rejects.toMatchObject({ port: taken.port, configKey: 'port' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('names the config key it is given in the PortInUseError', async () => {
    const taken = await holdPort();
    held = taken.held;
    await expect(wire({ port: taken.port, strict: true, configKey: 'PORT' }))
      .rejects.toMatchObject({ configKey: 'PORT' });
  });

  it('logs an error the server raises once listening instead of leaving it unhandled', async () => {
    const error = vi.spyOn(logger, 'error');
    const on = vi.spyOn(EventEmitter.prototype, 'on');
    handle = await wire();
    const errorListeners = callsOf(on).filter(call => call[0] === 'error');
    on.mockRestore();
    const listener = errorListeners.at(-1)?.[1] as ((err: Error) => void) | undefined;
    expect(listener).toBeTypeOf('function');
    const boom = new Error('boom');
    listener?.(boom);
    expect(callsOf(error)).toEqual([[{ err: boom }, 'MCP HTTP server error']]);
  });
});

describe('wireHttpTransport with authorize', () => {
  type Authorize = NonNullable<HttpTransportConfig['authorize']>;

  const CREDENTIAL = 'Bearer fake-token-abcd';
  const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
  const logger = createConsoleLogger('svc', { level: 'silent' });
  let handle: HttpTransportHandle | null = null;
  let sessionServers: McpServer[] = [];

  afterEach(async () => {
    await handle?.close();
    handle = null;
    sessionServers = [];
    vi.restoreAllMocks();
  });

  /** Starts a transport on port 0 that asks `authorize`, keeping each server it builds. */
  async function wire(authorize: Authorize): Promise<HttpTransportHandle> {
    handle = await wireHttpTransport({
      createSessionServer: () => {
        const server = new McpServer({ name: 'svc', version: '1.0.0' });
        sessionServers.push(server);
        return server;
      },
      port: 0,
      strict: false,
      logger,
      authorize,
    });
    return handle;
  }

  /** Sends one request to the transport under test. */
  function send(init: RequestInit = {}, path = '/mcp'): Promise<Response> {
    return fetch(`http://localhost:${handle?.port}${path}`, init);
  }

  /** An `initialize` request, its client named `clientName`. */
  function initialize(headers: Record<string, string> = {}, clientName = 'authorize-test'): RequestInit {
    return {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: clientName, version: '1.0.0' },
        },
      }),
    };
  }

  /** Opens a session and returns its id. */
  async function openSession(): Promise<string> {
    const res = await send(initialize());
    await res.text();
    expect(res.status).toBe(200);
    const id = res.headers.get('mcp-session-id');
    if (id === null) throw new Error('initialize returned no session id');
    return id;
  }

  /** Asserts that `res` is the one refusal every refused caller gets. */
  async function expectRefused(res: Response): Promise<void> {
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.text()).toBe('{"error":"unauthorized"}');
  }

  it('refuses an initialize on false with 401 and the fixed body, and builds no session server', async () => {
    const wired = await wire(() => false);
    await expectRefused(await send(initialize()));
    expect(sessionServers).toHaveLength(0);
    expect(wired.sessionCount()).toBe(0);
  });

  it.each([
    ['undefined', () => undefined],
    ['1', () => 1],
    ['the string true', () => 'true'],
    ['a promise of a string', () => Promise.resolve('yes')],
  ])('refuses an answer of %s, which is not exactly true', async (_label, check) => {
    const wired = await wire(check as unknown as Authorize);
    await expectRefused(await send(initialize()));
    expect(sessionServers).toHaveLength(0);
    expect(wired.sessionCount()).toBe(0);
  });

  it.each(['POST', 'GET', 'DELETE'])('refuses a %s that carries the id of an open session, and keeps the session', async (method) => {
    let allowed = true;
    const wired = await wire(() => allowed);
    const id = await openSession();
    allowed = false;

    const listTools = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await expectRefused(await send({
      method,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': id,
      },
      ...(method === 'POST' && { body: listTools }),
    }));
    expect(wired.sessionCount()).toBe(1);
  });

  it('refuses an OPTIONS request and a path other than /mcp', async () => {
    await wire(() => false);
    await expectRefused(await send({ method: 'OPTIONS' }));
    await expectRefused(await send({}, '/elsewhere'));
  });

  it('answers a missing and a malformed Authorization header alike', async () => {
    await wire(req => req.headers.authorization === CREDENTIAL);
    await expectRefused(await send(initialize()));
    await expectRefused(await send(initialize({ authorization: 'fake-token-abcd;;Bearer' })));
    // The control: the same check lets the right header through.
    const served = await send(initialize({ authorization: CREDENTIAL }));
    await served.text();
    expect(served.status).toBe(200);
  });

  it.each([
    ['true', () => true],
    ['a promise of true', () => Promise.resolve(true)],
  ])('hands the request to the session table on %s', async (_label, check) => {
    const authorize = vi.fn<Authorize>(check);
    const wired = await wire(authorize);
    await openSession();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(sessionServers).toHaveLength(1);
    expect(wired.sessionCount()).toBe(1);
  });

  it('delivers an initialize body whole after a check that waits', async () => {
    const authorize = vi.fn<Authorize>(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return true;
    });
    await wire(authorize);
    const clientName = 'n'.repeat(256 * 1024);
    const res = await send(initialize({}, clientName));
    await res.text();
    expect(res.status).toBe(200);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(sessionServers[0]?.server.getClientVersion()?.name === clientName).toBe(true);
  });

  it('opens no event stream for a client that left while the check waited', async () => {
    const leaving = new AbortController();
    let leaves = false;
    const wired = await wire(async (req) => {
      if (leaves) {
        const gone = once(req.socket, 'close');
        leaving.abort();
        await gone;
      }
      return true;
    });
    const headers = { accept: 'text/event-stream', 'mcp-session-id': await openSession() };
    leaves = true;
    await expect(send({ headers, signal: leaving.signal })).rejects.toThrow();
    leaves = false;

    // A stream opened for the client that left would answer this one with 409.
    const res = await send({ headers });
    expect(res.status).toBe(200);
    await res.body?.cancel();
    expect(wired.sessionCount()).toBe(1);
  });

  it.each<[string, (error: unknown) => Promise<boolean> | boolean]>([
    ['throws', (error) => {
      throw error;
    }],
    ['rejects', error => Promise.reject(error)],
  ])('answers 500 when the check %s, logs the error by name only, and serves the next request', async (_label, fail) => {
    const message = 'lookup of fake-token-wxyz failed';
    const failure = new TypeError(message);
    let failing = true;
    const spies = LEVELS.map(level => vi.spyOn(logger, level));
    const child = vi.spyOn(logger, 'child');
    const wired = await wire(() => failing
      ? fail(failure)
      : true);

    const res = await send(initialize({ authorization: CREDENTIAL }));
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.text()).toBe('{"error":"internal"}');
    expect(sessionServers).toHaveLength(0);
    expect(wired.sessionCount()).toBe(0);

    const received = [...spies, child].flatMap(callsOf);
    expect(received).toStrictEqual([[{ errorName: 'TypeError' }, 'MCP authorize check failed']]);
    const written = inspect(received, { depth: null, showHidden: true });
    expect(written).not.toContain(message);
    expect(written).not.toContain(CREDENTIAL);
    // The control: read the same way, a record that held the error would show its message.
    expect(inspect([{ err: failure }], { depth: null, showHidden: true })).toContain(message);

    failing = false;
    await openSession();
    expect(wired.sessionCount()).toBe(1);
  });

  it('logs the type of a thrown value that is no Error', async () => {
    const error = vi.spyOn(logger, 'error');
    await wire(() => {
      throw 'fake-token-wxyz';
    });
    const res = await send(initialize());
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('{"error":"internal"}');
    expect(callsOf(error)).toStrictEqual([[{ errorName: 'string' }, 'MCP authorize check failed']]);
  });

  it('answers a refused POST with a 1 MB body it never read', async () => {
    await wire(() => false);
    await expectRefused(await send({ method: 'POST', body: 'x'.repeat(1024 * 1024) }));
  });
});
