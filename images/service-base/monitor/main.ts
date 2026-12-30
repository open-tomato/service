import { resolve } from 'node:path';
import process from 'node:process';

import { exitWritten } from './exit.js';
import { SettingsError } from './settings.js';
import { supervise } from './supervisor.js';

const [path = '', role] = process.argv.slice(2);
const folder = resolve(path);
const { stdout, stderr } = process;

try {
  // The monitor runs in a folder of its own, so the `PWD` it inherits is not the service's.
  const env = { ...process.env, PWD: folder };
  await exitWritten(await supervise(role, { folder, env, stdout, stderr }));
} catch (error) {
  if (!(error instanceof SettingsError)) throw error;
  await exitWritten(1, error.message);
}
