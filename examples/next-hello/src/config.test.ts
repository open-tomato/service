import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig, SERVICE_ID } from './config.js';

const DATABASE_URL = 'postgres://fake-user:fake-password-abcd@example.com:5432/hello';
const QUOTES_URL = 'https://quotes.example.com';

function captureError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error('loadConfig did not throw');
}

describe('loadConfig', () => {
  it('reads the three keys and the service id', () => {
    const config = loadConfig({ DATABASE_URL, QUOTES_URL, START_MODE: 'lazy' });

    expect(config.serviceId).toBe(SERVICE_ID);
    expect(config.DATABASE_URL).toBe(DATABASE_URL);
    expect(config.QUOTES_URL).toBe(QUOTES_URL);
    expect(config.START_MODE).toBe('lazy');
  });

  it('defaults START_MODE to eager when unset or empty', () => {
    expect(loadConfig({ DATABASE_URL, QUOTES_URL }).START_MODE).toBe('eager');
    expect(loadConfig({ DATABASE_URL, QUOTES_URL, START_MODE: '' }).START_MODE).toBe('eager');
  });

  it('fills the base schema defaults', () => {
    const config = loadConfig({ DATABASE_URL, QUOTES_URL });

    expect(config.version).toBe('unknown');
    expect(config.dependencies).toEqual({});
  });

  it('names each missing key', () => {
    const error = captureError({});

    expect(error.keys).toEqual(['DATABASE_URL', 'QUOTES_URL']);
    expect(error.message).toBe('invalid env: DATABASE_URL, QUOTES_URL');
  });

  it('rejects an unknown START_MODE by key', () => {
    expect(captureError({ DATABASE_URL, QUOTES_URL, START_MODE: 'sometimes' }).keys).toEqual(['START_MODE']);
  });

  it('rejects a DATABASE_URL that is not postgres without echoing its value', () => {
    const bad = 'mysql://fake-user:fake-password-abcd@example.com/hello';
    const error = captureError({ DATABASE_URL: bad, QUOTES_URL });

    expect(error.keys).toEqual(['DATABASE_URL']);
    expect(error.message).not.toContain('fake-password-abcd');
    expect(error.message).not.toContain(bad);
  });

  it('rejects a QUOTES_URL that is not http', () => {
    expect(captureError({ DATABASE_URL, QUOTES_URL: 'ftp://quotes.example.com' }).keys).toEqual(['QUOTES_URL']);
  });
});
