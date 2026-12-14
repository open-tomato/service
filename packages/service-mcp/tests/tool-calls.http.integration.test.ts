/**
 * Integration test for the tool calls of `createMCP` over a real HTTP start:
 * two clients open two sessions, a throwing tool reaches `errors.onError`
 * with its call's trace id, and each `search` call writes its entry, its own
 * and its closing record under one trace id and its own session's id.
 */
import type { MCPHandle } from '../src/types.js';
import type { ErrorsConfig } from '@open-tomato/service';

import process from 'node:process';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createMCP } from '../src/create-mcp.js';

const ENV_NAMES = ['NODE_ENV', 'MCP_TRANSPORT', 'PORT', 'PORT_STRICT', 'HEALTH_PORT', 'HEALTH_PORT_STRICT'] as const;

/** One JSON record the capturing logger wrote. */
type LogRecord = Record<string, unknown>;

/** One connected client and the session id its transport got. */
interface Session {
  readonly client: Client
  readonly transport: StreamableHTTPClientTransport
}

describe('createMCP tool calls over HTTP sessions', () => {
  const saved: Record<string, string | undefined> = {};
  const lines: string[] = [];
  const onError = vi.fn<NonNullable<ErrorsConfig['onError']>>();
  const sessions: Session[] = [];
  let handle: MCPHandle | undefined;

  /** Every JSON record the capturing logger wrote so far, parsed. */
  function records(): LogRecord[] {
    return lines
      .flatMap(chunk => chunk.split('\n'))
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as LogRecord);
  }

  /** The records whose message starts with `prefix`. */
  function recordsOf(prefix: string): LogRecord[] {
    return records().filter(record => String(record['msg']).startsWith(prefix));
  }

  /** Opens one more session against `url`. */
  async function open(url: string): Promise<Session> {
    const client = new Client({ name: 'tool-calls-http-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url));
    await client.connect(transport);
    const session = { client, transport };
    sessions.push(session);
    return session;
  }

  beforeAll(async () => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    process.env['NODE_ENV'] = 'test';

    handle = createMCP({
      serviceId: 'tool-calls-http-test',
      port: 0,
      health: { port: 0 },
      logger: {
        level: 'debug',
        channels: [{ stream: { write: (line: string) => { lines.push(line); } }, format: 'json' }],
      },
      errors: { onError },
      setup: (server, ctx) => {
        server.registerTool('search', { inputSchema: { query: z.string() } }, async ({ query }, extra) => {
          ctx.logFor(extra).debug({ hits: 3 }, 'index hit');
          return { content: [{ type: 'text' as const, text: `found ${query}` }] };
        });
        server.registerTool('boom', {}, async () => {
          throw new Error('fake-boom-abcd');
        });
      },
    });
    const address = await handle.ready();
    await open(address.url!);
    await open(address.url!);
  });

  afterAll(async () => {
    await Promise.all(sessions.map(session => session.client.close().catch(() => undefined)));
    await handle?.stop().catch(() => undefined);
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('runs errors.onError once for a throwing tool, with the mcp transport, the tool and that call\'s traceId', async () => {
    const result = await sessions[0]!.client.callTool({ name: 'boom', arguments: {} });

    expect(result.isError).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    const entries = recordsOf('tool boom called');
    expect(entries).toHaveLength(1);
    const traceId = entries[0]!['traceId'];
    expect(typeof traceId).toBe('string');
    expect(onError.mock.calls[0]![1]).toMatchObject({
      transport: 'mcp',
      entry: { tool: 'boom' },
      traceId,
    });
  });

  it('gives two sessions\' search calls two trace ids and each record its own session\'s sessionId', async () => {
    const [first, second] = sessions as [Session, Session];
    const firstId = first.transport.sessionId;
    const secondId = second.transport.sessionId;
    expect(typeof firstId).toBe('string');
    expect(typeof secondId).toBe('string');
    expect(firstId).not.toBe(secondId);

    await first.client.callTool({ name: 'search', arguments: { query: 'one' } });
    await second.client.callTool({ name: 'search', arguments: { query: 'two' } });

    const entries = recordsOf('tool search called');
    const hits = recordsOf('index hit');
    const closings = recordsOf('tool search → ok');
    expect(entries).toHaveLength(2);
    expect(hits).toHaveLength(2);
    expect(closings).toHaveLength(2);

    const traceIds = entries.map(record => record['traceId']);
    expect(new Set(traceIds).size).toBe(2);
    expect(traceIds.every(id => typeof id === 'string')).toBe(true);

    for (const [index, sessionId] of [firstId, secondId].entries()) {
      const traceId = traceIds.find((_, at) => entries[at]!['sessionId'] === sessionId);
      expect(traceId, `entry record of session ${index}`).toBeDefined();
      const call = [...entries, ...hits, ...closings].filter(record => record['traceId'] === traceId);
      expect(call).toHaveLength(3);
      expect(call.every(record => record['sessionId'] === sessionId)).toBe(true);
    }

    for (const hit of hits) {
      expect(hit['hits']).toBe(3);
      expect(typeof hit['entryAt']).toBe('number');
    }
  });
});
