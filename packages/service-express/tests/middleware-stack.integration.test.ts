/**
 * Integration tests of one `createService` app with the default middleware stack: what building it
 * warns about, and how it answers and reports a route that throws after and before the response starts.
 */
import type { ServiceHandle } from '../src/types.js';

import { setImmediate as nextTurn } from 'node:timers/promises';

import { NotFoundError, toErrorResponse } from '@open-tomato/service';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createService } from '../src/create-service.js';

import { restoreEnv, stubEnv } from './stub-env.js';
import { waitFor } from './wait-for.js';

process.env.NODE_ENV = 'test';

const SERVICE_ID = 'middleware-stack-test';
const CONTROL_CODE = 'FAKE_CONTROL_WARNING';
/** The closing record's message when the response ended. */
const CLOSING = 'request completed';
/** The closing record's message when the connection closed before the response ended. */
const CLOSING_CUT = 'request aborted';

type Entry = { [key: string]: unknown; msg?: string };

describe('createService — default middleware stack (integration)', () => {
  let handle: ServiceHandle | undefined;
  const records: Entry[] = [];
  const warningCodes: (string | undefined)[] = [];
  const late = new TypeError('thrown after the response started');
  const early = new NotFoundError('no such order');

  // One app for the file. Node reports a deprecation code once per process, so
  // this must stay the file's only build of the middleware.
  beforeAll(async () => {
    stubEnv('LOG_FORMAT', 'json');
    // In place before the logger is made, so pino writes through it.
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

    const onWarning = (warning: Error & { code?: string }): void => {
      warningCodes.push(warning.code);
    };
    process.on('warning', onWarning);
    try {
      handle = await createService({
        serviceId: SERVICE_ID,
        register(app) {
          app.get('/stream', (_req, res) => {
            res.write('partial');
            throw late;
          });
          app.get('/missing', () => {
            throw early;
          });
        },
      });
      // The control: a warning raised after the build, which the listener must hear.
      process.emitWarning('control warning', { code: CONTROL_CODE });
      await nextTurn();
    } finally {
      process.off('warning', onWarning);
    }
  });

  beforeEach(() => {
    records.length = 0;
  });

  afterAll(async () => {
    await handle?.stop();
    vi.restoreAllMocks();
    restoreEnv();
  });

  /** The records of the one request made, once its closing one is in. */
  async function requestRecords(closing: string): Promise<Entry[]> {
    await waitFor(() => {
      expect(records.some((record) => record.msg === closing)).toBe(true);
    });
    return [...records];
  }

  it('emits no deprecated default export warning while it is built', () => {
    expect(warningCodes).toContain(CONTROL_CODE);
    expect(warningCodes).not.toContain('WRN_ERL_DEPRECATED_DEFAULT_EXPORT');
  });

  it('logs one report for a route that throws after res.write', async () => {
    // Express closes the connection, so the client sees no complete response.
    await expect(Promise.resolve(request(handle!.app).get('/stream'))).rejects.toMatchObject({ code: 'ECONNRESET' });
    const written = await requestRecords(CLOSING_CUT);

    const reports = written.filter((record) => 'err' in record);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      service: SERVICE_ID,
      status: 500,
      code: 'INTERNAL_ERROR',
      err: { type: 'TypeError', message: late.message },
    });
  });

  it('answers a route that throws before the response starts with the formatted error body', async () => {
    const res = await request(handle!.app).get('/missing');
    const written = await requestRecords(CLOSING);

    const formatted = toErrorResponse(early);
    expect(res.status).toBe(formatted.status);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual(formatted.body);
    expect(written.filter((record) => 'err' in record)).toHaveLength(1);
  });
});
