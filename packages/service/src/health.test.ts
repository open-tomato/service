import type { HealthStatus } from './health.js';
import type { DependencyStatus } from './types.js';

import { describe, expect, it } from 'vitest';

import { aggregateHealth, HEALTH_HTTP_STATUS } from './health.js';

/** What one dependency in each status makes of the service, before and after start. */
const EXPECTED = {
  running: { beforeStart: 'ok', afterStart: 'ok' },
  starting: { beforeStart: 'degraded', afterStart: 'degraded' },
  degraded: { beforeStart: 'degraded', afterStart: 'degraded' },
  paused: { beforeStart: 'degraded', afterStart: 'degraded' },
  stopped: { beforeStart: 'degraded', afterStart: 'error' },
  stopping: { beforeStart: 'degraded', afterStart: 'error' },
  error: { beforeStart: 'error', afterStart: 'error' },
} as const satisfies Record<DependencyStatus, Record<'beforeStart' | 'afterStart', HealthStatus>>;

const ROWS = (Object.keys(EXPECTED) as DependencyStatus[]).flatMap((status) => [
  { status, started: false, expected: EXPECTED[status].beforeStart },
  { status, started: true, expected: EXPECTED[status].afterStart },
]);

/** Whether one required dependency in each status leaves the service ready, before and after start. */
const READY = {
  running: { beforeStart: true, afterStart: true },
  starting: { beforeStart: true, afterStart: true },
  degraded: { beforeStart: true, afterStart: true },
  paused: { beforeStart: true, afterStart: true },
  stopped: { beforeStart: true, afterStart: false },
  stopping: { beforeStart: true, afterStart: false },
  error: { beforeStart: false, afterStart: false },
} as const satisfies Record<DependencyStatus, Record<'beforeStart' | 'afterStart', boolean>>;

const READY_ROWS = (Object.keys(READY) as DependencyStatus[]).flatMap((status) => [
  { status, started: false, ready: READY[status].beforeStart },
  { status, started: true, ready: READY[status].afterStart },
]);

describe('aggregateHealth', () => {
  it.each(ROWS)('one dependency $status, started $started -> $expected', ({ status, started, expected }) => {
    const report = aggregateHealth([{ name: 'db', status }], { started });

    expect(report.status).toBe(expected);
    expect(report.dependencies).toEqual({ db: status });
  });

  it('reports ok and ready for a service with no dependencies', () => {
    expect(aggregateHealth([], { started: true })).toEqual({ status: 'ok', ready: true, dependencies: {} });
  });

  it('takes the worst status across dependencies', () => {
    const report = aggregateHealth([
      { name: 'db', status: 'running' },
      { name: 'cache', status: 'degraded' },
      { name: 'inventory', status: 'error' },
    ], { started: true });

    expect(report.status).toBe('error');
    expect(report.dependencies).toEqual({ db: 'running', cache: 'degraded', inventory: 'error' });
  });

  it('keeps the worse status when two dependencies share a name', () => {
    const report = aggregateHealth([
      { name: 'inventory', status: 'error' },
      { name: 'inventory', status: 'running' },
    ], { started: true });

    expect(report).toEqual({ status: 'error', ready: false, dependencies: { inventory: 'error' } });
  });

  it('accepts any iterable of dependencies', () => {
    const deps = new Set([{ name: 'db', status: 'running' as const }]);

    expect(aggregateHealth(deps, { started: true }).status).toBe('ok');
  });
});

describe('aggregateHealth — ready', () => {
  it.each(READY_ROWS)('one dependency $status, required unset, started $started -> ready $ready', ({ status, started, ready }) => {
    expect(aggregateHealth([{ name: 'db', status }], { started }).ready).toBe(ready);
  });

  it.each(READY_ROWS)('one dependency $status, required true, started $started -> ready $ready', ({ status, started, ready }) => {
    expect(aggregateHealth([{ name: 'db', status, required: true }], { started }).ready).toBe(ready);
  });

  it.each(READY_ROWS)('one dependency $status, required false, started $started -> ready true', ({ status, started }) => {
    expect(aggregateHealth([{ name: 'peer', status, required: false }], { started }).ready).toBe(true);
  });

  it('keeps an unrequired entry in error in the status while staying ready', () => {
    const report = aggregateHealth([
      { name: 'db', status: 'running' },
      { name: 'peer', status: 'error', required: false },
    ], { started: true });

    expect(report).toEqual({ status: 'error', ready: true, dependencies: { db: 'running', peer: 'error' } });
  });

  it('is not ready when one required entry fails among passing ones', () => {
    const report = aggregateHealth([
      { name: 'peer', status: 'error', required: false },
      { name: 'cache', status: 'running' },
      { name: 'db', status: 'error', required: true },
    ], { started: true });

    expect(report.ready).toBe(false);
  });

  it('reads a failing entry that shares a name with a passing one as not ready', () => {
    const report = aggregateHealth([
      { name: 'db', status: 'running' },
      { name: 'db', status: 'error' },
    ], { started: true });

    expect(report).toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
  });

  it.each([true, false])('is not ready while the runtime is stopping, started %s', (started) => {
    const report = aggregateHealth([{ name: 'db', status: 'running' }], { started, stopping: true });

    expect(report).toEqual({ status: 'ok', ready: false, dependencies: { db: 'running' } });
  });

  it('is not ready while stopping even with no dependencies', () => {
    expect(aggregateHealth([], { started: true, stopping: true }).ready).toBe(false);
  });

  it('reads stopping false as not stopping', () => {
    expect(aggregateHealth([{ name: 'db', status: 'running' }], { started: true, stopping: false }).ready).toBe(true);
  });
});

describe('HEALTH_HTTP_STATUS', () => {
  it('answers 503 for error only', () => {
    expect(HEALTH_HTTP_STATUS).toEqual({ ok: 200, degraded: 200, error: 503 });
  });
});
