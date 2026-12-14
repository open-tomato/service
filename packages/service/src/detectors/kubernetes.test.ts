import { describe, expect, it } from 'vitest';

import { kubernetes } from './kubernetes.js';

/** An environment reader over a fixed set of variables. */
function envOf(vars: Readonly<Record<string, string>> = {}): (name: string) => string | undefined {
  return (name) => vars[name];
}

describe('kubernetes', () => {
  it('answers HOSTNAME as instanceId inside a cluster', () => {
    const env = envOf({ KUBERNETES_SERVICE_HOST: '192.0.2.1', HOSTNAME: 'orders-7d9f-x2k' });
    expect(kubernetes(env)).toEqual({ instanceId: 'orders-7d9f-x2k' });
  });

  it('answers nothing with HOSTNAME set and KUBERNETES_SERVICE_HOST unset', () => {
    expect(kubernetes(envOf({ HOSTNAME: 'laptop' }))).toBeUndefined();
  });

  it('answers nothing when KUBERNETES_SERVICE_HOST is blank', () => {
    expect(kubernetes(envOf({ KUBERNETES_SERVICE_HOST: ' ', HOSTNAME: 'laptop' }))).toBeUndefined();
  });

  it('answers nothing inside a cluster without HOSTNAME', () => {
    expect(kubernetes(envOf({ KUBERNETES_SERVICE_HOST: '192.0.2.1' }))).toBeUndefined();
  });

  it('is named kubernetes, for the warn line of a skipped detector', () => {
    expect(kubernetes.name).toBe('kubernetes');
  });
});
