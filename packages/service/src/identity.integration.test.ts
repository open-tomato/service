import type { IdentityDetector } from './identity.js';

import { describe, expect, it } from 'vitest';

import { logStarted } from './banner.js';
import { controlStatus } from './control.js';
import { createDependency } from './dependency.js';
import { kubernetes, vercel } from './detectors/index.js';
import { resolveIdentity } from './identity.js';
import { createConsoleLogger } from './logger.js';
import { createRuntime } from './runtime.js';
import { BaseServiceConfigSchema } from './schema.js';

const silent = createConsoleLogger('svc', { level: 'silent' });

/** A reader over a fixed variable table. */
function envOf(table: Record<string, string>): (name: string) => string | undefined {
  return (name) => table[name];
}

describe('identity from config to banner and control status', () => {
  const custom: IdentityDetector = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { revision: 'from-custom', deployId: 'custom-deploy', instanceId: 'custom-instance', environment: 'custom-env' };
  };

  it('keeps the detectors through parsing, merges them in list order and shows the fields', async () => {
    const config = BaseServiceConfigSchema.parse({
      serviceId: 'orders',
      version: '2.0.0',
      identity: { detectors: [vercel, kubernetes, custom] },
    });
    expect(config.identity?.detectors).toEqual([vercel, kubernetes, custom]);

    const env = envOf({
      VERCEL_GIT_COMMIT_SHA: 'abc123',
      VERCEL_DEPLOYMENT_ID: 'dpl_1',
      KUBERNETES_SERVICE_HOST: '192.0.2.1',
      HOSTNAME: 'pod-7',
    });
    const identity = await resolveIdentity({
      config: config.identity,
      fallbackVersion: config.version,
      logger: silent,
      env,
    });

    expect(identity).toEqual({
      version: '2.0.0',
      revision: 'abc123',
      deployId: 'dpl_1',
      instanceId: 'pod-7',
      environment: 'custom-env',
    });
    expect(Object.isFrozen(identity)).toBe(true);

    const calls: unknown[][] = [];
    const sink = {
      debug: (...d: unknown[]) => void calls.push(d),
      info: (...d: unknown[]) => void calls.push(d),
      warn: (...d: unknown[]) => void calls.push(d),
      error: (...d: unknown[]) => void calls.push(d),
    };
    logStarted(createConsoleLogger('orders', { sink }), {
      version: config.version,
      identity,
      transport: 'http',
      features: {},
    });
    const record = JSON.stringify(calls);
    expect(record).toContain('abc123');
    expect(record).toContain('dpl_1');
    expect(record).toContain('custom-env');
    expect(record).not.toContain('pod-7');

    const runtime = createRuntime({
      serviceId: config.serviceId,
      logger: silent,
      dependencies: { db: createDependency({ name: 'db' }) },
      clients: {},
    });
    await runtime.ensureStarted();
    const status = controlStatus(runtime, { version: config.version, identity, startedAt: 0, now: 1000 });
    expect(status.body.version).toBe('2.0.0');
    expect(status.body.identity).toEqual(identity);
  });
});
