import type { ZodType } from 'zod';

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
  /** The path, as the caller requests it, from the site root. */
  readonly path: string;
  /** One line saying what the operation does. */
  readonly summary: string;
  /** The JSON body's contract; absent when the operation takes no body. */
  readonly request?: ZodType;
  /** The contract of the success envelope's `data`. */
  readonly response: ZodType;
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
];
