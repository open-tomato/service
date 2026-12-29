import type { MonitorEnv, Role } from '../monitor/settings.js';

import { describe, expect, it } from 'vitest';

import { readMonitorPort, readSettings, SettingsError } from '../monitor/settings.js';

/** Port values no server can be asked on. */
const UNUSABLE_PORTS = ['0', '-1', '65536', '3000.5', 'http', ' ', 'NaN', 'Infinity', '3000,3001'];

/** The error `read` throws; fails when it throws none. */
function thrownBy(read: () => unknown): unknown {
  try {
    read();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error, got none');
}

describe('the role', () => {
  it.each<Role>(['serve', 'mcp'])('reads %s', (role) => {
    expect(readSettings(role, {}).role).toBe(role);
  });

  it.each([undefined, '', 'migrate', 'SERVE', ' serve', 'toString'])('refuses %j with a usage error naming both roles', (role) => {
    const error = thrownBy(() => readSettings(role, {}));

    expect(error).toBeInstanceOf(SettingsError);
    expect(error).toHaveProperty('message', expect.stringMatching(/usage.*\bserve\b.*\bmcp\b/));
  });

  it('keeps the usage error on one line whatever the role holds', () => {
    expect(thrownBy(() => readSettings('a\nb', {}))).toHaveProperty('message', expect.stringMatching(/^[^\n]+$/));
  });
});

describe('MONITOR_PORT', () => {
  it.each([undefined, ''])('is 3900 when the variable is %j', (value) => {
    expect(readMonitorPort({ MONITOR_PORT: value })).toBe(3900);
  });

  it.each([['1', 1], ['4100', 4100], ['65535', 65_535]])('reads %s', (value, port) => {
    expect(readMonitorPort({ MONITOR_PORT: value })).toBe(port);
  });

  it.each([...UNUSABLE_PORTS, '39\n00'])('refuses %j with a one-line error naming the variable', (value) => {
    const error = thrownBy(() => readMonitorPort({ MONITOR_PORT: value }));

    expect(error).toBeInstanceOf(SettingsError);
    expect(error).toHaveProperty('message', expect.stringMatching(/^MONITOR_PORT [^\n]+$/));
  });

  it('reaches the settings, and its error too', () => {
    expect(readSettings('serve', {}).monitorPort).toBe(3900);
    expect(readSettings('serve', { MONITOR_PORT: '4100' }).monitorPort).toBe(4100);
    expect(() => readSettings('serve', { MONITOR_PORT: 'http' })).toThrow(/MONITOR_PORT/);
  });
});

describe.each<{ role: Role; variable: string; fallback: number; other: string }>([
  { role: 'serve', variable: 'PORT', fallback: 3000, other: 'HEALTH_PORT' },
  { role: 'mcp', variable: 'HEALTH_PORT', fallback: 3001, other: 'PORT' },
])('the service port of $role', ({ role, variable, fallback, other }) => {
  function servicePort(env: MonitorEnv): number {
    return readSettings(role, env).servicePort;
  }

  it(`reads ${variable} and not ${other}`, () => {
    expect(servicePort({ [variable]: '4200', [other]: '4300' })).toBe(4200);
    expect(servicePort({ [other]: '4300' })).toBe(fallback);
  });

  it('reads a value with outer spaces, as the service does', () => {
    expect(servicePort({ [variable]: ' 4200 ' })).toBe(4200);
  });

  it.each([undefined, '', ...UNUSABLE_PORTS])(`is ${fallback} when ${variable} is %j`, (value) => {
    expect(servicePort({ [variable]: value })).toBe(fallback);
  });
});

describe('the identity', () => {
  it('reads the three variables a deploy sets', () => {
    expect(readSettings('serve', {
      INSTANCE_ID: 'orders-1',
      DEPLOY_ID: 'orders-20260102-030405',
      SERVICE_VERSION: 'v1.4.0',
    })).toMatchObject({ instance: 'orders-1', deploy: 'orders-20260102-030405', version: 'v1.4.0' });
  });

  it('drops outer spaces, as the service does', () => {
    expect(readSettings('mcp', { INSTANCE_ID: ' orders-1\n' }).instance).toBe('orders-1');
  });

  it.each([undefined, '', ' '])('is null where a variable is %j', (value) => {
    expect(readSettings('serve', { INSTANCE_ID: value, DEPLOY_ID: value, SERVICE_VERSION: value }))
      .toMatchObject({ instance: null, deploy: null, version: null });
  });
});
