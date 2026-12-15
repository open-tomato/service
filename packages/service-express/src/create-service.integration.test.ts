/**
 * Integration tests of service identity through `createService`: the whole path from config and
 * environment to the start-up record, the control status body and the bound logger.
 */
import type { ServiceContext, ServiceHandle } from './types.js';
import type { Logger } from '@open-tomato/service';
import type { MockInstance } from 'vitest';

import { STARTED_MESSAGE } from '@open-tomato/service';
import { vercel } from '@open-tomato/service/detectors';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as version from './control/version.js';
import { createService } from './create-service.js';

process.env.NODE_ENV = 'test';

const SECRET = 'identity-secret';
const VARIABLES = [
  'SERVICE_VERSION', 'SERVICE_REVISION', 'DEPLOY_ID', 'INSTANCE_ID', 'SERVICE_ENV',
  'VERCEL_GIT_COMMIT_SHA', 'VERCEL_DEPLOYMENT_ID', 'VERCEL_ENV',
];

interface Captured {
  ctx?: ServiceContext
  info?: MockInstance<Logger['info']>
}

/** Captures the context and spies on its logger's `info` from inside `register`. */
function capture(into: Captured) {
  return (_app: unknown, ctx: ServiceContext): void => {
    into.ctx = ctx;
    into.info = vi.spyOn(ctx.logger, 'info');
  };
}

/** The arguments of every `info` call whose message is the start-up one. */
function startedCalls(into: Captured): unknown[][] {
  return (into.info!.mock.calls as unknown[][]).filter((call) => call[1] === STARTED_MESSAGE);
}

describe('createService — identity integration', () => {
  let handle: ServiceHandle | undefined;
  const saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));

  beforeEach(() => {
    for (const name of VARIABLES) delete process.env[name];
    version._resetVersionCache();
    version._impl.readFile = () => '{"name":"orders","version":"4.5.6-pkg"}';
  });

  afterEach(async () => {
    if (handle) {
      await handle.stop();
      handle = undefined;
    }
    version._resetVersionCache();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('reports the package.json version on /_control/status when the config names none', async () => {
    handle = await createService({
      serviceId: 'test-svc',
      control: { enabled: true, secret: SECRET },
      register() {},
    });

    const res = await request(handle.app).get('/_control/status')
      .set('x-control-token', SECRET);

    expect(res.status).toBe(200);
    expect(res.body.version).toBe('4.5.6-pkg');
    expect(res.body.identity.version).toBe('4.5.6-pkg');
  });

  it('shows identity.revision on the start-up record and in the status body identity', async () => {
    const seen: Captured = {};

    handle = await createService({
      serviceId: 'test-svc',
      identity: { revision: 'abc1234' },
      control: { enabled: true, secret: SECRET },
      register: capture(seen),
    });

    expect(startedCalls(seen)[0]![0]).toMatchObject({ revision: 'abc1234' });
    const res = await request(handle.app).get('/_control/status')
      .set('x-control-token', SECRET);
    expect(res.body.identity).toMatchObject({ revision: 'abc1234', instanceId: handle.identity.instanceId });
  });

  it('gives a later log line the instanceId the start-up line carries', async () => {
    const seen: Captured = {};

    handle = await createService({ serviceId: 'test-svc', register: capture(seen) });

    // The start-up line is written through the same bound logger the context hands out,
    // so the binding is the instanceId that line carries.
    expect(startedCalls(seen)).toHaveLength(1);
    const bindings = (seen.ctx!.logger as unknown as { bindings: () => Record<string, unknown> }).bindings();
    expect(bindings['instanceId']).toBe(handle.identity.instanceId);
  });

  it('fills revision from an injected variable through vercel imported by package name', async () => {
    process.env['VERCEL_GIT_COMMIT_SHA'] = 'vercel-sha-1';
    const seen: Captured = {};

    handle = await createService({
      serviceId: 'test-svc',
      identity: { detectors: [vercel] },
      control: { enabled: true, secret: SECRET },
      register: capture(seen),
    });

    expect(handle.identity.revision).toBe('vercel-sha-1');
    expect(startedCalls(seen)[0]![0]).toMatchObject({ revision: 'vercel-sha-1' });
    const res = await request(handle.app).get('/_control/status')
      .set('x-control-token', SECRET);
    expect(res.body.identity.revision).toBe('vercel-sha-1');
  });
});
