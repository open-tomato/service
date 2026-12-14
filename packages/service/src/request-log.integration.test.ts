import { describe, expect, it } from 'vitest';

import { requestHeaderFilter } from './request-log.js';
import { BaseServiceConfigSchema } from './schema.js';

describe('requestLog through BaseServiceConfigSchema', () => {
  it('filters headers by the parsed, lowercased lists', () => {
    const config = BaseServiceConfigSchema.parse({
      serviceId: 'orders',
      requestLog: {
        headers: {
          allow: ['User-Agent', 'Authorization'],
          deny: ['X-Tenant-Secret'],
          prefixes: ['X-Tenant-'],
        },
      },
    });
    const filter = requestHeaderFilter(config.requestLog);
    const input = {
      Authorization: 'Bearer fake-token-abcd',
      'X-Api-Key': 'fake-token-abcd',
      'X-Tenant-Secret': 'hidden',
      'X-Tenant-Id': 'acme',
      'User-Agent': 'curl/8',
      'X-Other': 'dropped',
    };
    const before = { ...input };

    expect(filter(input)).toEqual({
      authorization: '[redacted]',
      'x-api-key': '[redacted]',
      'x-tenant-id': 'acme',
      'user-agent': 'curl/8',
    });
    expect(input).toEqual(before);
  });
});
