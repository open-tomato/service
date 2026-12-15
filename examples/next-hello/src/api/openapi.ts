import type { Operation } from './operations.js';
import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import type { ZodType } from 'zod';

import { OpenApiGeneratorV31, OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

import packageJson from '../../package.json';

import { OPERATIONS } from './operations.js';

/** The OpenAPI document {@link buildOpenApiDocument} answers. */
export type OpenApiDocument = ReturnType<OpenApiGeneratorV31['generateDocument']>;

/** The OpenAPI version the document declares. */
export const OPENAPI_VERSION = '3.1.0';

/** The API's version: the example's own, from its `package.json`. */
export const API_VERSION: string = packageJson.version;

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

/** The schema of an operation's success answer: the envelope around its contract, or the contract bare. */
function successSchema(operation: Operation): ZodType {
  return operation.enveloped === false
    ? operation.response
    : successEnvelope(operation.response);
}

/** The route config of one operation: its success answer, its failure answer, its path parameters and its body, if any. */
function routeOf(operation: Operation): RouteConfig {
  const schema = successSchema(operation);
  const mediaTypes = operation.mediaTypes ?? [JSON_MEDIA_TYPE];
  const route: RouteConfig = {
    method: operation.method.toLowerCase() as RouteConfig['method'],
    path: operation.path,
    summary: operation.summary,
    responses: {
      200: {
        description: operation.enveloped === false
          ? 'The answer itself, with no envelope.'
          : 'The success envelope.',
        content: Object.fromEntries(mediaTypes.map((mediaType) => [mediaType, { schema }])),
      },
      default: {
        description: 'The failure envelope, with the error\'s status.',
        content: { [JSON_MEDIA_TYPE]: { schema: FailureEnvelopeSchema } },
      },
    },
  };
  const body = operation.request === undefined
    ? undefined
    : { required: true, content: { [JSON_MEDIA_TYPE]: { schema: operation.request } } };
  return body === undefined && operation.params === undefined
    ? route
    : { ...route, request: { params: operation.params, body } };
}

/**
 * Builds the OpenAPI 3.1 document of the API from the static operations
 * list: one path item per operation, its 200 answer the success envelope
 * around the operation's contract, its `default` answer the failure envelope,
 * and its request body, when it takes one, the request contract. An
 * operation that answers bare (`enveloped: false`) has its contract as the
 * 200 answer, in each of its media types; a dynamic segment's contract
 * becomes the path's parameters.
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
