/**
 * Integration tests of the request trail through `createService`: the entry record's header filter,
 * the control plane's trail, and the lines the records draw through `terminal`.
 */
import type { ServiceHandle } from '../src/types.js';
import type { Logger } from '@open-tomato/service';

import { terminal } from '@open-tomato/service-logger';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createService } from '../src/create-service.js';

import { restoreEnv, stubEnv } from './stub-env.js';
import { waitFor } from './wait-for.js';

process.env.NODE_ENV = 'test';

const SERVICE_ID = 'trail-test';
const CONTROL_TOKEN = 'fake-control-abcd';
const CLOSING = 'request completed';
const ENTRY_ORDER = 'GET /orders/o-1 received';
const ENTRY_STATUS = 'GET /_control/status received';
const ELAPSED_TAIL = /\+\d+ms$/;

type Entry = { [key: string]: unknown; msg?: string; headers?: Record<string, unknown> };

describe('createService — request trail (integration)', () => {
  let handle: ServiceHandle | undefined;
  let records: Entry[];

  beforeEach(() => {
    stubEnv('LOG_FORMAT', 'json');
    records = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      for (const line of String(chunk).split('\n')) {
        if (line.length === 0) continue;
        try {
          records.push(JSON.parse(line) as Entry);
        } catch {
          // not a record
        }
      }
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(async () => {
    if (handle) {
      await handle.stop();
      handle = undefined;
    }
    vi.restoreAllMocks();
    restoreEnv();
  });

  /** The records of the request once its closing one is in. */
  async function written(): Promise<Entry[]> {
    await waitFor(() => {
      expect(records.some((record) => record.msg === CLOSING)).toBe(true);
    });
    return [...records];
  }

  function entryOf(all: Entry[], message: string): Entry {
    const entry = all.find((record) => record.msg === message);
    expect(entry).toBeDefined();
    return entry!;
  }

  describe('the entry record header filter', () => {
    it('drops a header that deny names even when allow names it too', async () => {
      handle = await createService({
        serviceId: SERVICE_ID,
        requestLog: { headers: { allow: ['x-note', 'x-internal'], deny: ['x-internal'] } },
        register() {},
      });
      records.length = 0;

      await request(handle.app).get('/orders/o-1')
        .set('x-note', 'plain')
        .set('x-internal', 'hidden');
      const entry = entryOf(await written(), ENTRY_ORDER);

      expect(entry.headers).not.toHaveProperty('x-internal');
      expect(entry.headers).toHaveProperty('x-note', 'plain');
    });

    it('keeps an x-orders-tenant header on the entry record when prefixes names x-orders-', async () => {
      handle = await createService({
        serviceId: SERVICE_ID,
        requestLog: { headers: { prefixes: ['x-orders-'] } },
        register() {},
      });
      records.length = 0;

      await request(handle.app).get('/orders/o-1')
        .set('x-orders-tenant', 'acme')
        .set('x-other-tenant', 'other');
      const entry = entryOf(await written(), ENTRY_ORDER);

      expect(entry.headers).toHaveProperty('x-orders-tenant', 'acme');
      expect(entry.headers).not.toHaveProperty('x-other-tenant');
    });
  });

  describe('the control plane', () => {
    it('writes an entry record and a closing record for /_control/status with the token', async () => {
      handle = await createService({
        serviceId: SERVICE_ID,
        control: { enabled: true, secret: CONTROL_TOKEN },
        register() {},
      });
      records.length = 0;

      const res = await request(handle.app).get('/_control/status')
        .set('x-control-token', CONTROL_TOKEN);
      const all = await written();

      expect(res.status).toBe(200);
      expect(all.filter((record) => record.msg === ENTRY_STATUS)).toHaveLength(1);
      const closing = all.filter((record) => record.msg === CLOSING);
      expect(closing).toHaveLength(1);
      expect(closing[0]?.res).toEqual({ statusCode: 200 });
      expect(closing[0]?.traceId).toBe(entryOf(all, ENTRY_STATUS).traceId);
    });
  });

  describe('drawn through terminal', () => {
    let lines: string[];

    beforeEach(async () => {
      stubEnv('NO_COLOR', '1');
      handle = await createService({
        serviceId: SERVICE_ID,
        register(app) {
          app.get('/orders/:id', (req, res) => {
            (req.log as unknown as Logger).info('order looked up');
            res.status(404).json({ error: 'not found' });
          });
        },
      });
      records.length = 0;
      const res = await request(handle.app).get('/orders/o-1');
      expect(res.status).toBe(404);
      lines = (await written()).map((record) => terminal(`${JSON.stringify(record)}\n`).trimEnd());
    });

    it('draws the entry line with no +<n>ms', () => {
      const line = lines.find((text) => text.includes(ENTRY_ORDER));

      expect(line).toBeDefined();
      expect(line).not.toMatch(/\+\d+ms/);
      expect(line).toContain(ENTRY_ORDER);
    });

    it('ends a line the route wrote through req.log in +<n>ms', () => {
      const line = lines.find((text) => text.includes('order looked up'));

      expect(line).toBeDefined();
      expect(line).toMatch(ELAPSED_TAIL);
    });

    it('draws the closing line as request completed followed by GET /orders/o-1 → 404 <n>ms', () => {
      const line = lines.find((text) => text.includes(CLOSING));

      expect(line).toBeDefined();
      expect(line).toMatch(/ request completed {2}.*GET \/orders\/o-1 → 404 \d+ms$/);
    });
  });
});
