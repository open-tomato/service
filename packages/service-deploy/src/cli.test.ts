import { readFileSync } from 'node:fs';

import { afterEach, expect, it, vi } from 'vitest';

const { argv, exitCode } = process;

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});

it('opens with the line that has Node run it', () => {
  const source = readFileSync(new URL('./cli.ts', import.meta.url), 'utf8');
  expect(source.split('\n')[0]).toBe('#!/usr/bin/env node');
});

it('hands over the arguments after the script and exits with the answer', async () => {
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  process.argv = ['node', 'service-deploy', 'ship'];

  await import('./cli.js');
  expect(written.join('')).toContain('unknown command "ship"');
  expect(process.exitCode).toBe(2);
});
