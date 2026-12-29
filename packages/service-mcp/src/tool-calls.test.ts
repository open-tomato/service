import type { ErrorsConfig, Logger } from '@open-tomato/service';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createConsoleLogger, createHttpClient, NotFoundError } from '@open-tomato/service';
import { createLogger } from '@open-tomato/service-logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { instrumentServer, logFor } from './tool-calls.js';

/** One JSON record the capturing logger wrote. */
type LogRecord = Record<string, unknown>;

/** pino's number for `info`. */
const INFO = 30;

/** What one in-memory session holds. */
interface Harness {
  readonly client: Client
  readonly server: McpServer
  readonly onError: ReturnType<typeof vi.fn>
  readonly records: () => LogRecord[]
}

let open: Harness | undefined;

afterEach(async () => {
  await open?.client.close();
  await open?.server.close();
  open = undefined;
});

/**
 * A real `McpServer` instrumented with a capturing pino logger and a
 * `vi.fn()` `onError`, its tools registered by `register`, and a `Client`
 * connected to it over the SDK's in-memory transport.
 */
async function connect(register: (server: McpServer) => void): Promise<Harness> {
  const lines: string[] = [];
  const logger = createLogger('tool-calls-test', {
    level: 'debug',
    channels: [{ stream: { write: (line: string) => { lines.push(line); } }, format: 'json' }],
  });
  const onError = vi.fn<NonNullable<ErrorsConfig['onError']>>();
  const server = new McpServer({ name: 'tool-calls-test', version: '0.0.0' });
  instrumentServer(server, { logger, errors: { onError } });
  register(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tool-calls-client', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const records = (): LogRecord[] => lines
    .flatMap(chunk => chunk.split('\n'))
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as LogRecord);
  open = { client, server, onError, records };
  return open;
}

/** The first text item of a tool result. */
function textOf(result: unknown): string {
  const content = (result as { content: { type: string, text?: string }[] }).content;
  return content[0]?.text ?? '';
}

/** Whether a tool result has `isError: true`. */
function isErrorOf(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

/** The records whose message is `msg` or matches it. */
function withMessage(records: LogRecord[], msg: string | RegExp): LogRecord[] {
  return records.filter(record => typeof record['msg'] === 'string' && (typeof msg === 'string'
    ? record['msg'] === msg
    : msg.test(record['msg'])));
}

describe('instrumentServer: errors and what stays with the SDK', () => {
  it('reports a tool registered with registerTool that throws through onError once and answers <code>: <message>', async () => {
    const { client, onError, records } = await connect((server) => {
      server.registerTool('lookup', { description: 'Throws not found' }, () => {
        throw new NotFoundError('fake note missing');
      });
    });

    const result = await client.callTool({ name: 'lookup' });

    expect(isErrorOf(result)).toBe(true);
    expect(textOf(result)).toBe('NOT_FOUND: fake note missing');
    expect(onError).toHaveBeenCalledTimes(1);
    const entry = withMessage(records(), 'tool lookup called')[0];
    expect(onError.mock.calls[0]![1]).toMatchObject({
      transport: 'mcp',
      entry: { tool: 'lookup' },
      traceId: entry?.['traceId'],
      code: 'NOT_FOUND',
    });
    expect(withMessage(records(), /^tool lookup → error \d+ms$/)).toHaveLength(1);
  });

  it('answers an internal error without its message', async () => {
    const { client, onError } = await connect((server) => {
      server.registerTool('leak', { description: 'Throws a TypeError' }, () => {
        throw new TypeError('fake-secret-abcd');
      });
    });

    const result = await client.callTool({ name: 'leak' });

    expect(isErrorOf(result)).toBe(true);
    expect(textOf(result).startsWith('INTERNAL_ERROR:')).toBe(true);
    expect(textOf(result)).not.toContain('fake-secret-abcd');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('answers a peer\'s 404 as BAD_GATEWAY without its message, while onError gets the client\'s error', async () => {
    const refused = Object.assign(new Error('fake-peer answered 404'), { status: 404 });
    const notes = createHttpClient({
      async find(): Promise<string> {
        throw refused;
      },
    }, { name: 'notes', retry: { attempts: 1 } });
    const { client, onError } = await connect((server) => {
      server.registerTool('find', { description: 'Asks a peer' }, async () => ({
        content: [{ type: 'text', text: await notes.find() }],
      }));
    });

    const result = await client.callTool({ name: 'find' });

    expect(isErrorOf(result)).toBe(true);
    expect(textOf(result)).toBe('BAD_GATEWAY: Bad gateway');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBe(refused);
    expect(onError.mock.calls[0]![1]).toMatchObject({ status: 502, code: 'BAD_GATEWAY' });
  });

  it('wraps a callback installed through update', async () => {
    const { client, onError } = await connect((server) => {
      const registered = server.registerTool('swap', { description: 'Replaced' }, () => ({
        content: [{ type: 'text', text: 'first' }],
      }));
      registered.update({
        callback: () => {
          throw new NotFoundError('fake swapped missing');
        },
      });
    });

    const result = await client.callTool({ name: 'swap' });

    expect(textOf(result)).toBe('NOT_FOUND: fake swapped missing');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('leaves an unknown tool name to the SDK, with no onError and no record', async () => {
    // The SDK answers its McpError's message, which carries the JSON-RPC code before `Tool <name> not found`.
    const { client, onError, records } = await connect((server) => {
      server.registerTool('known', { description: 'Answers' }, () => ({ content: [{ type: 'text', text: 'ok' }] }));
    });

    const result = await client.callTool({ name: 'missing' });

    expect(isErrorOf(result)).toBe(true);
    expect(textOf(result)).toBe('MCP error -32602: Tool missing not found');
    expect(onError).not.toHaveBeenCalled();
    expect(records().filter(record => String(record['msg']).startsWith('tool '))).toEqual([]);
  });

  it('closes a tool\'s own isError result with → isError and no onError', async () => {
    const { client, onError, records } = await connect((server) => {
      server.registerTool('refuse', { description: 'Answers an error result' }, () => ({
        isError: true,
        content: [{ type: 'text', text: 'refused' }],
      }));
    });

    const result = await client.callTool({ name: 'refuse' });

    expect(textOf(result)).toBe('refused');
    expect(withMessage(records(), /^tool refuse → isError \d+ms$/)).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('closes with → ok when the output fails its outputSchema, while the client gets the SDK\'s isError result', async () => {
    const { client, onError, records } = await connect((server) => {
      server.registerTool('count', {
        description: 'Answers a string count',
        outputSchema: { count: z.number() },
      }, () => ({
        content: [{ type: 'text', text: 'three' }],
        structuredContent: { count: 'three' },
      }));
    });

    const result = await client.callTool({ name: 'count' });

    expect(isErrorOf(result)).toBe(true);
    expect(textOf(result)).toContain('Output validation error');
    expect(withMessage(records(), /^tool count → ok \d+ms$/)).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('leaves a server never passed to instrumentServer on the prototype\'s methods', async () => {
    await connect(() => {});
    const other = new McpServer({ name: 'plain', version: '0.0.0' });

    expect(other.registerTool).toBe(McpServer.prototype.registerTool);
    expect(other.tool).toBe(McpServer.prototype.tool);
    expect(Object.hasOwn(other, 'registerTool')).toBe(false);
    expect(Object.hasOwn(other, 'tool')).toBe(false);
  });
});

describe('instrumentServer: the rules', () => {
  it('lists tools in the order they were registered', async () => {
    const { client } = await connect((server) => {
      for (const name of ['c', 'a', 'b']) {
        server.registerTool(name, { description: name }, () => ({ content: [{ type: 'text', text: name }] }));
      }
    });

    const { tools } = await client.listTools();

    expect(tools.map(tool => tool.name)).toEqual(['c', 'a', 'b']);
  });

  it('hands each callback shape the call\'s logger through logFor', async () => {
    const fallback = createConsoleLogger('fallback');
    const seen: Logger[] = [];
    /** Logs one `inside <name>` line through the call's logger. */
    const inside = (name: string, extra: object) => {
      const log = logFor(extra, fallback);
      seen.push(log);
      log.info(`inside ${name}`);
      return { content: [{ type: 'text' as const, text: name }] };
    };
    const { client, records } = await connect((server) => {
      server.registerTool('rt-args', { inputSchema: { q: z.string() } }, (args, extra) => inside('rt-args', extra));
      server.registerTool('rt-bare', { description: 'No input' }, extra => inside('rt-bare', extra));
      server.tool('t-args', { q: z.string() }, (args, extra) => inside('t-args', extra));
      server.tool('t-bare', extra => inside('t-bare', extra));
    });

    for (const name of ['rt-args', 'rt-bare', 't-args', 't-bare']) {
      const args = name.endsWith('-args')
        ? { q: 'fake-query' }
        : {};
      await client.callTool({ name, arguments: args });

      const entry = withMessage(records(), `tool ${name} called`)[0];
      const line = withMessage(records(), `inside ${name}`)[0];
      expect(entry?.['traceId']).toEqual(expect.any(String));
      expect(line?.['traceId']).toBe(entry?.['traceId']);
      expect(line?.['entryAt']).toEqual(expect.any(Number));
    }
    expect(seen).toHaveLength(4);
    expect(seen.every(log => log !== fallback)).toBe(true);
  });

  it('returns the fallback for an object no call owns', () => {
    const fallback = createConsoleLogger('fallback');

    expect(logFor({}, fallback)).toBe(fallback);
  });

  it('writes the entry line at info with no entryAt, and the closing line with the same traceId', async () => {
    const { client, records } = await connect((server) => {
      server.registerTool('ping', { description: 'Answers pong' }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
    });

    await client.callTool({ name: 'ping' });

    const entries = withMessage(records(), 'tool ping called');
    const closings = withMessage(records(), /^tool ping → ok \d+ms$/);
    expect(entries).toHaveLength(1);
    expect(closings).toHaveLength(1);
    expect(entries[0]!['level']).toBe(INFO);
    expect(entries[0]).not.toHaveProperty('entryAt');
    expect(closings[0]!['traceId']).toBe(entries[0]!['traceId']);
  });

  it('gives two calls two trace ids, and no sessionId in memory', async () => {
    const { client, records } = await connect((server) => {
      server.registerTool('ping', { description: 'Answers pong' }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
    });

    await client.callTool({ name: 'ping' });
    await client.callTool({ name: 'ping' });

    const ids = withMessage(records(), 'tool ping called').map(record => record['traceId']);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    const toolRecords = records().filter(record => String(record['msg']).startsWith('tool '));
    expect(toolRecords).toHaveLength(4);
    expect(toolRecords.some(record => 'sessionId' in record)).toBe(false);
  });
});
