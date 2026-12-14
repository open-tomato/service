import type { MCPConfig } from '../src/types.js';
import type { MockInstance } from 'vitest';

import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMCP } from '../src/create-mcp.js';
import { resolveTransport, wireHttpTransport } from '../src/transport.js';

const mocks = vi.hoisted(() => {
  const transportClose = vi.fn().mockResolvedValue(undefined);
  const transport = { close: transportClose, port: 8080, requested: 8080, fellBack: false };
  const healthServer = { stop: vi.fn(), port: 3001, requested: 3001, fellBack: false };
  return { transportClose, transport, healthServer };
});

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class McpServer {
    registerTool(): void {}

    tool(): void {}
  },
}));

vi.mock('../src/transport.js', () => ({
  resolveTransport: vi.fn().mockReturnValue('http'),
  wireHttpTransport: vi.fn().mockResolvedValue(mocks.transport),
  wireStdioTransport: vi.fn().mockResolvedValue(mocks.transport),
}));

vi.mock('../src/health.js', () => ({
  startHealthServer: vi.fn().mockResolvedValue(mocks.healthServer),
  buildHealthResponse: vi.fn(),
}));

const SETUP_MESSAGE = 'setup line for destination test';

/** Every line the spy received, joined. */
function written(spy: MockInstance): string {
  return spy.mock.calls.map(call => String(call[0])).join('');
}

describe('createMCP log destination', () => {
  let stdoutSpy: MockInstance;
  let stderrSpy: MockInstance;
  let savedFormat: string | undefined;
  let savedLevel: string | undefined;

  function makeConfig(overrides?: Partial<MCPConfig>): MCPConfig {
    return {
      serviceId: 'destination-mcp',
      setup: (_server, { logger }) => {
        logger.info(SETUP_MESSAGE);
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    process.removeAllListeners('SIGTERM');
    savedFormat = process.env['LOG_FORMAT'];
    savedLevel = process.env['LOG_LEVEL'];
    process.env['LOG_FORMAT'] = 'json';
    process.env['LOG_LEVEL'] = 'info';
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    if (savedFormat === undefined) delete process.env['LOG_FORMAT'];
    else process.env['LOG_FORMAT'] = savedFormat;
    if (savedLevel === undefined) delete process.env['LOG_LEVEL'];
    else process.env['LOG_LEVEL'] = savedLevel;
    process.removeAllListeners('SIGTERM');
    vi.mocked(resolveTransport).mockReturnValue('http');
  });

  it('writes the setup line, the started banner and the shutdown lines to stderr only on stdio', async () => {
    vi.mocked(resolveTransport).mockReturnValue('stdio');

    const handle = createMCP(makeConfig());
    await handle.ready();
    await handle.stop();

    const err = written(stderrSpy);
    expect(err).toContain(SETUP_MESSAGE);
    expect(err).toContain('"transport":"stdio"');
    expect(err).toContain('started');
    expect(err).toContain('Shutting down MCP server...');
    expect(err).toContain('Shutdown complete');
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('writes the service name once on the started line, from the logger binding', async () => {
    vi.mocked(resolveTransport).mockReturnValue('stdio');

    const handle = createMCP(makeConfig());
    await handle.ready();
    await handle.stop();

    const started = written(stderrSpy).split('\n')
      .find(line => line.includes('"msg":"started"'));
    expect(started).toBeDefined();
    expect(started!.split('"service":')).toHaveLength(2);
  });

  it('writes the setup line to stdout only on HTTP', async () => {
    const handle = createMCP(makeConfig());
    await handle.ready();
    // HTTP runs setup per session: open one through the factory the transport got.
    await vi.mocked(wireHttpTransport).mock.calls.at(-1)?.[0].createSessionServer();

    expect(written(stdoutSpy)).toContain(SETUP_MESSAGE);
    expect(written(stderrSpy)).not.toContain(SETUP_MESSAGE);
    await handle.stop();
  });

  it('writes the setup line to stdout on stdio when the logger config names stdout', async () => {
    vi.mocked(resolveTransport).mockReturnValue('stdio');

    const handle = createMCP(makeConfig({ logger: { destination: 'stdout' } }));
    await handle.ready();

    expect(written(stdoutSpy)).toContain(SETUP_MESSAGE);
    expect(written(stderrSpy)).not.toContain(SETUP_MESSAGE);
    await handle.stop();
  });

  it('refuses a stdout channel on stdio with a TypeError at init', () => {
    vi.mocked(resolveTransport).mockReturnValue('stdio');

    expect(() => createMCP(makeConfig({
      logger: { channels: [{ stream: 'stdout', format: 'json' }] },
    }))).toThrow(new TypeError(
      'createMCP: a logger channel cannot write to stdout on stdio, where stdout carries the protocol',
    ));
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('refuses a stdout channel on stdio beside a stderr one', () => {
    vi.mocked(resolveTransport).mockReturnValue('stdio');

    expect(() => createMCP(makeConfig({
      logger: {
        channels: [
          { stream: 'stderr', format: 'json' },
          { stream: 'stdout', format: 'json' },
        ],
      },
    }))).toThrow(TypeError);
  });

  it('accepts a stderr channel on stdio and writes the start through it', async () => {
    vi.mocked(resolveTransport).mockReturnValue('stdio');

    const handle = createMCP(makeConfig({
      logger: { channels: [{ stream: 'stderr', format: 'json' }] },
    }));
    await handle.ready();
    await handle.stop();

    const err = written(stderrSpy);
    expect(err).toContain(SETUP_MESSAGE);
    expect(err).toContain('"msg":"started"');
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('leaves destination unset for channels on HTTP, so the lines reach the channels only', async () => {
    const lines: string[] = [];
    const memory = { write: (line: string) => lines.push(line) };

    const handle = createMCP(makeConfig({
      logger: { channels: [{ stream: memory, format: 'json' }] },
    }));
    await handle.ready();
    await vi.mocked(wireHttpTransport).mock.calls.at(-1)?.[0].createSessionServer();
    await handle.stop();

    const out = lines.join('');
    expect(out).toContain(SETUP_MESSAGE);
    expect(out).toContain('"msg":"started"');
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('carries the logger filter through to the channels on HTTP', async () => {
    const lines: string[] = [];
    const memory = { write: (line: string) => lines.push(line) };

    const handle = createMCP(makeConfig({
      logger: {
        channels: [{ stream: memory, format: 'json' }],
        filter: { rules: [{ path: 'url', action: 'remove' }] },
      },
    }));
    await handle.ready();
    await handle.stop();

    const started = lines.find(line => line.includes('"msg":"started"'));
    expect(started).toBeDefined();
    expect(started).toContain('"healthUrl"');
    expect(started).not.toContain('"url"');
  });
});
