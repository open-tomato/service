/**
 * Structural type tests for MCPConfig and MCPContext.
 *
 * Uses `satisfies` assertions to verify that concrete objects conform to the
 * exported interfaces at compile time, and runtime checks to guard against
 * accidental regressions in the schema defaults that back these types.
 */
import type { ClientsMap, HealthConfig, MCPConfig, MCPContext } from '../src/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from '@open-tomato/service';
import type { IncomingMessage } from 'node:http';

import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// MCPConfig — structural satisfies checks
// ---------------------------------------------------------------------------

describe('MCPConfig', () => {
  it('accepts an identity with hand-set fields and detectors (satisfies)', () => {
    const config = {
      serviceId: 'id-svc',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
      identity: {
        revision: 'abc123',
        instanceId: 'orders-1',
        detectors: [() => ({ deployId: 'deploy-7' })],
      },
    } satisfies MCPConfig;

    expect(config.identity.instanceId).toBe('orders-1');
  });

  it('rejects an identity field of the wrong type', () => {
    const config: MCPConfig = {
      serviceId: 'id-svc',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
      // @ts-expect-error -- revision must be a string
      identity: { revision: 42 },
    };

    expect(config.serviceId).toBe('id-svc');
  });

  it('accepts errors with an onError (satisfies)', () => {
    const onError = () => {};
    const config = {
      serviceId: 'errors-svc',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
      errors: { onError },
    } satisfies MCPConfig;

    expect(config.errors.onError).toBe(onError);
  });

  it('refuses errors.throwOnError: true in its type', () => {
    const config: MCPConfig = {
      serviceId: 'errors-svc',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
      // @ts-expect-error -- throwOnError is false at most
      errors: { throwOnError: true },
    };

    expect(config.serviceId).toBe('errors-svc');
  });

  it('accepts a sync and an async authorize over IncomingMessage (satisfies)', () => {
    const sync = (req: IncomingMessage): boolean => req.headers.authorization !== undefined;
    const async = async (req: IncomingMessage): Promise<boolean> => sync(req);
    const base = {
      serviceId: 'authorize-svc',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
    };
    const syncConfig = { ...base, authorize: sync } satisfies MCPConfig;
    const asyncConfig = { ...base, authorize: async } satisfies MCPConfig;

    expect(syncConfig.authorize).toBe(sync);
    expect(asyncConfig.authorize).toBe(async);
  });

  it('refuses an authorize that answers no boolean in its type', () => {
    const config: MCPConfig = {
      serviceId: 'authorize-svc',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
      // @ts-expect-error -- authorize answers a boolean or a promise of one
      authorize: () => 'true',
    };

    expect(config.serviceId).toBe('authorize-svc');
  });

  it('accepts a minimal config (satisfies)', () => {
    const config = {
      serviceId: 'test-svc',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
    } satisfies MCPConfig;

    expect(config.serviceId).toBe('test-svc');
    expect(typeof config.setup).toBe('function');
  });

  it('accepts a full config with clients and health overrides (satisfies)', () => {
    const config = {
      serviceId: 'full-svc',
      clients: [],
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
      health: { port: 9000, path: '/ping' },
      logger: { level: 'debug' as const },
    } satisfies MCPConfig;

    expect(config.health?.port).toBe(9000);
    expect(config.health?.path).toBe('/ping');
  });

  it('accepts health with only port specified', () => {
    const config = {
      serviceId: 'port-only',
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      setup: (_server: unknown, _ctx: unknown) => {},
      health: { port: 8080 },
    } satisfies MCPConfig;

    expect(config.health?.port).toBe(8080);
    expect((config.health as HealthConfig).path).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// MCPContext — structural satisfies checks
// ---------------------------------------------------------------------------

describe('MCPContext', () => {
  it('accepts a valid context object (satisfies)', () => {
    const fakeClients: ClientsMap = {};
    const ctx = {
      logger: {
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        fatal: () => {},
        child: () => ({}) as never,
      },
      identity: { version: '1.0.0', instanceId: 'orders-1' },
      clients: fakeClients,
      logFor: () => ({}) as Logger,
    } satisfies MCPContext;

    expect(ctx.clients).toBe(fakeClients);
    expect(ctx.identity.instanceId).toBe('orders-1');
    expect(typeof ctx.logger.info).toBe('function');
  });

  it('requires identity', () => {
    // @ts-expect-error -- identity is required on MCPContext
    const ctx: MCPContext = { logger: {} as MCPContext['logger'], clients: {}, logFor: () => ({}) as Logger };
    expect(ctx).not.toHaveProperty('identity');
  });

  it('refuses a logFor that returns something other than a Logger', () => {
    const ctx: Pick<MCPContext, 'logFor'> = {
      // @ts-expect-error -- logFor returns a Logger
      logFor: () => 'not a logger',
    };
    expect(typeof ctx.logFor).toBe('function');
  });

  it('types logFor as taking the SDK\'s RequestHandlerExtra and returning a Logger', () => {
    const logger = {} as Logger;
    const logFor: MCPContext['logFor'] = () => logger;
    const extra = {} as RequestHandlerExtra<ServerRequest, ServerNotification>;

    const result: Logger = logFor(extra);

    expect(result).toBe(logger);
  });
});

// ---------------------------------------------------------------------------
// HealthConfig — standalone interface
// ---------------------------------------------------------------------------

describe('HealthConfig', () => {
  it('accepts empty object (all fields optional)', () => {
    const config = {} satisfies HealthConfig;
    expect(config).toEqual({});
  });

  it('accepts port-only config', () => {
    const config = { port: 3001 } satisfies HealthConfig;
    expect(config.port).toBe(3001);
  });

  it('accepts path-only config', () => {
    const config = { path: '/healthz' } satisfies HealthConfig;
    expect(config.path).toBe('/healthz');
  });

  it('accepts full config', () => {
    const config = { port: 4000, path: '/ready' } satisfies HealthConfig;
    expect(config.port).toBe(4000);
    expect(config.path).toBe('/ready');
  });

  it('accepts the check timing', () => {
    const config = { checkTimeoutMs: 500, checkCacheMs: 0 } satisfies HealthConfig;
    expect(config.checkTimeoutMs).toBe(500);
    expect(config.checkCacheMs).toBe(0);
  });

  it('refuses a non-numeric check timing', () => {
    // @ts-expect-error checkTimeoutMs is a number of milliseconds
    const config: HealthConfig = { checkTimeoutMs: '500' };
    expect(config).toBeDefined();
  });
});
