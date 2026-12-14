import { describe, expect, it } from 'vitest';

import {
  CREDENTIAL_HEADERS,
  DEFAULT_REQUEST_HEADER_ALLOW,
  requestHeaderFilter,
  RequestLogConfigSchema,
} from './request-log.js';

describe('RequestLogConfigSchema', () => {
  it('rejects a header list that is not an array of strings', () => {
    expect(RequestLogConfigSchema.safeParse({ headers: { allow: 'user-agent' } }).success).toBe(false);
    expect(RequestLogConfigSchema.safeParse({ headers: { deny: [1] } }).success).toBe(false);
  });

  it('lowercases every header name at parse', () => {
    expect(RequestLogConfigSchema.parse({
      headers: { allow: ['User-Agent'], deny: ['X-Debug'], prefixes: ['X-Tenant-'] },
    })).toEqual({
      headers: { allow: ['user-agent'], deny: ['x-debug'], prefixes: ['x-tenant-'] },
    });
  });

  it('accepts an empty config', () => {
    expect(RequestLogConfigSchema.parse({})).toEqual({});
  });
});

describe('requestHeaderFilter', () => {
  it('redacts authorization even when allow lists it', () => {
    const filter = requestHeaderFilter({ headers: { allow: ['authorization'] } });

    expect(filter({ authorization: 'Bearer fake-token-abcd' })).toEqual({ authorization: '[redacted]' });
  });

  it('redacts every credential header, whatever its case', () => {
    const headers = Object.fromEntries(CREDENTIAL_HEADERS.map((name) => [name.toUpperCase(), 'fake-value']));
    const expected = Object.fromEntries(CREDENTIAL_HEADERS.map((name) => [name, '[redacted]']));

    expect(requestHeaderFilter()(headers)).toEqual(expected);
  });

  it('drops a header both prefixes and deny match', () => {
    const filter = requestHeaderFilter({ headers: { prefixes: ['x-tenant-'], deny: ['x-tenant-secret'] } });

    expect(filter({ 'x-tenant-secret': 'hidden' })).toEqual({});
  });

  it('drops a header allow names when deny names it too', () => {
    const filter = requestHeaderFilter({ headers: { allow: ['accept'], deny: ['accept'] } });

    expect(filter({ accept: 'text/html' })).toEqual({});
  });

  it('drops an unlisted header', () => {
    expect(requestHeaderFilter()({ 'x-debug': 'on' })).toEqual({});
  });

  it('keeps a custom header a prefix matches', () => {
    const filter = requestHeaderFilter({ headers: { prefixes: ['x-tenant-'] } });

    expect(filter({ 'x-tenant-id': 'acme', 'x-other': 'no' })).toEqual({ 'x-tenant-id': 'acme' });
  });

  it('keeps the default allow list with no config', () => {
    const headers = {
      'user-agent': 'curl/8',
      'content-type': 'application/json',
      'content-length': '12',
      accept: '*/*',
      host: 'api.example.com',
    };

    expect(requestHeaderFilter()(headers)).toEqual({
      'user-agent': 'curl/8',
      'content-type': 'application/json',
      'content-length': '12',
      accept: '*/*',
    });
    expect(DEFAULT_REQUEST_HEADER_ALLOW).toEqual(['user-agent', 'content-type', 'content-length', 'accept']);
  });

  it('replaces the default allow list with the one given', () => {
    const filter = requestHeaderFilter({ headers: { allow: ['host'] } });

    expect(filter({ host: 'api.example.com', accept: '*/*' })).toEqual({ host: 'api.example.com' });
  });

  it('matches names without regard to case and gives them lowercased', () => {
    const filter = requestHeaderFilter({ headers: { allow: ['User-Agent'], prefixes: ['X-Tenant-'] } });

    expect(filter({ 'USER-AGENT': 'curl/8', 'X-Tenant-Id': 'acme', Authorization: 'fake-token-abcd' })).toEqual({
      'user-agent': 'curl/8',
      'x-tenant-id': 'acme',
      authorization: '[redacted]',
    });
  });

  it('never changes its input', () => {
    const headers = { Authorization: 'fake-token-abcd', 'x-debug': 'on', accept: '*/*' };
    const before = { ...headers };

    requestHeaderFilter()(headers);

    expect(headers).toEqual(before);
  });
});
