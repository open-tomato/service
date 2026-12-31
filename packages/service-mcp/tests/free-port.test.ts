import type { AddressInfo, Server } from 'node:net';

import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { freePort } from './free-port.js';

const open: Server[] = [];

/** Listens on `port`, `0` for one of the system's choice, until the test ends. */
async function hold(port: number): Promise<number> {
  const server = createServer();
  open.push(server);
  server.listen(port);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** Names `port` first, and a random port from then on. */
function startingWith(port: number): () => number {
  const first = [port];
  return () => first.pop() ?? randomInt(20_000, 32_700);
}

afterEach(async () => {
  await Promise.all(open.splice(0).map(async (server) => {
    if (!server.listening) return;
    server.close();
    await once(server, 'close');
  }));
});

describe('freePort', () => {
  it('gives a port that a server can listen on', async () => {
    const port = await freePort();

    await expect(hold(port)).resolves.toBe(port);
  });

  it('gives ports below every port the system hands out, so no other test is given one', async () => {
    const given = await Promise.all(Array.from({ length: 20 }, () => freePort()));
    const system = await Promise.all(Array.from({ length: 20 }, () => hold(0)));

    // 20 above the highest is as far as a port fallback goes.
    expect(Math.max(...given) + 20).toBeLessThan(Math.min(...system));
  });

  it('passes over a port that is taken', async () => {
    // One that freePort has not given, so only the look at the port itself can tell.
    const taken = await hold(0);

    await expect(freePort(startingWith(taken))).resolves.not.toBe(taken);
  });

  it('gives no port twice, though the first is free again', async () => {
    const first = await freePort();

    await expect(freePort(startingWith(first))).resolves.not.toBe(first);
  });

  it('gives up with an error when every port it tries is taken', async () => {
    const taken = await hold(0);

    await expect(freePort(() => taken)).rejects.toThrow(/no free port/);
  });
});
