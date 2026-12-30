/**
 * Integration test for logger channels through `createMCP` and the real
 * logger: a `stdout` channel is refused on stdio, and two in-memory channels
 * on HTTP both receive the start-up line while the process streams stay quiet.
 */
import type { MCPHandle } from '../src/types.js';
import type { MockInstance } from 'vitest';

import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMCP } from '../src/create-mcp.js';

// Rule: ask for port 0 for both the transport and the health server, so a
// taken port is never met, and read any port or URL from the address
// `ready()` resolves.
const MCP_PORT = 0;
const HEALTH_PORT = 0;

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

describe('createMCP logger channels over a real start', () => {
  const saved: Record<string, string | undefined> = {};
  let handle: MCPHandle | undefined;
  let stdoutSpy: MockInstance;
  let stderrSpy: MockInstance;

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    process.env['NODE_ENV'] = 'test';
    process.env['LOG_LEVEL'] = 'info';
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    await handle?.stop().catch(() => undefined);
    handle = undefined;
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('refuses a stdout channel over stdio', () => {
    process.env['MCP_TRANSPORT'] = 'stdio';

    expect(() => createMCP({
      serviceId: 'channels-stdio',
      logger: { channels: [{ stream: 'stdout', format: 'json' }] },
      setup: () => {},
    })).toThrow(TypeError);
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('starts over HTTP with two in-memory channels and writes the start-up line to both', async () => {
    const first: string[] = [];
    const second: string[] = [];

    handle = createMCP({
      serviceId: 'channels-http',
      port: MCP_PORT,
      health: { port: HEALTH_PORT },
      logger: {
        channels: [
          { stream: { write: (line: string) => first.push(line) }, format: 'json' },
          { stream: { write: (line: string) => second.push(line) }, format: 'json' },
        ],
      },
      setup: () => {},
    });
    await handle.ready();

    for (const lines of [first, second]) {
      const started = lines
        .flatMap(chunk => chunk.split('\n'))
        .filter(line => line.startsWith('{'))
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(record => record['msg'] === 'started');
      expect(started).toHaveLength(1);
      expect(started[0]!['transport']).toBe('http');
    }
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).not.toHaveBeenCalled();
  });
});
