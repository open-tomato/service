import type { Operation } from './operations.js';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import packageJson from '../../package.json';

import { API_VERSION, buildOpenApiDocument, DEFAULT_TITLE, OPENAPI_VERSION } from './openapi.js';
import { OPERATIONS } from './operations.js';

/** The version the tests build the document at. */
const VERSION = '1.2.3';

/** A schema as the document holds it, read loosely. */
interface JsonSchema {
  readonly type?: string;
  readonly description?: string;
  readonly properties?: Record<string, JsonSchema>;
  readonly required?: readonly string[];
}

/** One operation of the document, read loosely. */
interface DocumentOperation {
  readonly summary?: string;
  readonly parameters?: readonly { readonly name: string; readonly in: string; readonly required?: boolean; readonly schema?: { readonly enum?: readonly string[] } }[];
  readonly requestBody?: { readonly required?: boolean; readonly content: Record<string, { readonly schema: JsonSchema }> };
  readonly responses: Record<string, { readonly description: string; readonly content: Record<string, { readonly schema: JsonSchema }> }>;
}

/** The document operation at `method` and `path`, failing the test when it is absent. */
function operationAt(document: ReturnType<typeof buildOpenApiDocument>, method: string, path: string): DocumentOperation {
  const item = document.paths?.[path] as Record<string, DocumentOperation> | undefined;
  const operation = item?.[method];
  if (operation === undefined) {
    throw new Error(`no ${method} ${path} in the document`);
  }
  return operation;
}

/** A body-taking operation, which no example route has yet. */
const ECHO: Operation = {
  method: 'POST',
  path: '/api/echo',
  summary: 'Echo the body.',
  request: z.object({ text: z.string().describe('What to echo.') }),
  response: z.object({ text: z.string() }),
};

describe('buildOpenApiDocument', () => {
  it('declares OpenAPI 3.1 with the title and the version', () => {
    const document = buildOpenApiDocument({ version: VERSION });
    expect(document.openapi).toBe(OPENAPI_VERSION);
    expect(OPENAPI_VERSION).toMatch(/^3\.1\./);
    expect(document.info).toEqual({ title: DEFAULT_TITLE, version: VERSION });
    expect(buildOpenApiDocument({ version: VERSION, title: 'other' }).info.title).toBe('other');
  });

  it.each(OPERATIONS.filter((operation) => operation.enveloped !== false)
    .map((operation) => [`${operation.method} ${operation.path}`, operation] as const))(
    '%s appears with its summary and an output schema in the success envelope',
    (_key, operation) => {
      const found = operationAt(buildOpenApiDocument({ version: VERSION }), operation.method.toLowerCase(), operation.path);
      expect(found.summary).toBe(operation.summary);
      const schema = found.responses['200']?.content['application/json']?.schema;
      expect(schema?.required).toEqual(['success', 'data']);
      expect(schema?.properties?.data?.description).toBe(operation.response.description);
    },
  );

  it.each(OPERATIONS.filter((operation) => operation.enveloped === false)
    .map((operation) => [`${operation.method} ${operation.path}`, operation] as const))(
    '%s appears with its summary and its output schema bare, in each of its media types',
    (_key, operation) => {
      const found = operationAt(buildOpenApiDocument({ version: VERSION }), operation.method.toLowerCase(), operation.path);
      expect(found.summary).toBe(operation.summary);
      const content = found.responses['200']?.content ?? {};
      expect(Object.keys(content)).toEqual(operation.mediaTypes ?? ['application/json']);
      for (const { schema } of Object.values(content)) {
        expect(schema.description).toBe(operation.response.description);
        expect(schema.properties?.success).toBeUndefined();
      }
    },
  );

  it('describes the document route\'s answer as the document, with no envelope', () => {
    const schema = operationAt(buildOpenApiDocument({ version: VERSION }), 'get', '/api/openapi.json')
      .responses['200']?.content['application/json']?.schema;
    expect(schema?.required).toEqual(['openapi', 'info', 'paths']);
  });

  it('declares a dynamic segment as a required path parameter with its allowed values', () => {
    const parameters = operationAt(buildOpenApiDocument({ version: VERSION }), 'get', '/api/docs/{asset}').parameters;
    expect(parameters).toEqual([expect.objectContaining({ name: 'asset', in: 'path', required: true })]);
    expect(parameters?.[0]?.schema?.enum).toEqual(['swagger-ui.css', 'swagger-ui-bundle.js']);
    expect(operationAt(buildOpenApiDocument({ version: VERSION }), 'get', '/api/quotes').parameters).toBeUndefined();
  });

  it('answers every operation\'s failure with the failure envelope', () => {
    const document = buildOpenApiDocument({ version: VERSION });
    for (const operation of OPERATIONS) {
      const schema = operationAt(document, operation.method.toLowerCase(), operation.path)
        .responses.default?.content['application/json']?.schema;
      expect(schema?.required).toEqual(['success', 'error']);
      expect(schema?.properties?.error?.required).toEqual(['name', 'message']);
    }
  });

  it('holds exactly the listed paths', () => {
    expect(Object.keys(buildOpenApiDocument({ version: VERSION }).paths ?? {}).sort())
      .toEqual(OPERATIONS.map((operation) => operation.path).sort());
  });

  it('carries the field descriptions of the contracts', () => {
    const schema = operationAt(buildOpenApiDocument({ version: VERSION }), 'get', '/api/quotes')
      .responses['200']?.content['application/json']?.schema;
    expect(schema?.properties?.data?.properties?.author?.description).toBe('Who the quote is attributed to.');
  });

  it('writes a request body only for an operation that takes one', () => {
    const document = buildOpenApiDocument({ version: VERSION, operations: [...OPERATIONS, ECHO] });
    const echo = operationAt(document, 'post', '/api/echo');
    expect(echo.requestBody?.required).toBe(true);
    expect(echo.requestBody?.content['application/json']?.schema.properties?.text?.description).toBe('What to echo.');
    expect(operationAt(document, 'get', '/api/greetings').requestBody).toBeUndefined();
  });

  it('takes the API version from the example\'s package.json', () => {
    expect(API_VERSION).toBe(packageJson.version);
  });

  it('refuses two operations at one method and path', () => {
    expect(() => buildOpenApiDocument({ version: VERSION, operations: [ECHO, { ...ECHO, summary: 'again' }] }))
      .toThrow('two operations share POST /api/echo');
  });

  it('serialises as JSON', () => {
    const document = buildOpenApiDocument({ version: VERSION });
    expect(JSON.parse(JSON.stringify(document))).toEqual(document);
  });
});
