import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';

/**
 * The ports to pick from. A system hands out the ones above by itself, from
 * 32768 on Linux and 49152 on macOS, to every server that listens on `0` and
 * to every outgoing connection. The highest leaves room for a port fallback,
 * which tries the 20 ports after it.
 */
const LOWEST_PORT = 20_000;
const HIGHEST_PORT = 32_700;

/** How many ports a pick tries before it gives up. */
const MAX_TRIES = 50;

/** The ports given so far, none of which is given again. */
const given = new Set<number>();

/** Whether a server can listen on `port` now. */
async function canListen(port: number): Promise<boolean> {
  const server = createServer();
  try {
    server.listen(port);
    await once(server, 'listening');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return false;
    throw error;
  }
  server.close();
  await once(server, 'close');
  return true;
}

/**
 * A port nothing listens on, for a test that needs its number before anything
 * listens there. The system does not hand it out by itself in between, as it
 * can with a port it chose. Only a pick in another test file can name the same
 * one, which is a chance of one in thousands.
 *
 * @param pick - Names the next port to try; a random one of the range by default.
 * @throws {Error} When every port it tries is taken or already given.
 */
export async function freePort(pick = (): number => randomInt(LOWEST_PORT, HIGHEST_PORT + 1)): Promise<number> {
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const port = pick();
    if (!given.has(port) && await canListen(port)) {
      given.add(port);
      return port;
    }
  }
  throw new Error(`no free port in ${MAX_TRIES} tries`);
}
