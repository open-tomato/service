import type { Operation } from './operations.js';
import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import type { ZodType } from 'zod';

import { OpenApiGeneratorV31, OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

import { OPERATIONS } from './operations.js';

/** The OpenAPI document {@link buildOpenApiDocument} answers. */
export type OpenApiDocument = ReturnType<OpenApiGeneratorV31['generateDocument']>;

/** The OpenAPI version the document declares. */
export const OPENAPI_VERSION = '3.1.0';

/** The document's title, unless the caller names another. */
export const DEFAULT_TITLE = 'next-hello';

/** The media type every request body and every answer is sent as. */
const JSON_MEDIA_TYPE = 'application/json';

/**
 * The failure envelope, `{ success: false, error: { name, message } }`, as
 * `src/api/envelope.ts` answers it.
 */
export const FailureEnvelopeSchema = z.object({
  success: z.literal(false),
  error: z.object({
    name: z.string().describe('The core error class\'s name, or a generic one.'),
    message: z.string().describe('A message safe to show the caller; generic for a 5xx.'),
  }),
}).describe('The answer of a failed request.');

/** What {@link buildOpenApiDocument} builds the document from. */
export interface BuildOpenApiOptions {
  /** The API's version, shown in the document's `info`. */
  readonly version: string;
  /** The document's title; {@link DEFAULT_TITLE} when absent. */
  readonly title?: string;
  /** The operations to describe; {@link OPERATIONS} when absent. */
  readonly operations?: readonly Operation[];
}

/** The success envelope, `{ success: true, data }`, around the operation's contract. */
function successEnvelope(data: ZodType): ZodType {
  return z.object({ success: z.literal(true), data }).describe('The answer of a successful request.');
}

/** The route config of one operation: its success answer, its failure answer and its body, if any. */
function routeOf(operation: Operation): RouteConfig {
  const route: RouteConfig = {
    method: operation.method.toLowerCase() as RouteConfig['method'],
    path: operation.path,
    summary: operation.summary,
    responses: {
      200: {
        description: 'The success envelope.',
        content: { [JSON_MEDIA_TYPE]: { schema: successEnvelope(operation.response) } },
      },
      default: {
        description: 'The failure envelope, with the error\'s status.',
        content: { [JSON_MEDIA_TYPE]: { schema: FailureEnvelopeSchema } },
      },
    },
  };
  return operation.request === undefined
    ? route
    : { ...route, request: { body: { required: true, content: { [JSON_MEDIA_TYPE]: { schema: operation.request } } } } };
}

/**
 * Builds the OpenAPI 3.1 document of the API from the static operations
 * list: one path item per operation, its 200 answer the success envelope
 * around the operation's contract, its `default` answer the failure envelope,
 * and its request body, when it takes one, the request contract.
 *
 * @param options - The version, and the title and operations when not the defaults.
 * @returns The document, a plain object serialisable as JSON.
 * @throws Error when two operations share a method and a path.
 */
export function buildOpenApiDocument(options: BuildOpenApiOptions): OpenApiDocument {
  const operations = options.operations ?? OPERATIONS;
  const seen = new Set<string>();
  const registry = new OpenAPIRegistry();
  for (const operation of operations) {
    const key = `${operation.method} ${operation.path}`;
    if (seen.has(key)) {
      throw new Error(`two operations share ${key}`);
    }
    seen.add(key);
    registry.registerPath(routeOf(operation));
  }
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: OPENAPI_VERSION,
    info: { title: options.title ?? DEFAULT_TITLE, version: options.version },
  });
}
