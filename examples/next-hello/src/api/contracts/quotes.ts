import { z } from 'zod';

import { QuoteSchema } from '../../service/quotes-client.js';

/**
 * The `data` of `GET /api/quotes`: one random quote from the upstream. Its
 * fields keep the client's own checks, `QuoteSchema`'s, so the route and the
 * client cannot disagree on what a quote is; the contract adds the
 * descriptions the API document shows. The route takes no input, so the
 * contract has no request schema.
 */
export const RandomQuoteResponseSchema = z.object({
  text: QuoteSchema.shape.text.describe('The quote itself.'),
  author: QuoteSchema.shape.author.describe('Who the quote is attributed to.'),
}).describe('One random quote.');

/** A parsed `GET /api/quotes` answer. */
export type RandomQuoteResponse = z.output<typeof RandomQuoteResponseSchema>;
