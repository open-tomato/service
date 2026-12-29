import type { ResolvedServiceConfig } from './schema.js';
import type { Logger } from '@open-tomato/service';
import type { Logger as PinoLogger } from 'pino';

import { Writable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';

import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { applyMiddleware, REQUEST_ID_HEADER } from './middleware.js';

const SERVICE_ID = 'middleware-test';
const TOKEN = 'fake-token-abcd';
const COOKIE = 'fake-cookie-abcd';
const API_KEY = 'fake-key-abcd';
const INTERNAL = 'fake-internal-abcd';
const USER_AGENT = 'fake-agent/1.0';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Captured {
  logger: Logger
  lines: string[]
  records: () => Record<string, unknown>[]
}

/** A real pino logger bound like the service logger, writing into memory. */
function captureLogger(): Captured {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  const logger = pino({ level: 'debug', base: { service: SERVICE_ID } }, stream) as unknown as Logger;
  return {
    logger,
    lines,
    records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function buildApp(logger: Logger, config: Partial<ResolvedServiceConfig> = {}): express.Express {
  const app = express();
  applyMiddleware(app, { serviceId: SERVICE_ID, ...config } as ResolvedServiceConfig, logger);
  app.get('/', (req, res) => {
    req.log.info({ marker: 'route' }, 'in route');
    res.json({ ok: true });
  });
  app.get('/fails', (_req, res) => {
    res.status(500).json({ error: 'failed' });
  });
  app.get('/throws', () => {
    throw new Error('route threw');
  });
  app.post('/echo', (req, res) => {
    res.json(req.body as unknown);
  });
  app.get(['/orders', '/orders/:id'], (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/bindings', (req, res) => {
    res.json(req.log.bindings());
  });
  return app;
}

function routeRecord(records: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return records.find((r) => r['marker'] === 'route');
}

function completedRecord(records: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return records.find((r) => r['msg'] === 'request completed');
}

function entryRecord(records: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return records.find((r) => typeof r['msg'] === 'string' && r['msg'].endsWith(' received'));
}

function ofTrace(records: Record<string, unknown>[], traceId: string): Record<string, unknown>[] {
  return records.filter((r) => r['traceId'] === traceId);
}

// Stays the first block of the file: Node reports a deprecation code once per
// process, so after an earlier build this case would pass whatever the source does.
describe('applyMiddleware — deprecation warnings', () => {
  it('builds the default rate limiter without the default-export deprecation warning', async () => {
    const codes: unknown[] = [];
    const onWarning = (warning: Error & { code?: string }): void => {
      codes.push(warning.code);
    };
    process.on('warning', onWarning);
    try {
      buildApp(captureLogger().logger);
      // The control: a warning raised after the build, which the listener must hear.
      process.emitWarning('control warning', { code: 'FAKE_CONTROL_WARNING' });
      await nextTurn();
    } finally {
      process.off('warning', onWarning);
    }

    expect(codes).toContain('FAKE_CONTROL_WARNING');
    expect(codes).not.toContain('WRN_ERL_DEPRECATED_DEFAULT_EXPORT');
  });
});

describe('applyMiddleware — request logging', () => {
  let captured: Captured;

  beforeEach(() => {
    captured = captureLogger();
  });

  it('writes request logs through the logger it is given', async () => {
    await request(buildApp(captured.logger)).get('/');

    const completed = completedRecord(captured.records());
    expect(completed).toBeDefined();
    expect(completed?.['service']).toBe(SERVICE_ID);
  });

  it('takes the request id from x-request-id, binds it as traceId and answers with it', async () => {
    const res = await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, 'trace-abc');

    expect(res.headers[REQUEST_ID_HEADER]).toBe('trace-abc');
    const records = captured.records();
    expect(routeRecord(records)?.['traceId']).toBe('trace-abc');
    expect(completedRecord(records)?.['traceId']).toBe('trace-abc');
  });

  it('makes a new UUID when x-request-id is absent, and answers and logs that one', async () => {
    const res = await request(buildApp(captured.logger)).get('/');

    const id = res.headers[REQUEST_ID_HEADER] as string | undefined;
    expect(id).toMatch(UUID);
    expect(routeRecord(captured.records())?.['traceId']).toBe(id);
  });

  it('makes a new UUID when x-request-id is empty', async () => {
    const res = await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, '');

    expect(res.headers[REQUEST_ID_HEADER]).toMatch(UUID);
  });

  it.each([
    ['holds a space', 'trace abc'],
    ['is 65 characters long', 'a'.repeat(65)],
  ])('replaces an x-request-id that %s with a UUID the response echoes', async (_case, given) => {
    const res = await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, given);

    const id = res.headers[REQUEST_ID_HEADER] as string | undefined;
    expect(id).toMatch(UUID);
    expect(id).not.toBe(given);
    const records = captured.records();
    expect(routeRecord(records)?.['traceId']).toBe(id);
    expect(completedRecord(records)?.['traceId']).toBe(id);
  });

  it('keeps a 64-character x-request-id, the control for the 65-character case', async () => {
    const given = 'a'.repeat(64);
    const res = await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, given);

    expect(res.headers[REQUEST_ID_HEADER]).toBe(given);
  });

  it('binds traceId on req.log, so a crumb carries no req', async () => {
    const res = await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, 'trace-abc');

    expect(res.status).toBe(200);
    const crumb = routeRecord(captured.records());
    expect(crumb).toMatchObject({ traceId: 'trace-abc', msg: 'in route' });
    expect(crumb).not.toHaveProperty('req');
    expect(crumb).not.toHaveProperty('res');
  });

  it('writes req, res and responseTime on the request completed record, with traceId once', async () => {
    await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, 'trace-abc');

    const completed = completedRecord(captured.records());
    expect(completed).toMatchObject({ traceId: 'trace-abc', req: { method: 'GET', url: '/' }, res: { statusCode: 200 } });
    expect(typeof completed?.['responseTime']).toBe('number');
    const line = captured.lines.find((l) => l.includes('"request completed"'));
    expect(line).toBeDefined();
    expect(line?.split('"traceId"')).toHaveLength(2);
  });

  it('gives each request without x-request-id its own id', async () => {
    const app = buildApp(captured.logger);
    const first = await request(app).get('/');
    const second = await request(app).get('/');

    expect(first.headers[REQUEST_ID_HEADER]).not.toBe(second.headers[REQUEST_ID_HEADER]);
  });
});

describe('applyMiddleware — the entry line', () => {
  let captured: Captured;

  beforeEach(() => {
    captured = captureLogger();
  });

  it('writes the entry record of a sync-throwing route before every other record of its trace id', async () => {
    const res = await request(buildApp(captured.logger)).get('/throws')
      .set(REQUEST_ID_HEADER, 'trace-throws');

    expect(res.status).toBe(500);
    const own = ofTrace(captured.records(), 'trace-throws');
    // Control: the request closed, so the entry record has something to precede.
    expect(own.length).toBeGreaterThanOrEqual(2);
    expect(own[0]).toMatchObject({ msg: 'GET /throws received' });
    expect(own.slice(1).some((r) => r['msg'] === 'GET /throws received')).toBe(false);
    expect(own.at(-1)).toMatchObject({ msg: 'request completed', res: { statusCode: 500 } });
  });

  it('writes an entry record and a 400 closing record with the same traceId for a malformed JSON body', async () => {
    const res = await request(buildApp(captured.logger)).post('/echo')
      .set(REQUEST_ID_HEADER, 'trace-bad-json')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(res.status).toBe(400);
    const own = ofTrace(captured.records(), 'trace-bad-json');
    expect(own[0]).toMatchObject({ level: 30, msg: 'POST /echo received' });
    expect(completedRecord(own)).toMatchObject({ res: { statusCode: 400 } });
  });

  it('writes an entry record and a 429 closing record for a request over the rate limit', async () => {
    const app = buildApp(captured.logger, { rateLimit: { max: 1, windowMs: 60_000 } });
    const first = await request(app).get('/')
      .set(REQUEST_ID_HEADER, 'trace-first');
    const second = await request(app).get('/')
      .set(REQUEST_ID_HEADER, 'trace-limited');

    // Control: the first request was let through, so the limit is what refused the second.
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    const own = ofTrace(captured.records(), 'trace-limited');
    expect(own[0]).toMatchObject({ msg: 'GET / received' });
    expect(completedRecord(own)).toMatchObject({ res: { statusCode: 429 } });
  });

  it('keeps credential headers as [redacted] and drops a denied header on the entry record', async () => {
    const app = buildApp(captured.logger, {
      requestLog: { headers: { allow: ['authorization'], deny: ['x-internal'] } },
    });
    await request(app).get('/')
      .set('Authorization', `Bearer ${TOKEN}`)
      .set('Cookie', `session=${COOKIE}`)
      .set('X-Api-Key', API_KEY)
      .set('X-Internal', INTERNAL);

    const headers = entryRecord(captured.records())?.['headers'] as Record<string, unknown> | undefined;
    expect(headers).toEqual({ authorization: '[redacted]', cookie: '[redacted]', 'x-api-key': '[redacted]' });
    expect(headers).not.toHaveProperty('x-internal');
    const log = captured.lines.join('');
    for (const secret of [TOKEN, COOKIE, API_KEY, INTERNAL]) {
      expect(log).not.toContain(secret);
    }
  });

  it('keeps a header the allow list names, the control for the denied header', async () => {
    const app = buildApp(captured.logger, { requestLog: { headers: { allow: ['x-internal'] } } });
    await request(app).get('/')
      .set('X-Internal', INTERNAL);

    expect(entryRecord(captured.records())?.['headers']).toEqual({ 'x-internal': INTERNAL });
  });

  it('writes the query string\'s keys and never its values', async () => {
    await request(buildApp(captured.logger)).get('/orders?token=fake-abcd');

    const records = captured.records();
    expect(entryRecord(records)).toMatchObject({ msg: 'GET /orders received', query: ['token'] });
    expect(completedRecord(records)?.['req']).toEqual({ method: 'GET', url: '/orders' });
    expect(captured.lines.some((line) => line.includes('fake-abcd'))).toBe(false);
  });

  it('writes no query key when the URL has no query string', async () => {
    await request(buildApp(captured.logger)).get('/orders');

    const entry = entryRecord(captured.records());
    expect(entry).toMatchObject({ msg: 'GET /orders received' });
    expect(entry).not.toHaveProperty('query');
  });

  it('writes the entry record at info as GET /orders/o-1 received, with ip, ua and headers and no req', async () => {
    await request(buildApp(captured.logger)).get('/orders/o-1')
      .set('User-Agent', USER_AGENT)
      .set(REQUEST_ID_HEADER, 'trace-entry');

    const entry = entryRecord(captured.records());
    expect(entry).toMatchObject({
      level: 30,
      msg: 'GET /orders/o-1 received',
      traceId: 'trace-entry',
      ua: USER_AGENT,
      headers: { 'user-agent': USER_AGENT },
    });
    expect(typeof entry?.['ip']).toBe('string');
    expect(entry).not.toHaveProperty('req');
    expect(entry).not.toHaveProperty('res');
  });

  it('writes the closing record with exactly req, res, responseTime and the logger\'s bindings', async () => {
    await request(buildApp(captured.logger)).get('/orders/o-1')
      .set(REQUEST_ID_HEADER, 'trace-closing');

    const completed = completedRecord(captured.records());
    const bindings = Object.keys((captured.logger as unknown as PinoLogger).bindings());
    // Control: the bindings are read, so the key list below is not trivially short.
    expect(bindings).toContain('service');
    expect(Object.keys(completed ?? {}).sort()).toEqual(
      [...bindings, 'traceId', 'req', 'res', 'responseTime', 'level', 'time', 'msg'].sort(),
    );
    expect(completed?.['req']).toEqual({ method: 'GET', url: '/orders/o-1' });
    expect(completed?.['res']).toEqual({ statusCode: 200 });
  });
});

describe('applyMiddleware — entryAt on req.log', () => {
  let captured: Captured;

  beforeEach(() => {
    captured = captureLogger();
  });

  it('writes no entryAt on the entry record or the closing record', async () => {
    await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, 'trace-no-entry-at');

    const records = captured.records();
    // Control: the route's crumb carries entryAt, so the key is written and its absence below is real.
    expect(routeRecord(records)).toHaveProperty('entryAt');
    const entry = entryRecord(records);
    const completed = completedRecord(records);
    expect(entry).toMatchObject({ traceId: 'trace-no-entry-at' });
    expect(completed).toMatchObject({ traceId: 'trace-no-entry-at' });
    expect(entry).not.toHaveProperty('entryAt');
    expect(completed).not.toHaveProperty('entryAt');
  });

  it('writes a number entryAt no later than its time on a record a route writes through req.log', async () => {
    await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, 'trace-entry-at');

    const crumb = routeRecord(captured.records());
    expect(crumb).toMatchObject({ traceId: 'trace-entry-at', msg: 'in route' });
    const at = crumb?.['entryAt'];
    const time = crumb?.['time'];
    expect(typeof at).toBe('number');
    expect(typeof time).toBe('number');
    expect(at as number).toBeLessThanOrEqual(time as number);
  });

  it('binds only traceId and entryAt on req.log, beside the logger\'s own bindings', async () => {
    const res = await request(buildApp(captured.logger)).get('/bindings')
      .set(REQUEST_ID_HEADER, 'trace-bindings');

    const own = Object.keys((captured.logger as unknown as PinoLogger).bindings());
    // Control: the logger's bindings are read, so the comparison below is not against an empty list.
    expect(own).toContain('service');
    const bindings = res.body as Record<string, unknown>;
    expect(Object.keys(bindings).filter((key) => !own.includes(key))
      .sort()).toEqual(['entryAt', 'traceId']);
    expect(bindings['traceId']).toBe('trace-bindings');
    expect(typeof bindings['entryAt']).toBe('number');
  });
});

describe('applyMiddleware — closing record of a failed request', () => {
  let captured: Captured;

  beforeEach(() => {
    captured = captureLogger();
  });

  it('writes no err and no request errored on the closing record of a 500', async () => {
    const res = await request(buildApp(captured.logger)).get('/fails');

    expect(res.status).toBe(500);
    const records = captured.records();
    // Control: the request was logged, so the absences below are real.
    expect(records.some((r) => (r['res'] as { statusCode?: number } | undefined)?.statusCode === 500)).toBe(true);
    expect(records.some((r) => 'err' in r)).toBe(false);
    expect(records.some((r) => r['msg'] === 'request errored')).toBe(false);
  });

  it('closes a 500 at info as request completed, with the status and responseTime', async () => {
    await request(buildApp(captured.logger)).get('/fails')
      .set(REQUEST_ID_HEADER, 'trace-500');

    const completed = completedRecord(captured.records());
    expect(completed).toMatchObject({
      level: 30,
      traceId: 'trace-500',
      req: { method: 'GET', url: '/fails' },
      res: { statusCode: 500 },
    });
    expect(typeof completed?.['responseTime']).toBe('number');
  });

  it('leaves the closing record of a 200 as it was', async () => {
    await request(buildApp(captured.logger)).get('/')
      .set(REQUEST_ID_HEADER, 'trace-200');

    const completed = completedRecord(captured.records());
    expect(completed).toMatchObject({
      level: 30,
      traceId: 'trace-200',
      req: { method: 'GET', url: '/' },
      res: { statusCode: 200 },
    });
    expect(Object.keys(completed ?? {}).sort()).toEqual(
      ['level', 'msg', 'req', 'res', 'responseTime', 'service', 'time', 'traceId'],
    );
  });
});

const UPGRADE = 'upgrade-insecure-requests';
/** helmet's headers besides the content security policy, the same on http and https. */
const OTHER_HELMET_HEADERS = [
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'origin-agent-cluster',
  'referrer-policy',
  'strict-transport-security',
  'x-content-type-options',
  'x-dns-prefetch-control',
  'x-download-options',
  'x-frame-options',
  'x-permitted-cross-domain-policies',
  'x-xss-protection',
];

function directivesOf(response: request.Response): string[] {
  return response.get('content-security-policy')
    ?.split(';')
    .map((directive) => directive.trim())
    .filter((directive) => directive.length > 0) ?? [];
}

describe('applyMiddleware — upgrade-insecure-requests', () => {
  let captured: Captured;

  beforeEach(() => {
    captured = captureLogger();
  });

  it('leaves upgrade-insecure-requests out of the policy of a plain http response', async () => {
    const response = await request(buildApp(captured.logger)).get('/');

    expect(directivesOf(response)).not.toContain(UPGRADE);
  });

  it('keeps upgrade-insecure-requests on a TLS connection with no X-Forwarded-Proto', async () => {
    const app = buildApp(captured.logger);
    // supertest speaks plain http, so the request object is told its connection was TLS.
    Object.defineProperty(app.request, 'secure', { configurable: true, get: () => true });

    const response = await request(app).get('/');

    expect(directivesOf(response)).toContain(UPGRADE);
  });

  it('keeps upgrade-insecure-requests when X-Forwarded-Proto says https', async () => {
    const response = await request(buildApp(captured.logger)).get('/')
      .set('x-forwarded-proto', 'https');

    expect(directivesOf(response)).toContain(UPGRADE);
  });

  it('reads the first X-Forwarded-Proto value, the one the client used', async () => {
    const app = buildApp(captured.logger);

    const outerHttps = await request(app).get('/')
      .set('x-forwarded-proto', 'https, http');
    const outerHttp = await request(app).get('/')
      .set('x-forwarded-proto', 'http, https');
    const spacedUpperCase = await request(app).get('/')
      .set('x-forwarded-proto', 'HTTPS , http');

    expect(directivesOf(outerHttps)).toContain(UPGRADE);
    expect(directivesOf(outerHttp)).not.toContain(UPGRADE);
    expect(directivesOf(spacedUpperCase)).toContain(UPGRADE);
  });

  it('names X-Forwarded-Proto in Vary, so a shared cache keeps the two policies apart', async () => {
    const app = buildApp(captured.logger);

    const plain = await request(app).get('/');
    const https = await request(app).get('/')
      .set('x-forwarded-proto', 'https');

    expect(plain.get('vary')).toMatch(/\bX-Forwarded-Proto\b/i);
    expect(https.get('vary')).toMatch(/\bX-Forwarded-Proto\b/i);
  });

  it('gives plain http every other directive and helmet header of an https response', async () => {
    const app = buildApp(captured.logger);

    const plain = await request(app).get('/');
    const https = await request(app).get('/')
      .set('x-forwarded-proto', 'https');

    expect(directivesOf(https)).toContain('default-src \'self\'');
    expect(directivesOf(plain)).toEqual(directivesOf(https).filter((directive) => directive !== UPGRADE));
    for (const header of OTHER_HELMET_HEADERS) {
      expect(plain.get(header), header).toBeDefined();
      expect(plain.get(header), header).toBe(https.get(header));
    }
  });
});
