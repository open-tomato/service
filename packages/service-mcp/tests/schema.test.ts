/**
 * Unit tests for MCPConfigSchema.
 *
 * Covers:
 * - Missing required fields (serviceId, setup)
 * - Empty string serviceId
 * - Minimal valid config with all defaults applied
 * - Explicit health overrides preserved
 * - `health.checkTimeoutMs` and `health.checkCacheMs`: defaults, overrides,
 *   `checkCacheMs: 0` kept, and out-of-range or non-finite values rejected
 * - Port and strict fields left unset for `resolvePortConfig`, and kept when given
 * - `version` and `features` defaults and overrides
 * - `identity` kept through parsing, absent by default, and rejected when not an object
 * - `errors`: `throwOnError: true` refused with its message, a non-function
 *   `onError` refused, and an accepted `onError` kept as the same function
 * - `authorize`: a value that is no function refused with its message, an
 *   accepted function kept as the same one, and the field absent by default
 */
import type { MCPConfig } from '../src/types.js';
import type { ErrorsConfig } from '@open-tomato/service';

import { describe, expect, it } from 'vitest';

import { MCPConfigSchema } from '../src/schema.js';

const THROW_ON_ERROR_MESSAGE = 'throwOnError is not available in createMCP: the SDK is the only caller of a tool, so an escalated error would reach no team code, and onError already reports every error';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const noopSetup = (_server: unknown, _ctx: unknown) => {};

const minimalConfig = {
  serviceId: 'test-mcp',
  setup: noopSetup,
};

// ---------------------------------------------------------------------------
// Negative tests
// ---------------------------------------------------------------------------

describe('MCPConfigSchema — negative', () => {
  it.each([
    ['port', { port: 80.5 }],
    ['port', { port: '8080' }],
    ['strictPort', { strictPort: 'true' }],
    ['health.port', { health: { port: 30.5 } }],
    ['health.strictPort', { health: { strictPort: 1 } }],
    ['health.checkTimeoutMs', { health: { checkTimeoutMs: 0 } }],
    ['health.checkTimeoutMs', { health: { checkTimeoutMs: -1 } }],
    ['health.checkTimeoutMs', { health: { checkTimeoutMs: Number.POSITIVE_INFINITY } }],
    ['health.checkTimeoutMs', { health: { checkTimeoutMs: '2000' } }],
    ['health.checkCacheMs', { health: { checkCacheMs: -1 } }],
    ['health.checkCacheMs', { health: { checkCacheMs: Number.NaN } }],
    ['version', { version: '' }],
    ['features', { features: { flag: null } }],
  ])('rejects a malformed %s', (_field, override) => {
    const result = MCPConfigSchema.safeParse({ ...minimalConfig, ...override });
    expect(result.success).toBe(false);
  });

  it('rejects when serviceId is missing', () => {
    const result = MCPConfigSchema.safeParse({ setup: noopSetup });
    expect(result.success).toBe(false);
  });

  it('rejects when serviceId is an empty string', () => {
    const result = MCPConfigSchema.safeParse({ serviceId: '', setup: noopSetup });
    expect(result.success).toBe(false);
  });

  it('rejects when setup is missing', () => {
    const result = MCPConfigSchema.safeParse({ serviceId: 'test-mcp' });
    expect(result.success).toBe(false);
  });

  it('refuses errors.throwOnError: true with the spec message', () => {
    const result = MCPConfigSchema.safeParse({ ...minimalConfig, errors: { throwOnError: true } });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['errors', 'throwOnError'], message: THROW_ON_ERROR_MESSAGE }),
    ]);
  });

  it('refuses an errors.onError that is not a function', () => {
    const result = MCPConfigSchema.safeParse({ ...minimalConfig, errors: { onError: 'log it' } });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['errors', 'onError'], message: 'errors.onError must be a function' }),
    ]);
  });

  it.each([
    ['null', null],
    ['true', true],
    ['a string', 'Bearer fake-token-abcd'],
  ])('refuses an authorize that is %s', (_label, authorize) => {
    const result = MCPConfigSchema.safeParse({ ...minimalConfig, authorize });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['authorize'], message: 'authorize must be a function' }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Positive tests
// ---------------------------------------------------------------------------

describe('MCPConfigSchema — positive', () => {
  it('parses minimal config and applies all defaults', () => {
    const result = MCPConfigSchema.safeParse(minimalConfig);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.clients).toEqual([]);
      expect(result.data.health.port).toBeUndefined();
      expect(result.data.health.strictPort).toBeUndefined();
      expect(result.data.health.path).toBe('/health');
      expect(result.data.health.checkTimeoutMs).toBe(2_000);
      expect(result.data.health.checkCacheMs).toBe(5_000);
      expect(result.data.port).toBeUndefined();
      expect(result.data.strictPort).toBeUndefined();
      expect(result.data.version).toBe('unknown');
      expect(result.data.features).toEqual({});
      expect(result.data.logger).toBeUndefined();
    }
  });

  it('preserves explicit health.port and health.path overrides', () => {
    const result = MCPConfigSchema.safeParse({
      ...minimalConfig,
      health: { port: 9000, path: '/ping' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.health.port).toBe(9000);
      expect(result.data.health.path).toBe('/ping');
    }
  });

  it('keeps explicit port, strictPort and health.strictPort, port 0 included', () => {
    const result = MCPConfigSchema.safeParse({
      ...minimalConfig,
      port: 0,
      strictPort: true,
      health: { port: 9001, strictPort: false },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.port).toBe(0);
      expect(result.data.strictPort).toBe(true);
      expect(result.data.health).toEqual({
        port: 9001, strictPort: false, path: '/health', checkTimeoutMs: 2_000, checkCacheMs: 5_000,
      });
    }
  });

  it('keeps explicit health.checkTimeoutMs and health.checkCacheMs, checkCacheMs 0 included', () => {
    const result = MCPConfigSchema.safeParse({
      ...minimalConfig,
      health: { checkTimeoutMs: 250, checkCacheMs: 0 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.health).toEqual({ path: '/health', checkTimeoutMs: 250, checkCacheMs: 0 });
    }
  });

  it('defaults the check timing when only health.path is given', () => {
    const result = MCPConfigSchema.safeParse({ ...minimalConfig, health: { path: '/ping' } });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.health).toEqual({ path: '/ping', checkTimeoutMs: 2_000, checkCacheMs: 5_000 });
    }
  });

  it('keeps an explicit version and features', () => {
    const features = { tools: 3, beta: true, region: 'eu' };
    const result = MCPConfigSchema.safeParse({ ...minimalConfig, version: '2.1.0', features });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.version).toBe('2.1.0');
      expect(result.data.features).toEqual(features);
    }
  });

  it('gives each parse its own features record', () => {
    const first = MCPConfigSchema.parse(minimalConfig);
    const second = MCPConfigSchema.parse(minimalConfig);
    expect(first.features).not.toBe(second.features);
  });

  it('keeps an identity through parsing', () => {
    const detector = () => ({ revision: 'abc123' });
    const identity = { revision: 'abc123', instanceId: 'orders-1', detectors: [detector] };
    const result = MCPConfigSchema.parse({ ...minimalConfig, identity });
    expect(result.identity).toEqual(identity);
    expect(result.identity?.detectors?.[0]).toBe(detector);
  });

  it('leaves identity unset when not given', () => {
    expect(MCPConfigSchema.parse(minimalConfig).identity).toBeUndefined();
  });

  it('rejects an identity that is not an object', () => {
    expect(MCPConfigSchema.safeParse({ ...minimalConfig, identity: 'orders-1' }).success).toBe(false);
    expect(MCPConfigSchema.safeParse({ ...minimalConfig, identity: [] }).success).toBe(false);
  });

  it('keeps an accepted errors.onError as the same function, and throwOnError: false', () => {
    const onError: NonNullable<ErrorsConfig['onError']> = () => undefined;
    const result = MCPConfigSchema.parse({ ...minimalConfig, errors: { onError, throwOnError: false } });
    expect(result.errors?.onError).toBe(onError);
    expect(result.errors?.throwOnError).toBe(false);
  });

  it('leaves errors unset when not given', () => {
    expect(MCPConfigSchema.parse(minimalConfig).errors).toBeUndefined();
  });

  it('keeps an accepted authorize as the same function', () => {
    const authorize: NonNullable<MCPConfig['authorize']> = () => true;
    expect(MCPConfigSchema.parse({ ...minimalConfig, authorize }).authorize).toBe(authorize);
  });

  it('leaves authorize absent when not given', () => {
    expect(MCPConfigSchema.parse(minimalConfig)).not.toHaveProperty('authorize');
  });
});
