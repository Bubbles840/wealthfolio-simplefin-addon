import { describe, it, expect } from 'vitest';
import {
  AMAZON_ITEM_FILINGS_LIMIT, parseAmazonItemAttempts, parseAmazonItemFilings, withAmazonItemFiling, withoutAmazonItemFiling,
} from './amazon-item-filings.js';

describe('amazon_item_filings', () => {
  it('reads a damaged or missing list as empty, and skips entries that are not filings', () => {
    expect(parseAmazonItemFilings(null)).toEqual([]);
    expect(parseAmazonItemFilings('{oops')).toEqual([]);
    expect(parseAmazonItemFilings(JSON.stringify([{ text: 'Boots', categoryId: 'c' }, { text: 3 }, null])))
      .toEqual([{ text: 'Boots', categoryId: 'c' }]);
  });

  it('appends a correction newest last and keeps the newest 200', () => {
    const many = Array.from({ length: AMAZON_ITEM_FILINGS_LIMIT }, (_, i) => ({ text: `t${i}`, categoryId: 'c' }));
    const next = withAmazonItemFiling(many, { text: 'Boots', categoryId: 'c-clo' });
    expect(next).toHaveLength(200);
    expect(next[0].text).toBe('t1');
    expect(next[199]).toEqual({ text: 'Boots', categoryId: 'c-clo' });
  });

  it('forgets only the newest exact match', () => {
    const list = [{ text: 'Boots', categoryId: 'c-clo' }, { text: 'Boots', categoryId: 'c-sho' }, { text: 'Boots', categoryId: 'c-clo' }];
    expect(withoutAmazonItemFiling(list, { text: 'Boots', categoryId: 'c-clo' }))
      .toEqual([{ text: 'Boots', categoryId: 'c-clo' }, { text: 'Boots', categoryId: 'c-sho' }]);
  });
});

describe('amazon_item_attempts', () => {
  it('reads counts per tx key, dropping anything else', () => {
    expect(parseAmazonItemAttempts(JSON.stringify({ a: 2, b: 'x', c: -1 }))).toEqual({ a: 2 });
    expect(parseAmazonItemAttempts('[1]')).toEqual({});
    expect(parseAmazonItemAttempts(null)).toEqual({});
  });
});
