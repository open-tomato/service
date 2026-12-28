import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { restoreEnv, stubEnv } from './stub-env.js';

const SET = 'STUB_ENV_TEST_SET';
const UNSET = 'STUB_ENV_TEST_UNSET';

describe('stubEnv and restoreEnv', () => {
  beforeEach(() => {
    process.env[SET] = 'earlier';
    delete process.env[UNSET];
  });

  afterEach(() => {
    restoreEnv();
    delete process.env[SET];
    delete process.env[UNSET];
  });

  it('sets a variable, then gives it back its earlier value', () => {
    stubEnv(SET, 'stubbed');
    expect(process.env[SET]).toBe('stubbed');

    restoreEnv();
    expect(process.env[SET]).toBe('earlier');
  });

  it('removes a variable that was unset before', () => {
    stubEnv(UNSET, 'stubbed');
    expect(process.env[UNSET]).toBe('stubbed');

    restoreEnv();
    expect(UNSET in process.env).toBe(false);
  });

  it('removes a set variable when given undefined, then brings it back', () => {
    stubEnv(SET, undefined);
    expect(SET in process.env).toBe(false);

    restoreEnv();
    expect(process.env[SET]).toBe('earlier');
  });

  it('returns a variable stubbed twice to its first value', () => {
    stubEnv(SET, 'first stub');
    stubEnv(SET, 'second stub');
    expect(process.env[SET]).toBe('second stub');

    restoreEnv();
    expect(process.env[SET]).toBe('earlier');
  });

  it('changes nothing on a second restore', () => {
    stubEnv(SET, 'stubbed');
    stubEnv(UNSET, 'stubbed');
    restoreEnv();
    process.env[SET] = 'set after the restore';
    process.env[UNSET] = 'set after the restore';

    restoreEnv();
    expect(process.env[SET]).toBe('set after the restore');
    expect(process.env[UNSET]).toBe('set after the restore');
  });
});
