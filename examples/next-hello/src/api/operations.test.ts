import { describe, expect, it } from 'vitest';
import { ZodType } from 'zod';

import { OPERATIONS } from './operations.js';

describe('OPERATIONS', () => {
  it('lists the API routes the example serves', () => {
    expect(OPERATIONS.map((operation) => `${operation.method} ${operation.path}`))
      .toEqual(['GET /api/greetings', 'GET /api/quotes', 'GET /api/openapi.json', 'GET /api/docs', 'GET /api/docs/{asset}']);
  });

  it.each(OPERATIONS.map((operation) => [`${operation.method} ${operation.path}`, operation] as const))(
    '%s has a summary and an output schema',
    (_key, operation) => {
      expect(operation.summary.trim()).not.toBe('');
      expect(operation.response).toBeInstanceOf(ZodType);
    },
  );

  it('names each method and path once', () => {
    const keys = OPERATIONS.map((operation) => `${operation.method} ${operation.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('gives a dynamic segment a params contract with its name', () => {
    for (const operation of OPERATIONS) {
      const segments = [...operation.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
      expect(Object.keys(operation.params?.shape ?? {})).toEqual(segments);
    }
  });

  it('serves every path under /api/', () => {
    for (const operation of OPERATIONS) {
      expect(operation.path).toMatch(/^\/api\//);
    }
  });
});
