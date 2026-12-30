import type { Settings } from '../monitor/settings.js';
import type { AddressInfo, Socket } from 'node:net';

import { once } from 'node:events';
import { connect, createServer } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { Health } from '../monitor/health.js';
import { openReadSide } from '../monitor/read-side.js';
import { SettingsError } from '../monitor/settings.js';

const PASSED = { status: 200, error: null } as const;
const FAILED = { status: 503, error: null } as const;
const REFUSED = { status: null, error: 'ECONNREFUSED' } as const;

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** A read side on a free port, closed with the test. */
async function open(identity: Partial<Settings> = {}) {
  const port = await freePort();
  const health = new Health();
  const close = await openReadSide({
    role: 'serve',
    monitorPort: port,
    servicePort: 3000,
    instance: 'app-1',
    deploy: 'deploy-1',
    version: '1.2.3',
    ...identity,
  }, health);
  cleanups.push(close);
  const get = (path: string, method = 'GET'): Promise<Response> => fetch(`http://localhost:${port}${path}`, { method });
  return { port, health, close, get };
}

/** Opens a socket to `port`, destroyed with the test. */
async function dial(port: number): Promise<Socket> {
  const socket = connect({ host: 'localhost', port });
  cleanups.push(() => socket.destroy());
  await once(socket, 'connect');
  return socket;
}

interface Sample {
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}

interface Metric {
  readonly help: string;
  readonly type: string;
  readonly samples: Sample[];
}

const HELP_LINE = /^# HELP ([a-zA-Z_:][a-zA-Z0-9_:]*) ((?:[^\\]|\\[\\n])+)$/;
const TYPE_LINE = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge)$/;
const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.+)\})? (-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\[\\"n])*)"(?:,(?=[a-zA-Z_])|$)/y;
const ESCAPES: Readonly<Record<string, string>> = { '\\\\': '\\', '\\"': '"', '\\n': '\n' };

/** Reads every label of `text`, and throws on anything that is not one. */
function parseLabels(text: string): Record<string, string> {
  const labels: Record<string, string> = {};
  LABEL.lastIndex = 0;
  while (LABEL.lastIndex < text.length) {
    const [, name, value] = LABEL.exec(text) ?? [];
    if (name === undefined || value === undefined) throw new Error(`bad labels: ${text}`);
    if (name in labels) throw new Error(`label given twice: ${name}`);
    labels[name] = value.replace(/\\[\\"n]/g, (escape) => ESCAPES[escape] ?? escape);
  }
  return labels;
}

/**
 * Reads a whole body in the Prometheus text format, and throws on any line it
 * does not know: each metric is a HELP line, a TYPE line and its samples.
 */
function parseMetrics(body: string): Record<string, Metric> {
  if (!body.endsWith('\n')) throw new Error('no newline at the end');
  const metrics: Record<string, Metric> = {};
  const lines = body.slice(0, -1).split('\n');
  let current = '';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const [, helped, help] = HELP_LINE.exec(line) ?? [];
    if (helped !== undefined && help !== undefined) {
      if (helped in metrics) throw new Error(`metric given twice: ${helped}`);
      index += 1;
      const [, typed, type] = TYPE_LINE.exec(lines[index] ?? '') ?? [];
      if (typed !== helped || type === undefined) throw new Error(`no TYPE line after: ${line}`);
      metrics[helped] = { help, type, samples: [] };
      current = helped;
      continue;
    }
    const [, name, labelText, value] = SAMPLE_LINE.exec(line) ?? [];
    if (name === undefined) throw new Error(`bad line: ${line}`);
    if (name !== current) throw new Error(`sample outside its metric: ${line}`);
    const labels = labelText === undefined
      ? {}
      : parseLabels(labelText);
    const samples = metrics[name]?.samples ?? [];
    if (samples.some((sample) => JSON.stringify(sample.labels) === JSON.stringify(labels))) {
      throw new Error(`sample given twice: ${line}`);
    }
    samples.push({ labels, value: Number(value) });
  }
  for (const [name, { samples }] of Object.entries(metrics)) {
    if (samples.length === 0) throw new Error(`no sample: ${name}`);
  }
  return metrics;
}

describe('GET /health', () => {
  it('answers 200 only while up, with the state in the body each time', async () => {
    const { health, get } = await open();
    const seen: unknown[] = [];
    const look = async (): Promise<void> => {
      const response = await get('/health');
      expect(response.headers.get('content-type')).toBe('application/json');
      seen.push([response.status, await response.json()]);
    };

    await look();
    health.record(PASSED);
    await look();
    health.record(FAILED);
    await look();
    health.record(PASSED);
    health.stop();
    await look();

    expect(seen).toEqual([
      [503, { state: 'starting' }],
      [200, { state: 'up' }],
      [503, { state: 'unhealthy' }],
      [503, { state: 'stopping' }],
    ]);
  });
});

describe('GET /status', () => {
  it('gives null for what is not known yet', async () => {
    const { health, get } = await open({ role: 'mcp', instance: null, deploy: null, version: null });
    const response = await get('/status');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({
      role: 'mcp',
      instance: null,
      deploy: null,
      version: null,
      state: 'starting',
      startedAt: health.startedAt.toISOString(),
      readySeconds: null,
      lastResult: null,
    });
  });

  it('gives the identity, the time to ready and the last result', async () => {
    const { health, get } = await open();
    health.record(PASSED);
    health.record(REFUSED);

    expect(health.readySeconds).toEqual(expect.any(Number));
    expect(await (await get('/status')).json()).toEqual({
      role: 'serve',
      instance: 'app-1',
      deploy: 'deploy-1',
      version: '1.2.3',
      state: 'unhealthy',
      startedAt: health.startedAt.toISOString(),
      readySeconds: health.readySeconds,
      lastResult: {
        passed: false,
        status: null,
        error: 'ECONNREFUSED',
        time: health.lastResult?.time.toISOString(),
      },
    });
  });
});

describe('GET /metrics', () => {
  it('leaves the ready time out until the first ready answer', async () => {
    const { health, get } = await open();
    health.record(FAILED);
    const response = await get('/metrics');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(parseMetrics(await response.text())).toEqual({
      open_tomato_service_up: {
        help: expect.any(String), type: 'gauge', samples: [{ labels: {}, value: 0 }],
      },
      open_tomato_service_health_checks_total: {
        help: expect.any(String),
        type: 'counter',
        samples: [
          { labels: { result: 'success' }, value: 0 },
          { labels: { result: 'failure' }, value: 1 },
        ],
      },
      open_tomato_service_info: {
        help: expect.any(String),
        type: 'gauge',
        samples: [{
          labels: { role: 'serve', instance: 'app-1', deploy: 'deploy-1', version: '1.2.3' }, value: 1,
        }],
      },
    });
  });

  it('gives the ready time and the counts, and is up only in that state', async () => {
    const { health, get } = await open();
    const read = async () => parseMetrics(await (await get('/metrics')).text());
    health.record(FAILED);
    health.record(PASSED);
    health.record(PASSED);

    const up = await read();
    expect(up.open_tomato_service_up?.samples).toEqual([{ labels: {}, value: 1 }]);
    expect(up.open_tomato_service_ready_seconds).toEqual({
      help: expect.any(String), type: 'gauge', samples: [{ labels: {}, value: health.readySeconds }],
    });
    expect(up.open_tomato_service_health_checks_total?.samples).toEqual([
      { labels: { result: 'success' }, value: 2 },
      { labels: { result: 'failure' }, value: 1 },
    ]);

    health.record(FAILED);
    const unhealthy = await read();
    expect(unhealthy.open_tomato_service_up?.samples).toEqual([{ labels: {}, value: 0 }]);
    expect(unhealthy.open_tomato_service_ready_seconds?.samples).toEqual([
      { labels: {}, value: health.readySeconds },
    ]);
  });

  it('escapes a quote, a backslash and a newline in a label value', async () => {
    const instance = 'a "quoted" C:\\new\nline\\';
    const { get } = await open({ instance, deploy: null, version: '1.0.0,x="y"}' });
    const metrics = parseMetrics(await (await get('/metrics')).text());

    expect(metrics.open_tomato_service_info?.samples).toEqual([
      { labels: { role: 'serve', instance, deploy: '', version: '1.0.0,x="y"}' }, value: 1 },
    ]);
  });

  it.each([
    ['an unescaped quote', '# HELP a b\n# TYPE a gauge\na{x="1"2"} 1\n'],
    ['an unescaped backslash', '# HELP a b\n# TYPE a gauge\na{x="\\d"} 1\n'],
    ['an unescaped newline', '# HELP a b\n# TYPE a gauge\na{x="1\n2"} 1\n'],
    ['no TYPE line', '# HELP a b\na 1\n'],
    ['no HELP line', '# TYPE a gauge\na 1\n'],
    ['a blank line', '# HELP a b\n# TYPE a gauge\n\na 1\n'],
    ['a value that is no number', '# HELP a b\n# TYPE a gauge\na null\n'],
    ['no sample', '# HELP a b\n# TYPE a gauge\n'],
    ['no newline at the end', '# HELP a b\n# TYPE a gauge\na 1'],
  ])('is read by a parser that refuses %s', (_fault, body) => {
    expect(() => parseMetrics(body)).toThrow();
  });
});

describe('any other request', () => {
  it.each(['/', '/healthz', '/health/', '/health/ready'])('answers 404 for %s', async (path) => {
    const { get } = await open();
    expect((await get(path)).status).toBe(404);
    expect((await get(path, 'POST')).status).toBe(404);
  });

  it.each(['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('answers 405 for %s', async (method) => {
    const { health, get } = await open();
    health.record(PASSED);
    for (const path of ['/health', '/status', '/metrics']) {
      const response = await get(path, method);
      expect([path, response.status, response.headers.get('allow')]).toEqual([path, 405, 'GET']);
      // Bun 1.3.14 sends a body with the answer to a HEAD request when it is given one.
      expect(response.headers.get('content-length')).toBe('0');
    }
  });

  it('looks at the path without its query', async () => {
    const { get } = await open();
    expect((await get('/status?verbose=1')).status).toBe(200);
  });
});

describe('the port', () => {
  it('is named by the error when it is taken', async () => {
    const holder = createServer();
    holder.listen(0);
    await once(holder, 'listening');
    cleanups.push(() => holder.close());
    const { port } = holder.address() as AddressInfo;

    const opening = open({ monitorPort: port });
    await expect(opening).rejects.toBeInstanceOf(SettingsError);
    await expect(opening).rejects.toThrow(`MONITOR_PORT ${port} is already in use`);
  });

  it('is free again after the close, which waits for no client', async () => {
    const { port, close } = await open();
    const client = await dial(port);
    // The second request never ends. Without one, Node drops the client by itself.
    client.write('GET /health HTTP/1.1\r\nHost: localhost\r\n\r\nGET /health HT');
    await once(client, 'data');
    const dropped = once(client, 'close');

    await close();
    await dropped;

    await expect(dial(port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
});
