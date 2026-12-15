import { describe, expect, it } from 'vitest';

import { RandomQuoteResponseSchema } from './quotes.js';

describe('RandomQuoteResponseSchema', () => {
  it('accepts a quote', () => {
    expect(RandomQuoteResponseSchema.parse({ text: 'stub-quote-1', author: 'stub-author-1' }))
      .toEqual({ text: 'stub-quote-1', author: 'stub-author-1' });
  });

  it.each([
    ['an empty text', { text: '', author: 'stub-author-1' }],
    ['an empty author', { text: 'stub-quote-1', author: '' }],
    ['a missing author', { text: 'stub-quote-1' }],
    ['a numeric text', { text: 1, author: 'stub-author-1' }],
    ['a null author', { text: 'stub-quote-1', author: null }],
  ])('refuses a quote with %s', (_label, quote) => {
    expect(RandomQuoteResponseSchema.safeParse(quote).success).toBe(false);
  });

  it('drops a field the contract does not name', () => {
    expect(RandomQuoteResponseSchema.parse({ text: 'stub-quote-1', author: 'stub-author-1', id: 'stub-id-1' }))
      .toEqual({ text: 'stub-quote-1', author: 'stub-author-1' });
  });

  it('describes each field, for the API document', () => {
    expect(RandomQuoteResponseSchema.shape.text.description).toBe('The quote itself.');
    expect(RandomQuoteResponseSchema.shape.author.description).toBe('Who the quote is attributed to.');
    expect(RandomQuoteResponseSchema.description).toBe('One random quote.');
  });
});
