import { describe, expect, it } from 'vitest';

import { vercel } from './vercel.js';

/** An environment reader over a fixed set of variables. */
function envOf(vars: Readonly<Record<string, string>> = {}): (name: string) => string | undefined {
  return (name) => vars[name];
}

describe('vercel', () => {
  it('maps the commit, the deployment and the environment', () => {
    const env = envOf({
      VERCEL_GIT_COMMIT_SHA: '9f1c2ab',
      VERCEL_DEPLOYMENT_ID: 'dpl_42',
      VERCEL_ENV: 'preview',
    });
    expect(vercel(env)).toEqual({ revision: '9f1c2ab', deployId: 'dpl_42', environment: 'preview' });
  });

  it('answers only the fields whose variable is set', () => {
    expect(vercel(envOf({ VERCEL_ENV: 'production' }))).toEqual({ environment: 'production' });
  });

  it('answers nothing outside Vercel', () => {
    expect(vercel(envOf({ HOSTNAME: 'laptop' }))).toBeUndefined();
  });

  it('is named vercel, for the warn line of a skipped detector', () => {
    expect(vercel.name).toBe('vercel');
  });
});
