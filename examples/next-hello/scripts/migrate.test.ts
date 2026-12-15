import type { ApplyMigrations } from './migrate.js';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { ConfigError } from '../src/config.js';
import { greetings } from '../src/db/schema.js';
import { createServiceLogger } from '../src/service/logger.js';

import { faultCode, MIGRATIONS_FOLDER, readDatabaseUrl, runMigrate, UNKNOWN_FAULT } from './migrate.js';

const DATABASE_URL = 'postgres://fake-user:fake-password-abcd@example.com:5432/hello';

function captureLogger(): { logger: ReturnType<typeof createServiceLogger>; records: () => Record<string, unknown>[] } {
  const lines: string[] = [];
  const logger = createServiceLogger({ stream: { write: (line: string) => lines.push(line) }, level: 'debug' });
  return { logger, records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe('readDatabaseUrl', () => {
  it('returns a postgres URL', () => {
    expect(readDatabaseUrl({ DATABASE_URL })).toBe(DATABASE_URL);
  });

  it('names the key, never the value, when it is missing or not postgres', () => {
    expect(() => readDatabaseUrl({})).toThrow(ConfigError);
    const bad = 'mysql://fake-user:fake-password-abcd@example.com/hello';
    expect(() => readDatabaseUrl({ DATABASE_URL: bad })).toThrow('invalid env: DATABASE_URL');
  });
});

describe('faultCode', () => {
  it('reads the driver code on the error itself', () => {
    expect(faultCode(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }))).toBe('ECONNREFUSED');
  });

  it('follows the cause of a wrapping error that has no code', () => {
    const driver = Object.assign(new Error('password authentication failed'), { code: '28P01' });
    expect(faultCode(new Error('Failed query', { cause: driver }))).toBe('28P01');
  });

  it('answers unknown for a codeless error, a non-object and a cause cycle', () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;

    expect(faultCode(new Error('no code'))).toBe(UNKNOWN_FAULT);
    expect(faultCode('a string')).toBe(UNKNOWN_FAULT);
    expect(faultCode({ code: '' })).toBe(UNKNOWN_FAULT);
    expect(faultCode(cyclic)).toBe(UNKNOWN_FAULT);
  });
});

describe('runMigrate', () => {
  it('applies the migrations folder with the URL and exits 0', async () => {
    const { logger, records } = captureLogger();
    const apply = vi.fn<ApplyMigrations>(async () => {});

    const code = await runMigrate({ env: { DATABASE_URL }, logger, apply });

    expect(code).toBe(0);
    expect(apply).toHaveBeenCalledOnce();
    expect(apply.mock.calls[0]?.slice(0, 2)).toEqual([DATABASE_URL, MIGRATIONS_FOLDER]);
    expect(records().map((record) => record['msg'])).toEqual(['migrations applied']);
  });

  it('logs a failure by its fault code alone and exits 1', async () => {
    const { logger, records } = captureLogger();
    const driver = Object.assign(new Error(`connect ECONNREFUSED ${DATABASE_URL}`), { code: 'ECONNREFUSED' });
    const apply = vi.fn<ApplyMigrations>(async () => {
      throw new Error('Failed query', { cause: driver });
    });

    const code = await runMigrate({ env: { DATABASE_URL }, logger, apply });

    expect(code).toBe(1);
    expect(records()).toEqual([expect.objectContaining({ level: 50, code: 'ECONNREFUSED', msg: 'migrations failed' })]);
    expect(JSON.stringify(records())).not.toContain('example.com');
  });

  it('refuses a bad env by key, without connecting, and exits 1', async () => {
    const { logger, records } = captureLogger();
    const apply = vi.fn<ApplyMigrations>(async () => {});

    const code = await runMigrate({ env: { DATABASE_URL: 'not a url' }, logger, apply });

    expect(code).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(records()).toEqual([expect.objectContaining({ keys: ['DATABASE_URL'], msg: 'invalid env: DATABASE_URL' })]);
  });
});

describe('the drizzle output', () => {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };

  it('holds one migration, which creates the greetings table and seeds one row', () => {
    expect(journal.entries.map((entry) => entry.tag)).toEqual(['0000_greetings']);
    const sql = readFileSync(join(MIGRATIONS_FOLDER, '0000_greetings.sql'), 'utf8');

    expect(sql).toContain('CREATE TABLE "greetings"');
    expect(sql.match(/INSERT INTO "greetings"/g)).toHaveLength(1);
  });

  it('matches the schema the routes read', () => {
    const table = getTableConfig(greetings);

    expect(table.name).toBe('greetings');
    expect(table.columns.map((column) => column.name)).toEqual(['id', 'message']);
  });
});
