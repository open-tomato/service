/**
 * Integration test of `authorize` through `createMCP` over real HTTP starts
 * and the SDK's own client: who gets a session, what the health server
 * answers, what a failed check logs, and what an unset option leaves as it is.
 */
import type { MCPConfig, MCPHandle } from '../src/types.js';

import process from 'node:process';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMCP } from '../src/create-mcp.js';

// Rule: ask for port 0 for both the transport and the health server, so a
// taken port is never met, and read any port or URL from the address
// `ready()` resolves.
const MCP_PORT = 0;
const HEALTH_PORT = 0;

const CREDENTIAL = 'Bearer fake-token-abcd';
const TOOL_NAME = 'ping';

const ENV_NAMES = [
  'NODE_ENV',
  'MCP_TRANSPORT',
  'PORT',
  'PORT_STRICT',
  'HEALTH_PORT',
  'HEALTH_PORT_STRICT',
  'LOG_FORMAT',
  'LOG_LEVEL',
  'SERVICE_VERSION',
  'SERVICE_REVISION',
  'DEPLOY_ID',
  'INSTANCE_ID',
  'SERVICE_ENV',
] as const;

type Authorize = NonNullable<MCPConfig['authorize']>;

/** The check of a server that takes one credential. */
const takesCredential: Authorize = req => req.headers.authorization === CREDENTIAL;

/** An `initialize` request as a client without the SDK would send it. */
function initialize(headers: Record<string, string> = {}): RequestInit {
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
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'authorize-integration', version: '1.0.0' },
      },
    }),
  };
}

describe('createMCP authorize over a real start', () => {
  const saved: Record<string, string | undefined> = {};
  let handle: MCPHandle | undefined;
  let clients: Client[] = [];
  let logLines: string[] = [];

  /** Starts a server with one tool on ports the system picks, logging into `logLines`. */
  async function start(authorize?: Authorize) {
    const setup = vi.fn<MCPConfig['setup']>((server) => {
      server.registerTool(TOOL_NAME, { description: 'Answers pong' }, () => ({
        content: [{ type: 'text', text: 'pong' }],
      }));
    });
    handle = createMCP({
      serviceId: 'authorize-integration',
      port: MCP_PORT,
      health: { port: HEALTH_PORT },
      logger: { channels: [{ stream: { write: (line: string) => logLines.push(line) }, format: 'json' }] },
      setup,
      ...(authorize === undefined
        ? {}
        : { authorize }),
    });
    const { url, healthUrl } = await handle.ready();
    if (url === undefined || healthUrl === undefined) throw new Error('the servers reported no URL');
    return { url: `${url}/mcp`, healthUrl, setup };
  }

  /** Connects the SDK's own client, sending `headers` on each of its requests. */
  async function connect(url: string, headers: Record<string, string> = {}) {
    const client = new Client({ name: 'authorize-integration', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
    clients.push(client);
    await client.connect(transport);
    return { client, transport };
  }

  /** The names of the tools the server lists to `client`. */
  async function toolNames(client: Client): Promise<string[]> {
    const { tools } = await client.listTools();
    return tools.map(tool => tool.name);
  }

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    process.env['NODE_ENV'] = 'test';
    logLines = [];
  });

  afterEach(async () => {
    await Promise.all(clients.map(client => client.close().catch(() => undefined)));
    clients = [];
    await handle?.stop().catch(() => undefined);
    handle = undefined;
    process.removeAllListeners('SIGTERM');
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('serves the SDK client that sends the credential and refuses the one that does not, before setup', async () => {
    const { url, setup } = await start(takesCredential);

    await expect(connect(url)).rejects.toMatchObject({ code: 401 });
    expect(setup).not.toHaveBeenCalled();

    const { client } = await connect(url, { Authorization: CREDENTIAL });
    expect(await toolNames(client)).toEqual([TOOL_NAME]);
    expect(setup).toHaveBeenCalledTimes(1);
  });

  it('answers 401 to a request that carries an open session id and no credential', async () => {
    const { url } = await start(takesCredential);
    const { client, transport } = await connect(url, { Authorization: CREDENTIAL });
    const sessionId = transport.sessionId;
    if (sessionId === undefined) throw new Error('the client opened no session');

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    // The session the refused request named is still the client's.
    expect(await toolNames(client)).toEqual([TOOL_NAME]);
  });

  it('answers the health routes without asking the check', async () => {
    const authorize = vi.fn<Authorize>(() => false);
    const { url, healthUrl } = await start(authorize);

    for (const suffix of ['', '/ready', '/live']) {
      const res = await fetch(`${healthUrl}${suffix}`);
      expect(res.status, `GET /health${suffix}`).toBe(200);
      await res.text();
    }
    expect(authorize).not.toHaveBeenCalled();

    // GUARD: the check is wired, so the answers above are not those of a server without one.
    const refused = await fetch(url, initialize());
    expect(refused.status).toBe(401);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it('logs a check that throws by the error name only, and goes on serving', async () => {
    const failure = new Error('token store refused fake-token-wxyz');
    failure.name = 'TokenStoreError';
    const authorize = vi.fn<Authorize>(takesCredential).mockImplementationOnce(() => {
      throw failure;
    });
    const { url } = await start(authorize);

    const failed = await fetch(url, initialize({ authorization: CREDENTIAL }));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'internal' });

    const { client } = await connect(url, { Authorization: CREDENTIAL });
    expect(await toolNames(client)).toEqual([TOOL_NAME]);

    const written = logLines.join('');
    const records = written
      .split('\n')
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record['msg'] === 'MCP authorize check failed');
    expect(records).toHaveLength(1);
    expect(records[0]!['errorName']).toBe('TokenStoreError');
    expect(written).not.toContain(failure.message);
    expect(written).not.toContain('fake-token-wxyz');
    expect(written).not.toContain(CREDENTIAL);
    expect(written).not.toContain('fake-token-abcd');
  });

  it('opens a session, and answers 400 and 404 as before, with the option unset', async () => {
    const { url } = await start();

    const opened = await fetch(url, initialize());
    expect(opened.status).toBe(200);
    expect(opened.headers.get('mcp-session-id')).toBeTruthy();
    await opened.text();

    const noSession = await fetch(url, { headers: { accept: 'text/event-stream' } });
    expect(noSession.status).toBe(400);
    await noSession.text();

    const unknownSession = await fetch(url, {
      headers: { accept: 'text/event-stream', 'mcp-session-id': 'no-such-session' },
    });
    expect(unknownSession.status).toBe(404);
    await unknownSession.text();
  });
});
