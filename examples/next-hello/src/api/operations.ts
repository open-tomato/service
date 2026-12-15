import type { ZodObject, ZodType } from 'zod';

import {
  OpenApiDocumentResponseSchema,
  SwaggerUiAssetParamsSchema,
  SwaggerUiAssetResponseSchema,
  SwaggerUiPageResponseSchema,
} from './contracts/docs.js';
import { ListGreetingsResponseSchema } from './contracts/greetings.js';
import { RandomQuoteResponseSchema } from './contracts/quotes.js';

/** An HTTP method a route file can export, as Next.js names the export. */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * One operation of the API: one exported HTTP method of one route file under
 * `app/api/`. Next.js loads a route module on its first hit, so no route can
 * register itself; this entry is how the API document learns of it.
 */
export interface Operation {
  /** The method, as the route file exports it. */
  readonly method: HttpMethod;
  /**
   * The path, as the caller requests it, from the site root; a dynamic
   * segment, `[name]` in the route's directory, is written `{name}`.
   */
  readonly path: string;
  /** One line saying what the operation does. */
  readonly summary: string;
  /** The JSON body's contract; absent when the operation takes no body. */
  readonly request?: ZodType;
  /** The contract of the path's dynamic segments; absent when it has none. */
  readonly params?: ZodObject;
  /**
   * The contract of the success envelope's `data`; of the whole answer when
   * {@link Operation.enveloped} is `false`.
   */
  readonly response: ZodType;
  /**
   * Whether the success answer is the envelope around `response`; `true`
   * when absent. The API document and its page answer their content bare,
   * as Swagger UI reads it. A failure is always the failure envelope.
   */
  readonly enveloped?: boolean;
  /** The media types the success answer comes in; `application/json` alone when absent. */
  readonly mediaTypes?: readonly string[];
}

/** Every operation the example serves, one entry per exported method of each `app/api/**\/route.ts`. */
export const OPERATIONS: readonly Operation[] = [
  {
    method: 'GET',
    path: '/api/greetings',
    summary: 'List every greeting in the greetings table.',
    response: ListGreetingsResponseSchema,
  },
  {
    method: 'GET',
    path: '/api/quotes',
    summary: 'Fetch one random quote from the quotes upstream.',
    response: RandomQuoteResponseSchema,
  },
  {
    method: 'GET',
    path: '/api/openapi.json',
    summary: 'Answer this OpenAPI 3.1 document, as JSON.',
    response: OpenApiDocumentResponseSchema,
    enveloped: false,
  },
  {
    method: 'GET',
    path: '/api/docs',
    summary: 'Answer the Swagger UI page that renders this document.',
    response: SwaggerUiPageResponseSchema,
    enveloped: false,
    mediaTypes: ['text/html'],
  },
  {
    method: 'GET',
    path: '/api/docs/{asset}',
    summary: 'Answer one of the Swagger UI page\'s script and style files.',
    params: SwaggerUiAssetParamsSchema,
    response: SwaggerUiAssetResponseSchema,
    enveloped: false,
    mediaTypes: ['text/css', 'text/javascript'],
  },
];
