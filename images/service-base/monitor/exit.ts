import type { Writable } from 'node:stream';

import process from 'node:process';

/** Ends a stream, and resolves once all that was written to it is out. */
function finish(stream: Writable): Promise<void> {
  return new Promise((resolve) => {
    stream.end(() => resolve());
  });
}

/**
 * Ends the process once everything written to its stdout and stderr is out.
 *
 * @param code - The code to exit with.
 * @param message - A last line for stderr, without its newline.
 * @returns Never: the process is gone by then.
 */
export async function exitWritten(code: number, message?: string): Promise<never> {
  const { stdout, stderr } = process;
  if (message !== undefined) stderr.write(`${message}\n`);
  await Promise.all([finish(stdout), finish(stderr)]);
  return process.exit(code);
}
