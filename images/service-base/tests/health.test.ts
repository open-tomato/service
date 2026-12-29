import type { RequestListener } from 'node:http';
import type { AddressInfo, Server } from 'node:net';

import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import process from 'node:process';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { Health, startChecks } from '../monitor/health.js';

const PASSED = { status: 200, error: null } as const;
const FAILED = { status: 503, error: null } as const;

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

/** Listens on a free port until the test ends. */
async function listen(server: Server, host?: string): Promise<number> {
  server.listen(0, host);
  await once(server, 'listening');
  cleanups.push(() => new Promise((resolve) => {
    server.close(resolve);
  }));
  return (server.address() as AddressInfo).port;
}

/** A service whose answer is `listener`, closed with its open requests when the test ends. */
async function serve(listener: RequestListener, host?: string): Promise<number> {
  const server = createHttpServer(listener);
  const port = await listen(server, host);
  cleanups.push(() => {
    server.closeAllConnections();
  });
  return port;
}

/** A service that answers with the status `next` gives, and the requests it got. */
async function serveStatus(next: () => number) {
  const requests: string[] = [];
  const port = await serve((request, response) => {
    requests.push(`${request.method} ${request.headers.host} ${request.url}`);
    response.writeHead(next()).end('{}');
  });
  return { port, requests };
}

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

interface Overrides {
  readonly startingIntervalMs?: number;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
}

/** Starts fast checks against `port`, ended with the test. */
function check(port: number, overrides: Overrides = {}) {
  const health = new Health();
  const endChecks = startChecks(health, {
    port, startingIntervalMs: 10, intervalMs: 10, timeoutMs: 2000, ...overrides,
  });
  cleanups.push(endChecks);
  return { health, endChecks };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Puts the module's timers and its running clock in the test's hands, until the test ends. */
function holdClock() {
  let now = 0;
  const pending = new Map<object, { readonly due: number; readonly run: () => void }>();
  const spies = [
    vi.spyOn(performance, 'now').mockImplementation(() => now),
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
      const timer = {};
      pending.set(timer, { due: now + ms, run });
      return timer;
    }) as unknown as typeof setTimeout),
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      pending.delete(timer as object);
    }),
  ];
  cleanups.push(() => {
    for (const spy of spies) spy.mockRestore();
  });
  return {
    get timers(): number {
      return pending.size;
    },
    /** Moves the clock, runs what is due, and gives real I/O time to follow. */
    async advance(ms: number): Promise<void> {
      now += ms;
      for (const [timer, { due, run }] of pending) {
        if (due <= now && pending.delete(timer)) run();
      }
      for (let turn = 0; turn < 200; turn += 1) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
    },
  };
}

/** Runs `assertion` until it passes, and throws its last error after `limitMs`. */
async function waitFor(assertion: () => void, limitMs = 1000): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await sleep(5);
  }
}

/** Waits on real I/O while the timers are fake. */
async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100_000 && !condition(); turn += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  expect(condition()).toBe(true);
}

describe('the state', () => {
  it('begins as starting, with nothing recorded', () => {
    const before = Date.now();
    const health = new Health();

    expect(health.state).toBe('starting');
    expect(health.lastResult).toBeNull();
    expect(health.passedChecks).toBe(0);
    expect(health.failedChecks).toBe(0);
    expect(health.readySeconds).toBeNull();
    expect(health.startedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(health.startedAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('stays starting through failed checks, and turns up on the first passed one', () => {
    const health = new Health();

    health.record(FAILED);
    health.record(FAILED);
    expect(health.state).toBe('starting');

    health.record(PASSED);
    expect(health.state).toBe('up');
  });

  it('turns unhealthy on a failed check while up, and back on a passed one', () => {
    const health = new Health();
    const states = [PASSED, FAILED, FAILED, PASSED, FAILED].map((answer) => {
      health.record(answer);
      return health.state;
    });

    expect(states).toEqual(['up', 'unhealthy', 'unhealthy', 'up', 'unhealthy']);
    expect(health.passedChecks).toBe(2);
    expect(health.failedChecks).toBe(3);
  });

  it('keeps the last result with the time it came', () => {
    vi.useFakeTimers({ now: new Date('2026-01-02T03:04:05.000Z') });
    const health = new Health();

    health.record(PASSED);
    vi.advanceTimersByTime(1500);
    health.record({ status: null, error: 'ECONNREFUSED' });

    expect(health.lastResult).toEqual({
      passed: false, status: null, error: 'ECONNREFUSED', time: new Date('2026-01-02T03:04:06.500Z'),
    });
  });

  it('counts the seconds to the first ready answer, and to no later one', async () => {
    const clock = holdClock();
    const health = new Health();

    await clock.advance(1000);
    health.record(FAILED);
    expect(health.readySeconds).toBeNull();

    await clock.advance(1500);
    health.record(PASSED);
    await clock.advance(5000);
    health.record(FAILED);
    health.record(PASSED);

    expect(health.readySeconds).toBe(2.5);
  });

  it('measures those seconds apart from the wall clock', async () => {
    const clock = holdClock();
    const health = new Health();

    await clock.advance(2000);
    health.record(PASSED);

    expect(Date.now() - health.startedAt.getTime()).toBeLessThan(2000);

    expect(health.readySeconds).toBe(2);
  });

  it.each([
    ['starting', []],
    ['up', [PASSED]],
    ['unhealthy', [PASSED, FAILED]],
  ])('leaves stopping for no later answer, stopped while %s', (state, answers) => {
    const health = new Health();
    for (const answer of answers) health.record(answer);
    expect(health.state).toBe(state);
    const { lastResult, passedChecks, failedChecks, readySeconds } = health;

    health.stop();
    health.record(PASSED);
    health.record(FAILED);
    health.stop();

    expect(health.state).toBe('stopping');
    expect(health).toMatchObject({ lastResult, passedChecks, failedChecks, readySeconds });
  });
});

describe('one check', () => {
  it('asks for /health/ready and passes on 200', async () => {
    const { port, requests } = await serveStatus(() => 200);
    const { health } = check(port, { intervalMs: 60_000 });

    await waitFor(() => expect(health.state).toBe('up'));

    expect(requests).toEqual([`GET localhost:${port} /health/ready`]);
    expect(health.lastResult).toMatchObject({ passed: true, status: 200, error: null });
    expect(health.readySeconds).toBeGreaterThan(0);
  });

  it.each([204, 301, 302, 307, 404, 500, 503])('fails on %i', async (status) => {
    const { port } = await serveStatus(() => status);
    const { health } = check(port, { startingIntervalMs: 60_000 });

    await waitFor(() => expect(health.failedChecks).toBe(1));

    expect(health.lastResult).toMatchObject({ passed: false, status, error: null });
    expect(health.state).toBe('starting');
  });

  it('fails on a redirect without following it', async () => {
    const target = await serveStatus(() => 200);
    const port = await serve((_request, response) => {
      response.writeHead(302, { location: `http://localhost:${target.port}/health/ready` }).end();
    });
    const { health } = check(port);

    await waitFor(() => expect(health.failedChecks).toBeGreaterThan(1));

    expect(health.passedChecks).toBe(0);
    expect(target.requests).toEqual([]);
  });

  it('fails on a refused connection', async () => {
    const { health } = check(await freePort());

    await waitFor(() => expect(health.failedChecks).toBeGreaterThan(1));

    expect(health.lastResult).toMatchObject({ passed: false, status: null, error: 'ECONNREFUSED' });
  });

  it('fails on an answer slower than the timeout, and drops the request', async () => {
    let dropped = 0;
    const port = await serve((_request, response) => {
      response.on('close', () => {
        dropped += 1;
      });
      setTimeout(() => response.writeHead(200).end(), 400);
    });
    const { health } = check(port, { timeoutMs: 50, startingIntervalMs: 60_000 });

    await waitFor(() => expect(health.failedChecks).toBe(1));
    expect(health.lastResult).toMatchObject({ passed: false, status: null, error: 'no answer within 50 ms' });
    await waitFor(() => expect(dropped).toBe(1), 300);

    await sleep(450);
    expect(health.passedChecks).toBe(0);
    expect(health.failedChecks).toBe(1);
  });

  it('passes the same slow answer within a longer timeout', async () => {
    const port = await serve((_request, response) => {
      setTimeout(() => response.writeHead(200).end(), 400);
    });
    const { health } = check(port, { intervalMs: 60_000 });

    await waitFor(() => expect(health.state).toBe('up'), 2000);

    expect(health.failedChecks).toBe(0);
  });

  it('reads a status line that comes in pieces', async () => {
    const port = await listen(createServer((socket) => {
      socket.setNoDelay(true);
      socket.resume();
      socket.write('HTTP/1.');
      setTimeout(() => socket.end('1 200 OK\r\ncontent-length: 0\r\n\r\n'), 50);
    }));
    const { health } = check(port, { intervalMs: 60_000 });

    await waitFor(() => expect(health.state).toBe('up'));
  });

  it.each([
    ['closes without an answer', ''],
    ['does not speak HTTP', 'SSH-2.0-example 200\r\n'],
  ])('fails on a service that %s', async (_name, text) => {
    const port = await listen(createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.end(text));
    }));
    const { health } = check(port, { startingIntervalMs: 60_000 });

    await waitFor(() => expect(health.failedChecks).toBe(1));

    expect(health.lastResult).toMatchObject({ passed: false, status: null, error: 'no HTTP answer' });
  });

  it('lets the service finish the answer it is sending', async () => {
    const ends: boolean[] = [];
    const port = await serve((_request, response) => {
      response.on('close', () => ends.push(response.writableFinished));
      response.writeHead(200).write('{');
      setTimeout(() => response.end('}'), 50);
    });
    const { health } = check(port, { intervalMs: 60_000 });

    await waitFor(() => expect(ends).toEqual([true]));
    expect(health.state).toBe('up');
  });

  it('goes to the service itself under Bun, past a proxy named in the environment', async () => {
    const { port, requests } = await serveStatus(() => 200);
    let proxied = 0;
    const proxy = await listen(createServer((socket) => {
      proxied += 1;
      socket.destroy();
    }));
    const proxyUrl = `http://localhost:${proxy}`;
    const script = `
      const { Health, startChecks } = await import(${JSON.stringify(new URL('../monitor/health.ts', import.meta.url).href)});
      const health = new Health();
      const endChecks = startChecks(health, { port: ${port} });
      while (health.lastResult === null) await Bun.sleep(5);
      endChecks();
      console.log(health.state);
    `;

    const { stdout } = await promisify(execFile)('bun', ['-e', script], {
      env: { ...process.env, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: '', no_proxy: '' },
    });

    expect(stdout.trim()).toBe('up');
    expect(requests).toHaveLength(1);
    expect(proxied).toBe(0);
  });
});

describe('the check loop', () => {
  it('follows a service from starting to up, to unhealthy and back', async () => {
    let status = 503;
    const { port } = await serveStatus(() => status);
    const { health } = check(port);

    await waitFor(() => expect(health.failedChecks).toBeGreaterThan(1));
    expect(health.state).toBe('starting');

    status = 200;
    await waitFor(() => expect(health.state).toBe('up'));
    const { readySeconds } = health;

    status = 503;
    await waitFor(() => expect(health.state).toBe('unhealthy'));

    status = 200;
    await waitFor(() => expect(health.state).toBe('up'));
    expect(health.readySeconds).toBe(readySeconds);
  });

  it('never has two checks open, however slow the answers', async () => {
    let open = 0;
    let most = 0;
    const port = await serve((_request, response) => {
      open += 1;
      most = Math.max(most, open);
      setTimeout(() => {
        open -= 1;
        response.writeHead(200).end();
      }, 40);
    });
    const { health } = check(port, { startingIntervalMs: 1, intervalMs: 1 });

    await waitFor(() => expect(health.passedChecks).toBeGreaterThan(4));

    expect(most).toBe(1);
  });

  it('asks every second while starting, then every 15 seconds, without options', async () => {
    const clock = holdClock();
    const answers = [503, 200, 503, 200];
    const { port, requests } = await serveStatus(() => answers[requests.length - 1] ?? 200);
    const health = new Health();
    cleanups.push(startChecks(health, { port }));
    const recorded = () => health.passedChecks + health.failedChecks;
    /** Expects the next check `ms` after the last one, and not a millisecond sooner. */
    const expectNextAfter = async (ms: number): Promise<void> => {
      const count = recorded();
      await until(() => clock.timers === 1);
      await clock.advance(ms - 1);
      expect(requests).toHaveLength(count);
      await clock.advance(1);
      await until(() => recorded() === count + 1);
    };

    await until(() => recorded() === 1);
    expect(health.state).toBe('starting');
    await expectNextAfter(1000);
    expect(health.state).toBe('up');
    await expectNextAfter(15_000);
    expect(health.state).toBe('unhealthy');
    await expectNextAfter(15_000);
    expect(health.state).toBe('up');
  });

  it('counts the interval from the start of a check, not from its answer', async () => {
    const clock = holdClock();
    const answers: (() => void)[] = [];
    const port = await serve((_request, response) => {
      answers.push(() => response.writeHead(503).end());
    });
    const health = new Health();
    cleanups.push(startChecks(health, { port }));
    await until(() => answers.length === 1);

    await clock.advance(400);
    answers[0]?.();
    await until(() => health.failedChecks === 1 && clock.timers === 1);
    await clock.advance(600);

    await until(() => answers.length === 2);
  });

  it('gives an answer 5 seconds, without options', async () => {
    const clock = holdClock();
    let asked = false;
    const port = await serve(() => {
      asked = true;
    });
    const health = new Health();
    cleanups.push(startChecks(health, { port }));

    await until(() => asked);
    await clock.advance(4999);
    expect(health.failedChecks).toBe(0);
    await clock.advance(1);
    await until(() => health.failedChecks === 1);
  });

  it('records no answer that comes once stopping, and asks no more', async () => {
    let asked = 0;
    const port = await serve((_request, response) => {
      asked += 1;
      setTimeout(() => response.writeHead(200).end(), 50);
    });
    const { health } = check(port);
    await waitFor(() => expect(asked).toBe(1));

    health.stop();
    await sleep(150);

    expect(health.state).toBe('stopping');
    expect(health.lastResult).toBeNull();
    expect(asked).toBe(1);
  });

  it('ends an open check and records nothing of it', async () => {
    let asked = 0;
    let dropped = 0;
    const port = await serve((_request, response) => {
      asked += 1;
      response.on('close', () => {
        dropped += 1;
      });
    });
    const { health, endChecks } = check(port);
    await waitFor(() => expect(asked).toBe(1));

    endChecks();
    await waitFor(() => expect(dropped).toBe(1));
    await sleep(50);

    expect(asked).toBe(1);
    expect(health.lastResult).toBeNull();
    expect(health.state).toBe('starting');
  });

  it('leaves no timer behind once ended', async () => {
    const clock = holdClock();
    const { port } = await serveStatus(() => 200);
    const health = new Health();
    const endChecks = startChecks(health, { port });
    await until(() => health.state === 'up' && clock.timers === 1);

    endChecks();

    expect(clock.timers).toBe(0);
  });
});
