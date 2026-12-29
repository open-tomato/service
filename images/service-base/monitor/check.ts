import process from 'node:process';

import { exitWritten } from './exit.js';
import { ask } from './health.js';
import { readMonitorPort, SettingsError } from './settings.js';

/** Less than the 5 seconds after which Docker gives a health check up, so that the reason is printed. */
const TIMEOUT_MS = 4000;

try {
  const port = readMonitorPort(process.env);
  const { status, error } = await ask({ port, path: '/health', timeoutMs: TIMEOUT_MS });
  if (status === 200) await exitWritten(0);
  await exitWritten(1, status === null
    ? `the monitor gave no answer on port ${port}: ${error}`
    : `the monitor answered ${status} on port ${port}`);
} catch (error) {
  if (!(error instanceof SettingsError)) throw error;
  await exitWritten(1, error.message);
}
