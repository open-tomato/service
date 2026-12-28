import type { Logger } from '@open-tomato/service';
import type { Server } from 'node:http';

import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { createDependency } from '@open-tomato/service';
import { describe, expect, it, vi } from 'vitest';

import { createService } from '../src/create-service.js';
import { gracefulStop } from '../src/shutdown.js';

// Tests run in test mode — no process.exit, ephemeral port
process.env.NODE_ENV = 'test';

// ---------------------------------------------------------------------------
// Shutdown integration
// ---------------------------------------------------------------------------

describe('shutdown — stop() behaviour', () => {
  it('stop() calls dep.stop() in reverse order relative to the dependencies array', async () => {
    const stopOrder: string[] = [];

    const dep1 = createDependency({
      name: 'dep-1',
      async onStop() {
        stopOrder.push('dep-1');
      },
    });
    const dep2 = createDependency({
      name: 'dep-2',
      async onStop() {
        stopOrder.push('dep-2');
      },
    });

    const handle = await createService({
      serviceId: 'test-svc',
      dependencies: [dep1, dep2],
      register() {},
    });

    await handle.stop();

    // dep2 was registered second → stops first (reverse order)
    expect(stopOrder).toEqual(['dep-2', 'dep-1']);
  });

  it('stop() completes even if one dep.stop() throws (error is logged, not re-thrown)', async () => {
    const stopOrder: string[] = [];

    const dep1 = createDependency({
      name: 'dep-1',
      async onStop() {
        stopOrder.push('dep-1');
        throw new Error('dep-1 stop failed');
      },
    });
    const dep2 = createDependency({
      name: 'dep-2',
      async onStop() {
        stopOrder.push('dep-2');
      },
    });

    const handle = await createService({
      serviceId: 'test-svc',
      dependencies: [dep1, dep2],
      register() {},
    });

    // stop() must not throw even though dep-1.stop() rejects
    await expect(handle.stop()).resolves.toBeUndefined();

    // Both deps attempted a stop (dep2 first due to reverse order, then dep1)
    expect(stopOrder).toContain('dep-1');
    expect(stopOrder).toContain('dep-2');
  });
});

// ---------------------------------------------------------------------------
// Drain timeout
// ---------------------------------------------------------------------------

describe('gracefulStop — drain timeout', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;

  /** A server whose close() finishes only when every connection is closed. */
  function serverWithOpenConnection(closesAtOnce: boolean) {
    let onClosed: (() => void) | undefined;
    const closeAllConnections = vi.fn(() => onClosed?.());
    const server = {
      close: (callback: () => void) => {
        onClosed = callback;
        if (closesAtOnce) callback();
      },
      closeAllConnections,
    } as unknown as Server;
    return { server, closeAllConnections };
  }

  it('forces open connections closed once the drain timeout passes', async () => {
    const { server, closeAllConnections } = serverWithOpenConnection(false);

    await gracefulStop(server, [], logger, 20);

    expect(closeAllConnections).toHaveBeenCalledTimes(1);
  }, 1_000);

  it('leaves connections alone when the server drains in time', async () => {
    const { server, closeAllConnections } = serverWithOpenConnection(true);

    await gracefulStop(server, [], logger, 20);
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(closeAllConnections).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Exit codes — a child process, since test mode suppresses process.exit
// ---------------------------------------------------------------------------

/** One record the child's stub logger wrote, with what `err` was when it got there. */
interface ChildRecord {
  level: string;
  message: string;
  signal?: string;
  dep?: string;
  err?: { isError: boolean; name?: string; message?: string; stack?: string };
}

/**
 * Node strips TypeScript types by default from 22.18 on. An older Node 22, which the engines range
 * allows, needs the flag to load `shutdown.ts`; Bun reports no `false` and runs it as is.
 */
const STRIP_TYPES_FLAGS = process.features.typescript === false
  ? ['--experimental-strip-types']
  : [];

/**
 * Runs `registerShutdown` over a listening server in a child process with
 * `NODE_ENV` unset, then runs `trigger` in it.
 *
 * @param trigger - The statement that ends the child, run once it listens.
 * @param stop - The body of the one dependency's `stop()`.
 * @returns The child's exit code, the signal that killed it, if any, and its log records.
 */
function runChild(trigger: string, stop = '') {
  const script = `
    import { writeSync } from 'node:fs';
    import http from 'node:http';
    import { registerShutdown } from ${JSON.stringify(new URL('../src/shutdown.ts', import.meta.url).href)};

    const log = level => (fields, text) => {
      const { err, ...rest } = typeof fields === 'string' ? {} : fields;
      const seen = err === undefined
        ? undefined
        : { isError: err instanceof Error, name: err.name, message: err.message, stack: err.stack };
      const message = typeof fields === 'string' ? fields : text;
      writeSync(1, JSON.stringify({ level, message, ...rest, err: seen }) + '\\n');
    };
    const logger = { info: log('info'), warn: log('warn'), error: log('error') };
    const dependency = { name: 'dep-1', async stop() { ${stop} } };
    const server = http.createServer().listen(0, () => {
      registerShutdown(server, [dependency], logger, 100);
      setTimeout(() => { ${trigger} }, 10);
    });
  `;
  const env = { ...process.env };
  delete env['NODE_ENV'];
  const { status, signal, stdout } = spawnSync(
    process.execPath,
    [...STRIP_TYPES_FLAGS, '--input-type=module', '-e', script],
    { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 4_000 },
  );
  const records = stdout.split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as ChildRecord);
  return { status, signal, records };
}

describe('registerShutdown — exit codes', () => {
  const CRASH = 'throw new TypeError(\'boom\');';

  it('logs an uncaught exception with the error itself and exits 1 after the drain', () => {
    const { status, records } = runChild(CRASH);

    const errors = records.filter(record => record.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe('uncaught exception — shutting down');
    expect(errors[0]?.err).toMatchObject({ isError: true, name: 'TypeError', message: 'boom' });
    expect(errors[0]?.err?.stack).toMatch(/TypeError: boom[\s\S]*\n\s+at /);
    // The drain ran to its end before the exit.
    expect(records.at(-1)).toMatchObject({ message: 'dependency stopped', dep: 'dep-1' });
    expect(status).toBe(1);
  });

  it('exits 1 after a crash even when a dependency fails to stop during the drain', () => {
    const { status, records } = runChild(CRASH, 'throw new Error(\'dep-1 stop failed\');');

    expect(records.at(-1)).toMatchObject({ level: 'error', message: 'dependency stop failed', dep: 'dep-1' });
    expect(status).toBe(1);
  });

  it('exits 0 after the drain on SIGTERM', () => {
    const { status, signal, records } = runChild('process.kill(process.pid, \'SIGTERM\');');

    expect(records.filter(record => record.level === 'error')).toEqual([]);
    expect(records[0]).toMatchObject({ message: 'shutdown initiated', signal: 'SIGTERM' });
    expect(records.at(-1)).toMatchObject({ message: 'dependency stopped', dep: 'dep-1' });
    // A null signal: the handler exited, the signal's default action did not kill it.
    expect(signal).toBeNull();
    expect(status).toBe(0);
  });
});
