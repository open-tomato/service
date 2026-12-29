/**
 * Integration test for the identity of `createMCP` over a real HTTP start and
 * the real logger: `INSTANCE_ID` reaches the JSON start-up line once, a later
 * line, the address `ready()` resolves and the health body, and a revision
 * set in config reaches the start-up line.
 */
import type { MCPHandle } from '../src/types.js';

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

describe('createMCP identity over a real start', () => {
  const saved: Record<string, string | undefined> = {};
  let handle: MCPHandle | undefined;
  let lines: string[] = [];
  let write: ReturnType<typeof vi.spyOn> | undefined;

  /** The JSON lines the logger wrote to stdout so far, parsed. */
  function records(): Record<string, unknown>[] {
    return lines
      .flatMap(chunk => chunk.split('\n'))
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as Record<string, unknown>);
  }

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    process.env['NODE_ENV'] = 'test';
    process.env['LOG_FORMAT'] = 'json';
    process.env['INSTANCE_ID'] = 'orders-1';
    lines = [];
    write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(async () => {
    await handle?.stop().catch(() => undefined);
    handle = undefined;
    write?.mockRestore();
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('carries INSTANCE_ID on the start-up line, a later line, the address and the health body', async () => {
    handle = createMCP({
      serviceId: 'identity-test',
      port: MCP_PORT,
      health: { port: HEALTH_PORT },
      logger: { level: 'info' },
      identity: { revision: 'abc1234' },
      setup: () => {},
    });

    const address = await handle.ready();

    expect(address.identity?.instanceId).toBe('orders-1');

    const started = lines
      .flatMap(chunk => chunk.split('\n'))
      .filter(line => line.includes('"instanceId":"orders-1"'));
    expect(started).toHaveLength(1);
    const startRecord = JSON.parse(started[0]!) as Record<string, unknown>;
    expect(startRecord['instanceId']).toBe('orders-1');
    expect(JSON.stringify(startRecord).split('"instanceId":"orders-1"')).toHaveLength(2);
    expect(JSON.stringify(startRecord)).toContain('abc1234');
    expect(startRecord['revision']).toBe('abc1234');

    const response = await fetch(address.healthUrl!);
    const body = await response.json() as { identity?: { instanceId?: string; revision?: string } };
    expect(body.identity?.instanceId).toBe('orders-1');
    expect(body.identity?.revision).toBe('abc1234');

    await handle.stop();
    const later = records().filter(record => record['msg'] !== startRecord['msg']);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every(record => record['instanceId'] === 'orders-1')).toBe(true);
  });
});
