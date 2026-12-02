/**
 * shared/amazon-item-filings.ts
 *
 * The two secrets behind Amazon items filing (#96), and who writes each:
 *  - `amazon_item_filings`: the categories the person chose for Amazon item titles (newest last, newest 200 kept).
 *    Written by the Telegram Change and Undo/Redo; read by the filer, which answers from it before asking the model.
 *  - `amazon_item_attempts`: unusable model answers per tx key. Written only by the filer, pruned to the tx keys the
 *    current sweep saw, so it cannot grow.
 * Both are read tolerantly: a damaged secret is an empty one, never an error.
 */
import type { ItemFiling } from './receipt-categories.js';

export const AMAZON_ITEM_FILINGS_SECRET_KEY = 'amazon_item_filings';
export const AMAZON_ITEM_ATTEMPTS_SECRET_KEY = 'amazon_item_attempts';
export const AMAZON_ITEM_FILINGS_LIMIT = 200;
/** Unusable model answers per charge before it is left for the person. */
export const AMAZON_ITEM_MAX_ATTEMPTS = 3;

const isFiling = (f: unknown): f is ItemFiling => !!f && typeof (f as ItemFiling).text === 'string' && typeof (f as ItemFiling).categoryId === 'string';

export function parseAmazonItemFilings(raw: string | null | undefined): ItemFiling[] {
  try {
    const v = JSON.parse(raw ?? '');
    return Array.isArray(v) ? v.filter(isFiling).map((f) => ({ text: f.text, categoryId: f.categoryId })) : [];
  } catch {
    return [];
  }
}

export const withAmazonItemFiling = (list: readonly ItemFiling[], f: ItemFiling): ItemFiling[] =>
  [...list, { text: f.text, categoryId: f.categoryId }].slice(-AMAZON_ITEM_FILINGS_LIMIT);

/** Forgets only the newest exact match (what an Undo of one Change stored). */
export function withoutAmazonItemFiling(list: readonly ItemFiling[], f: ItemFiling): ItemFiling[] {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].text === f.text && list[i].categoryId === f.categoryId) return [...list.slice(0, i), ...list.slice(i + 1)];
  }
  return [...list];
}

export function parseAmazonItemAttempts(raw: string | null | undefined): Record<string, number> {
  try {
    const v = JSON.parse(raw ?? '');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => Number.isInteger(e[1]) && (e[1] as number) > 0));
  } catch {
    return {};
  }
}
