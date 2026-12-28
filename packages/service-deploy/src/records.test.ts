import type { DeployRecord, Finding, StepName, StepRecord } from './index.js';

import { describe, expect, it } from 'vitest';

import { deployId } from './index.js';

describe('deployId', () => {
  it('joins the app, the date and the time', () => {
    expect(deployId('orders', new Date('2026-11-16T14:35:52Z'))).toBe('orders-20261116-143552');
  });

  it('pads every part to its full width', () => {
    expect(deployId('orders', new Date('2026-01-02T03:04:05Z'))).toBe('orders-20260102-030405');
  });

  it('reads the date in UTC, across a day and a year boundary', () => {
    expect(deployId('orders', new Date('2026-12-31T23:30:00-02:00'))).toBe('orders-20270101-013000');
  });

  it('drops the milliseconds without rounding up', () => {
    expect(deployId('orders', new Date('2026-11-16T23:59:59.999Z'))).toBe('orders-20261116-235959');
  });

  it('keeps an app name that holds hyphens and digits', () => {
    expect(deployId('orders-api-2', new Date('2026-11-16T00:00:00Z'))).toBe('orders-api-2-20261116-000000');
  });

  it('leaves the date it is given unchanged', () => {
    const date = new Date('2026-11-16T14:35:52Z');
    deployId('orders', date);
    expect(date.toISOString()).toBe('2026-11-16T14:35:52.000Z');
  });

  it('throws a RangeError for an invalid date', () => {
    expect(() => deployId('orders', new Date('not a date'))).toThrow(RangeError);
  });
});

describe('the record types', () => {
  it('describe a deploy that stopped at a failed step', () => {
    const gap: Finding = { name: 'registry-login', status: 'gap', detail: 'the login was refused', fix: 'log in again' };
    const ok: Finding = { name: 'tag', status: 'ok', detail: 'the tag exists' };
    const check: StepRecord = { step: 'check', status: 'failed', summary: '1 gap', findings: [ok, gap], images: [] };
    const deploy: DeployRecord = {
      id: 'orders-20261116-143552',
      app: 'orders',
      tag: 'v1.4.0',
      status: 'failed',
      failedStep: 'check',
      steps: [check],
    };

    expect(JSON.parse(JSON.stringify(deploy))).toEqual(deploy);
  });

  it('refuse a name or a status outside their sets', () => {
    // @ts-expect-error -- not a step of this package
    const step: StepName = 'unknown';
    // @ts-expect-error -- a finding is ok, gap or warning
    const finding: Finding['status'] = 'failed';
    // @ts-expect-error -- a step is done, skipped or failed
    const status: StepRecord['status'] = 'ok';

    expect([step, finding, status]).toHaveLength(3);
  });
});
