import { setTimeout as sleep } from 'node:timers/promises';

const INTERVAL_MS = 20;
const TIMEOUT_MS = 1000;

/**
 * Runs `assertion` until it stops throwing, trying again every 20 ms. Once
 * 1000 ms have passed, the error of the last attempt is rethrown.
 */
export async function waitFor(assertion: () => void | Promise<void>): Promise<void> {
  const deadline = performance.now() + TIMEOUT_MS;
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (performance.now() >= deadline) throw error;
    }
    await sleep(INTERVAL_MS);
  }
}
