import { describe, expect, it } from 'vitest';

import { parseListing } from './app-folder.js';

const FOLDER = '/srv/apps/orders';

function line(mode: string, name: string, owner = 'deploy'): string {
  return `${mode}    ? ${owner.padEnd(8)} ${owner.padEnd(8)}     4096 Dec 28 03:25 ${FOLDER}/${name}`;
}

describe('parseListing', () => {
  it('reads the mode and owner of each entry and skips every other line', () => {
    const stdout = [
      `sftp> ls -lan ${FOLDER}`,
      line('drwxr-xr-x', '.'),
      line('drwxr-xr-x', '..', 'root'),
      line('-rw-------', '.env'),
      line('drwxr-xr-x', 'data', '1000'),
      '',
    ].join('\n');

    expect([...parseListing(`Welcome to the host\n${stdout}`, FOLDER)]).toEqual([
      ['.', { mode: 'drwxr-xr-x', owner: 'deploy' }],
      ['..', { mode: 'drwxr-xr-x', owner: 'root' }],
      ['.env', { mode: '-rw-------', owner: 'deploy' }],
      ['data', { mode: 'drwxr-xr-x', owner: '1000' }],
    ]);
  });

  it('keeps the spaces of a name, a link count, a wide owner and an older date', () => {
    const stdout = `-rw-r--r--    1 a-long-owner-name 1000 0 Apr 20  2025 ${FOLDER}/a  file \n`;

    expect([...parseListing(stdout, FOLDER)]).toEqual([['a  file ', { mode: '-rw-r--r--', owner: 'a-long-owner-name' }]]);
  });

  it('reads a relative folder, and no entry of another one', () => {
    const stdout = ['apps/orders', 'my/apps/orders'].map((folder) => `-rw-r--r--    ? 1000 1000 0 Dec 28 03:25 ${folder}/.env\n`);

    expect(parseListing(stdout[0]!, 'apps/orders').has('.env')).toBe(true);
    expect(parseListing(stdout[1]!, 'apps/orders').size).toBe(0);
  });
});
