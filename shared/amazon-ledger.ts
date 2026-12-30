/**
 * shared/amazon-ledger.ts
 *
 * Remembering parsed Amazon orders, and deciding which bank charge each one is.
 *
 * Separate from the parsing in `./amazon.js` because the two fail differently and
 * are read by different hosts: the companion parses mail, both hosts read the
 * ledger. Host-agnostic — persistence is the caller's (an addon secret).
 */

import type { AmazonItem, AmazonOrderRecord } from './amazon.js';

/** A parsed order, plus what has happened to it since. */
export interface AmazonLedgerRecord extends AmazonOrderRecord {
  /** ISO date of the EMAIL, which is the anchor the ±window is measured from. */
  emailDate: string;
  /**
   * The `accountTxKey` this order was applied to, once one matched.
   *
   * Records are consumed rather than deleted so re-parsing the same message is
   * idempotent and so a later sync recognises the charge it already enriched
   * instead of treating it as a second candidate.
   */
  consumedBy?: string;
  /**
   * Per-item consumption for multi-item shipments charged separately per item
   * (e.g. Subscribe & Save, #101): maps the item's 0-based index (as a decimal
   * string) to the `accountTxKey` that consumed it. Absent on whole-order
   * matches and legacy ledger records.
   */
  consumedItems?: Record<string, string>;
}

/** The ledger as it is stored: keyed for idempotence, not ordered. */
export type AmazonLedger = Record<string, AmazonLedgerRecord>;

/**
 * The secret both syncers read the ledger from.
 *
 * Named here rather than in each host's key map because the companion WRITES it
 * (it reads the mailbox) and the addon READS it — a typo in either would look like
 * "Amazon categorization silently does nothing", the hardest kind of bug to notice.
 */
export const AMAZON_LEDGER_SECRET_KEY = 'amazon_order_ledger';

/**
 * Amazon's card descriptors. Deliberately narrow.
 *
 * A false positive here does no damage on its own — a non-Amazon charge simply
 * finds no ledger record — but it widens the amount-collision surface for nothing,
 * so only Amazon's actual retail descriptors are listed. `AMAZON WEB SERVICES` and
 * `Amazon Prime` are absent on purpose: neither produces an order email, so
 * matching them could only ever be wrong.
 */
const AMAZON_DESCRIPTOR = /\b(?:amazon|amzn)\b/i;

const AWS_OR_SUBSCRIPTION = /web\s*services|\baws\b|prime\s*video|amazon\s*prime|kindle\s*unltd/i;

/** Whether a bank description looks like an Amazon retail purchase. */
export function isAmazonDescription(description: string | null | undefined): boolean {
  const d = description ?? '';
  if (AWS_OR_SUBSCRIPTION.test(d)) return false;
  return AMAZON_DESCRIPTOR.test(d);
}

/**
 * Ledger key.
 *
 * Includes `kind` so a confirmation and its later shipment notice both persist —
 * they can disagree on the total (a split shipment charges per parcel) and either
 * one may be the figure the bank shows. See `matchAmazonCharge` for why holding
 * both does NOT make the order ambiguous.
 */
function ledgerKey(r: AmazonOrderRecord): string {
  return `${r.orderId}|${r.kind}|${r.totalCents}`;
}

/** Default matching window, in days either side of the email. */
export const AMAZON_MATCH_WINDOW_DAYS = 5;
/** How long an unmatched record is kept before it is assumed never to match. */
export const AMAZON_LEDGER_RETENTION_DAYS = 90;
/**
 * Cents tolerance for per-item matching on multi-item `shipped` records
 * charged per item (#101): covers sales-tax rounding differences between a
 * single line's proportional share of `totalCents` and the individual card
 * charge.
 */
export const AMAZON_PER_ITEM_TOLERANCE_CENTS = 2;

const DAY_MS = 86_400_000;
const CANONICAL_INDEX = /^(0|[1-9]\d*)$/;

/**
 * Validate persisted per-item ownership on a ledger record.
 *
 * Returns `'corrupt'` if `consumedItems` is malformed (non-plain object,
 * non-canonical index key, out-of-range index, empty/non-string txKey,
 * duplicate txKey in the same record) or coexists with `consumedBy`.
 * Corrupt records are quarantined from both matching and automatic filing.
 */
function readConsumedItems(rec: AmazonLedgerRecord): Map<number, string> | 'corrupt' {
  const raw = (rec as { consumedItems?: unknown }).consumedItems;
  if (raw === undefined) return new Map();
  if (rec.consumedBy) return 'corrupt';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'corrupt';
  const itemsLen = rec.items?.length ?? 0;
  const out = new Map<number, string>();
  const owners = new Set<string>();
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!CANONICAL_INDEX.test(k)) return 'corrupt';
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= itemsLen) return 'corrupt';
    if (typeof v !== 'string' || v.length === 0) return 'corrupt';
    if (owners.has(v)) return 'corrupt';
    owners.add(v);
    out.set(idx, v);
  }
  return out;
}

function hasConsumedItems(rec: AmazonLedgerRecord): boolean {
  const parsed = readConsumedItems(rec);
  return parsed === 'corrupt' || parsed.size > 0;
}

/**
 * Fold newly parsed orders into the ledger.
 *
 * Idempotent by key: re-reading a message that was already ingested — which
 * happens whenever a mailbox is re-scanned — updates nothing and in particular
 * does not resurrect a consumed record as a fresh candidate.
 */
export function mergeAmazonOrders(
  ledger: AmazonLedger,
  records: AmazonOrderRecord[],
  emailDate: string,
): { ledger: AmazonLedger; added: number } {
  const next: AmazonLedger = { ...ledger };
  let added = 0;
  for (const r of records) {
    const key = ledgerKey(r);
    if (next[key]) continue;
    next[key] = { ...r, emailDate };
    added += 1;
  }
  return { ledger: next, added };
}

/** Drop records older than the retention window, matched or not. */
export function pruneAmazonLedger(
  ledger: AmazonLedger,
  nowMs: number,
  days = AMAZON_LEDGER_RETENTION_DAYS,
): { ledger: AmazonLedger; removed: number } {
  const cutoff = nowMs - days * DAY_MS;
  const next: AmazonLedger = {};
  let removed = 0;
  for (const [key, rec] of Object.entries(ledger)) {
    const t = Date.parse(rec.emailDate);
    if (Number.isFinite(t) && t < cutoff) { removed += 1; continue; }
    next[key] = rec;
  }
  return { ledger: next, removed };
}

/**
 * Drop the confirmation records of orders Amazon says were cancelled.
 *
 * A cancelled order's confirmation total will never be charged, but it would
 * sit in the ledger for 90 days as a candidate — and an unrelated Amazon charge
 * of the same amount inside the window would take its label. Only `ordered`
 * records go, and only unconsumed ones: a shipment record means a charge
 * happened, and a consumed record has already found its charge.
 */
export function retireCancelledOrders(
  ledger: AmazonLedger,
  orderIds: readonly string[],
): { ledger: AmazonLedger; removed: number } {
  if (orderIds.length === 0) return { ledger, removed: 0 };
  const next: AmazonLedger = {};
  let removed = 0;
  for (const [key, rec] of Object.entries(ledger)) {
    if (orderIds.includes(rec.orderId) && rec.kind === 'ordered' && !rec.consumedBy && !hasConsumedItems(rec)) {
      removed += 1;
      continue;
    }
    next[key] = rec;
  }
  return { ledger: next, removed };
}

export interface AmazonChargeQuery {
  /** The bank's description for the charge. */
  description: string;
  /** Magnitude in cents — sign is the caller's business. */
  amountCents: number;
  /** When the charge posted, epoch ms. */
  postedMs: number;
  /** `accountTxKey(sfAccountId, txId)` — the identity a match is recorded against. */
  txKey: string;
  /** Money direction (`'out'` for purchases, `'in'` for refunds). Per-item
   *  matching only consumes purchase outflows so refunds never claim items. */
  direction?: 'out' | 'in';
}

/** The label part of an items note: the text after ` · Amazon: `. */
export const AMAZON_ITEMS_LABEL_PREFIX = 'items — ';
/** What an items note carries between the bank text and the titles. */
export const AMAZON_ITEMS_NOTE_MARK = ' · Amazon: items — ';
/** A title is cut to this many characters in a note, at a word boundary. */
export const AMAZON_NOTE_TITLE_CHARS = 60;
/** A note lists at most this many titles, then `+ N more`. */
export const AMAZON_NOTE_TITLES = 3;

export const isAmazonItemsLabel = (label: string): boolean => label.startsWith(AMAZON_ITEMS_LABEL_PREFIX);

/** One item title, made safe for a note and cut short. */
export function amazonNoteTitle(title: string): string {
  const clean = title.replace(/[·|\u0000-\u001f\u007f]/g, '-').replace(/\s+/g, ' ').trim();
  if (clean.length <= AMAZON_NOTE_TITLE_CHARS) return clean;
  const space = clean.slice(0, AMAZON_NOTE_TITLE_CHARS + 1).lastIndexOf(' ');
  return (space > 0 ? clean.slice(0, space) : clean.slice(0, AMAZON_NOTE_TITLE_CHARS)).replace(/[\s,;:-]+$/, '');
}

/** The titles an items note lists: at most three, then `+ N more`. */
export function amazonItemsNote(items: ReadonlyArray<Pick<AmazonItem, 'title'>>): string {
  const shown = items.slice(0, AMAZON_NOTE_TITLES).map((i) => amazonNoteTitle(i.title));
  const more = items.length - shown.length;
  return [...shown, ...(more > 0 ? [`${more} more`] : [])].join(' + ');
}

export interface AmazonMatch {
  orderId: string;
  labels: string[];
  /** Amazon withheld part of the category list (`…, and other items`). */
  partial?: boolean;
  /** The item lines of the order, when its email carried them (#96). */
  items?: AmazonItem[];
  /** Every ledger key that describes this order, so all of them can be consumed. */
  keys: string[];
  /**
   * Present only on a per-item match (#101): maps each key in `keys` to the
   * matched item's 0-based index in that record's `items` array, so
   * `consumeAmazonMatch` consumes only that item and leaves the rest of the
   * shipment live for their own charges.
   */
  itemIndexByKey?: Record<string, number>;
}

function itemIdentity(item: AmazonItem): string {
  return `${item.title}\u0000${item.quantity}\u0000${item.unitCents}`;
}

function itemListSignature(items: readonly AmazonItem[]): string {
  return items.map(itemIdentity).join('\u0001');
}

/** Extract every non-empty string txKey mentioned by a corrupt record so both
 *  matching and filing quarantine those keys consistently. */
function corruptReferencedTxKeys(rec: AmazonLedgerRecord): string[] {
  const keys: string[] = [];
  if (typeof rec.consumedBy === 'string' && rec.consumedBy.length > 0) keys.push(rec.consumedBy);
  const raw = (rec as { consumedItems?: unknown }).consumedItems;
  if (Array.isArray(raw)) {
    for (const v of raw) {
      if (typeof v === 'string' && v.length > 0) keys.push(v);
    }
  } else if (raw && typeof raw === 'object') {
    for (const v of Object.values(raw as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length > 0) keys.push(v);
    }
  }
  return keys;
}

/**
 * Map each consumed `txKey` in the ledger to the Amazon item line(s) that
 * charge paid for: all items of a whole-order match (`consumedBy`), or the
 * single matched item of a per-item match (`consumedItems`, #101).
 *
 * Equivalent duplicate notices (same order, same ownership mode, same items)
 * are deduplicated so items are never counted twice. Corrupt records quarantine
 * every txKey they reference, and conflicting owners (different orders, modes,
 * or item lists) are omitted (fail closed) rather than silently picking one.
 */
export function amazonItemsByTxKey(ledger: AmazonLedger): Map<string, AmazonItem[]> {
  const itemsByKey = new Map<string, AmazonItem[]>();
  const ownerByKey = new Map<string, { mode: 'whole' | 'item'; orderId: string; itemSig?: string }>();
  const conflicted = new Set<string>();

  const markConflicted = (txKey: string) => {
    conflicted.add(txKey);
    itemsByKey.delete(txKey);
  };

  const recordOwner = (txKey: string, mode: 'whole' | 'item', orderId: string, items?: AmazonItem[]) => {
    if (conflicted.has(txKey)) return;
    const itemSig = items?.length ? itemListSignature(items) : undefined;
    const prev = ownerByKey.get(txKey);
    if (prev === undefined) {
      ownerByKey.set(txKey, { mode, orderId, itemSig });
      if (items?.length) itemsByKey.set(txKey, items);
    } else {
      if (prev.mode !== mode || prev.orderId !== orderId || (prev.itemSig && itemSig && prev.itemSig !== itemSig)) {
        markConflicted(txKey);
        return;
      }
      if (!prev.itemSig && itemSig && items?.length) {
        prev.itemSig = itemSig;
        itemsByKey.set(txKey, items);
      }
    }
  };

  for (const rec of Object.values(ledger)) {
    const consumedItems = readConsumedItems(rec);
    if (consumedItems === 'corrupt') {
      for (const txKey of corruptReferencedTxKeys(rec)) markConflicted(txKey);
      continue;
    }
    // Register whole-order ownership even on itemless legacy records so a
    // conflict with a different orderId still suppresses automatic filing.
    if (rec.consumedBy) {
      recordOwner(rec.consumedBy, 'whole', rec.orderId, rec.items);
    }
    if (!rec.items?.length) continue;
    for (const [idx, txKey] of consumedItems) {
      recordOwner(txKey, 'item', rec.orderId, [rec.items[idx]]);
    }
  }
  return itemsByKey;
}

type ExistingOwnership =
  | { state: 'none' }
  | { state: 'conflict' }
  | { state: 'owned'; match: AmazonMatch };

/**
 * Check whether `txKey` already owns a record or item in the ledger.
 *
 * Checked before considering fresh candidates so a late-arriving rival order
 * can never hijack a transaction that already consumed another order or item.
 * Fails closed (`conflict`) if persisted state already contains incompatible
 * owners for the same `txKey`.
 */
function findExistingOwnership(ledger: AmazonLedger, txKey: string): ExistingOwnership {
  let whole: { orderId: string; labels: string[]; partial?: boolean; items?: AmazonItem[]; itemSig?: string; keys: string[] } | null = null;
  let perItem: { orderId: string; item: AmazonItem; id: string; keys: string[]; itemIndexByKey: Record<string, number> } | null = null;

  for (const [key, rec] of Object.entries(ledger)) {
    const consumedItems = readConsumedItems(rec);
    if (consumedItems === 'corrupt') {
      if (corruptReferencedTxKeys(rec).includes(txKey)) return { state: 'conflict' };
      continue;
    }

    if (rec.consumedBy === txKey) {
      if (perItem) return { state: 'conflict' };
      const recSig = rec.items?.length ? itemListSignature(rec.items) : undefined;
      if (whole) {
        if (whole.orderId !== rec.orderId) return { state: 'conflict' };
        if (whole.itemSig && recSig && whole.itemSig !== recSig) return { state: 'conflict' };
        whole.keys.push(key);
        if (!whole.items?.length && rec.items?.length) {
          whole.items = rec.items;
          whole.itemSig = recSig;
        }
      } else {
        whole = {
          orderId: rec.orderId, labels: rec.labels, partial: rec.partial,
          items: rec.items, itemSig: recSig, keys: [key],
        };
      }
    }

    for (const [idx, owner] of consumedItems) {
      if (owner !== txKey) continue;
      if (whole) return { state: 'conflict' };
      const item = rec.items?.[idx];
      if (!item) return { state: 'conflict' };
      const id = itemIdentity(item);
      if (perItem) {
        if (perItem.orderId !== rec.orderId || perItem.id !== id) return { state: 'conflict' };
        perItem.keys.push(key);
        perItem.itemIndexByKey[key] = idx;
      } else {
        perItem = { orderId: rec.orderId, item, id, keys: [key], itemIndexByKey: { [key]: idx } };
      }
    }
  }

  if (whole) {
    return {
      state: 'owned',
      match: {
        orderId: whole.orderId,
        labels: whole.labels,
        partial: whole.partial,
        keys: whole.keys,
        ...(whole.items?.length ? { items: whole.items } : {}),
      },
    };
  }
  if (perItem) {
    return {
      state: 'owned',
      match: {
        orderId: perItem.orderId,
        labels: [],
        items: [perItem.item],
        keys: perItem.keys,
        itemIndexByKey: perItem.itemIndexByKey,
      },
    };
  }
  return { state: 'none' };
}

function matchAmazonItemCharge(
  ledger: AmazonLedger,
  query: AmazonChargeQuery,
  windowMs: number,
  blockedOrderTotals: ReadonlySet<string>,
  ordersWithConsumedOrdered: ReadonlySet<string>,
): AmazonMatch | null {
  if (query.amountCents <= 0 || query.direction === 'in') return null;

  let winner: { orderId: string; key: string; idx: number; item: AmazonItem } | null = null;

  for (const [key, rec] of Object.entries(ledger)) {
    // Shipped notices only: Amazon bills Subscribe & Save per item at shipment,
    // and restricting per-item matching to `shipped` prevents unshipped or
    // cancelled `ordered` confirmations from being stolen or resurrected later.
    if (rec.kind !== 'shipped') continue;
    if (rec.consumedBy) continue;
    if (blockedOrderTotals.has(`${rec.orderId}|${rec.totalCents}`)) continue;
    if (ordersWithConsumedOrdered.has(rec.orderId)) continue;
    const consumedItems = readConsumedItems(rec);
    if (consumedItems === 'corrupt') continue;
    // Order-level category labels do not map onto individual items; only
    // multi-item item-list records carry per-item titles and prices.
    if (rec.labels.length > 0 || !rec.items || rec.items.length < 2) continue;
    const emailMs = Date.parse(rec.emailDate);
    if (!Number.isFinite(emailMs)) continue;
    if (Math.abs(query.postedMs - emailMs) > windowMs) continue;

    // Require a complete, fully priced item list with at least two positive-priced
    // billable lines so a missing item or a $0 free sample never turns a single
    // billable line into a ±2¢ whole-order fallback.
    let subtotal = 0;
    let totalQty = 0;
    let billableLines = 0;
    let priced = true;
    for (const item of rec.items) {
      if (item.unitCents === null || item.unitCents < 0 || item.quantity <= 0) {
        priced = false;
        break;
      }
      subtotal += item.unitCents * item.quantity;
      totalQty += item.quantity;
      if (item.unitCents > 0) billableLines += 1;
    }
    if (!priced || subtotal <= 0 || billableLines < 2 || totalQty !== rec.itemCount) continue;

    // Require `totalCents` between 1.00x and 1.25x of `subtotal` (0%–25% sales
    // tax). Do NOT proportionally allocate when `totalCents < subtotal`: an
    // unknown item-level coupon can otherwise swap two items cleanly.
    if (rec.totalCents < subtotal || rec.totalCents * 4 > subtotal * 5) continue;

    const hitsInRecord: Array<{ idx: number; item: AmazonItem }> = [];
    for (let idx = 0; idx < rec.items.length; idx++) {
      const item = rec.items[idx];
      if (item.unitCents === null || item.unitCents <= 0) continue;
      if (consumedItems.has(idx)) continue;
      const lineCents = item.unitCents * item.quantity;
      const expectedCents = Math.round((lineCents * rec.totalCents) / subtotal);
      if (expectedCents >= rec.totalCents - AMAZON_PER_ITEM_TOLERANCE_CENTS) continue;
      if (Math.abs(query.amountCents - expectedCents) <= AMAZON_PER_ITEM_TOLERANCE_CENTS) {
        hitsInRecord.push({ idx, item });
      }
    }

    if (hitsInRecord.length === 0) continue;
    // Two items in the same shipment both match this charge: ambiguous.
    if (hitsInRecord.length > 1) return null;

    // Mixed-tax ambiguity guard: if another unconsumed billable line could
    // plausibly explain this charge either untaxed (its bare line price) OR
    // carrying up to the shipment's sales tax (capped at 25% of that line),
    // reject as ambiguous so mixed exempt/taxable shipments cannot swap items.
    const picked = hitsInRecord[0];
    const taxCents = rec.totalCents - subtotal;
    for (let idx = 0; idx < rec.items.length; idx++) {
      if (idx === picked.idx) continue;
      const other = rec.items[idx];
      if (other.unitCents === null || other.unitCents <= 0 || consumedItems.has(idx)) continue;
      const otherLineCents = other.unitCents * other.quantity;
      const maxOtherTax = Math.min(taxCents, Math.floor(otherLineCents / 4));
      if (
        query.amountCents >= otherLineCents - AMAZON_PER_ITEM_TOLERANCE_CENTS &&
        query.amountCents <= otherLineCents + maxOtherTax + AMAZON_PER_ITEM_TOLERANCE_CENTS
      ) {
        return null;
      }
    }

    // Two distinct `shipped` records matching (even under the same orderId)
    // represent two distinct parcels with different totals: ambiguous.
    if (winner) return null;
    winner = { orderId: rec.orderId, key, idx: picked.idx, item: picked.item };
  }

  if (!winner) return null;
  return {
    orderId: winner.orderId,
    labels: [],
    items: [winner.item],
    keys: [winner.key],
    itemIndexByKey: { [winner.key]: winner.idx },
  };
}

type WholeOrderResult =
  | { kind: 'owned' | 'matched'; match: AmazonMatch }
  | { kind: 'ambiguous' | 'conflict' }
  | { kind: 'none'; consumedWholeOrderTotals: Set<string>; ordersWithConsumedOrdered: Set<string> };

function matchAmazonWholeOrder(
  ledger: AmazonLedger,
  query: AmazonChargeQuery,
  windowMs: number,
): WholeOrderResult {
  // Existing ownership always takes precedence over fresh candidates.
  const owned = findExistingOwnership(ledger, query.txKey);
  if (owned.state === 'conflict') return { kind: 'conflict' };
  if (owned.state === 'owned') return { kind: 'owned', match: owned.match };

  // Any (orderId, totalCents) with a whole-order owner, corrupt ownership, or
  // any per-item consumption cannot be matched as a fresh whole order.
  // Additionally, an `ordered` confirmation is blocked once ANY record of that
  // `orderId` (even a partial shipment with a different total) has consumption
  // or corruption, and a `shipped` parcel is blocked from per-item matching if
  // an `ordered` confirmation for the same `orderId` was already consumed.
  const blockedWholeOrderTotals = new Set<string>();
  const consumedWholeOrderTotals = new Set<string>();
  const ordersWithAnyConsumption = new Set<string>();
  const ordersWithConsumedOrdered = new Set<string>();
  for (const rec of Object.values(ledger)) {
    const k = `${rec.orderId}|${rec.totalCents}`;
    const consumedItems = readConsumedItems(rec);
    if (consumedItems === 'corrupt') {
      blockedWholeOrderTotals.add(k);
      consumedWholeOrderTotals.add(k);
      ordersWithAnyConsumption.add(rec.orderId);
      if (rec.kind === 'ordered') ordersWithConsumedOrdered.add(rec.orderId);
      continue;
    }
    if (rec.consumedBy) {
      blockedWholeOrderTotals.add(k);
      consumedWholeOrderTotals.add(k);
      ordersWithAnyConsumption.add(rec.orderId);
      if (rec.kind === 'ordered') ordersWithConsumedOrdered.add(rec.orderId);
    } else if (consumedItems.size > 0) {
      blockedWholeOrderTotals.add(k);
      ordersWithAnyConsumption.add(rec.orderId);
    }
  }

  const byOrder = new Map<string, { labels: string[]; partial?: boolean; items?: AmazonItem[]; itemSig?: string; keys: string[]; conflicted?: boolean }>();
  for (const [key, rec] of Object.entries(ledger)) {
    if (rec.totalCents !== query.amountCents) continue;
    if (blockedWholeOrderTotals.has(`${rec.orderId}|${rec.totalCents}`)) continue;
    if (rec.kind === 'ordered' && ordersWithAnyConsumption.has(rec.orderId)) continue;
    if (rec.kind === 'shipped' && ordersWithConsumedOrdered.has(rec.orderId)) continue;
    const emailMs = Date.parse(rec.emailDate);
    if (!Number.isFinite(emailMs)) continue;
    if (Math.abs(query.postedMs - emailMs) > windowMs) continue;
    const recSig = rec.items?.length ? itemListSignature(rec.items) : undefined;
    const seen = byOrder.get(rec.orderId);
    if (seen) {
      if (seen.itemSig && recSig && seen.itemSig !== recSig) {
        seen.conflicted = true;
      }
      seen.keys.push(key);
      // Whichever notice of the order carried the item lines, keep them.
      if (!seen.items?.length && rec.items?.length) {
        seen.items = rec.items;
        seen.itemSig = recSig;
      }
    } else {
      byOrder.set(rec.orderId, {
        labels: rec.labels, partial: rec.partial, items: rec.items, itemSig: recSig, keys: [key],
      });
    }
  }

  if (byOrder.size === 1) {
    const [orderId, hit] = [...byOrder.entries()][0];
    if (hit.conflicted) return { kind: 'conflict' };
    return {
      kind: 'matched',
      match: {
        orderId, labels: hit.labels, partial: hit.partial, keys: hit.keys,
        ...(hit.items?.length ? { items: hit.items } : {}),
      },
    };
  }
  if (byOrder.size > 1) return { kind: 'ambiguous' };
  return { kind: 'none', consumedWholeOrderTotals, ordersWithConsumedOrdered };
}

export function matchAmazonCharge(
  ledger: AmazonLedger,
  query: AmazonChargeQuery,
  windowDays = AMAZON_MATCH_WINDOW_DAYS,
  opts?: { allowPerItem?: boolean },
): AmazonMatch | null {
  if (!isAmazonDescription(query.description)) return null;
  const window = windowDays * DAY_MS;

  const whole = matchAmazonWholeOrder(ledger, query, window);
  if (whole.kind === 'owned' || whole.kind === 'matched') return whole.match;
  if (whole.kind !== 'none') return null;
  if (opts?.allowPerItem === false) return null;

  return matchAmazonItemCharge(ledger, query, window, whole.consumedWholeOrderTotals, whole.ordersWithConsumedOrdered);
}

/**
 * Match a batch of bank transactions against the Amazon ledger in two passes
 * so transaction processing order never lets a per-item fallback steal an
 * ordinary whole-order charge (#101):
 *
 *  1. Resolve existing ownership and exact whole-order matches across all
 *     queries first. Queries that saw whole-order ambiguity or conflict against
 *     the initial ledger do not proceed to Pass 2 regardless of feed order.
 *  2. Resolve per-item matches on remaining unmatched outflow queries against
 *     `shipped` multi-item records. If two unmatched queries compete for the
 *     same unconsumed item slot in the same batch, neither takes it.
 */
export function matchAmazonCharges(
  ledger: AmazonLedger,
  queries: readonly AmazonChargeQuery[],
  windowDays = AMAZON_MATCH_WINDOW_DAYS,
): { matches: Map<string, AmazonMatch>; ledger: AmazonLedger; changed: boolean } {
  const matches = new Map<string, AmazonMatch>();
  let working = ledger;
  let changed = false;
  const window = windowDays * DAY_MS;

  // Record which queries were initially whole-order ambiguous/conflicted before
  // Pass 1 consumes rival orders, so feed ordering (e.g. [B, C, A] vs [A, B, C])
  // cannot let an ambiguous whole-order charge fall through into Pass 2.
  const initiallyAmbiguous = new Set<string>();
  for (const q of queries) {
    if (!isAmazonDescription(q.description)) continue;
    const probe = matchAmazonWholeOrder(ledger, q, window);
    if (probe.kind === 'ambiguous' || probe.kind === 'conflict') {
      initiallyAmbiguous.add(q.txKey);
    }
  }

  const remaining: AmazonChargeQuery[] = [];
  for (const q of queries) {
    if (!isAmazonDescription(q.description)) continue;
    if (initiallyAmbiguous.has(q.txKey)) continue;
    const whole = matchAmazonWholeOrder(working, q, window);
    if (whole.kind === 'owned' || whole.kind === 'matched') {
      matches.set(q.txKey, whole.match);
      const next = consumeAmazonMatch(working, whole.match, q.txKey);
      if (next !== working) {
        working = next;
        changed = true;
      }
    } else if (whole.kind === 'none') {
      remaining.push(q);
    }
  }

  // Pass 2: evaluate per-item candidates against the post-Pass-1 ledger before
  // committing any of them, so competing charges for the same item slot in one
  // batch are rejected regardless of feed order.
  const candidates: Array<{ query: AmazonChargeQuery; hit: AmazonMatch; slot: string }> = [];
  const slotCounts = new Map<string, number>();
  for (const q of remaining) {
    const hit = matchAmazonCharge(working, q, windowDays, { allowPerItem: true });
    if (!hit || !hit.itemIndexByKey || hit.keys.length !== 1) continue;
    const key = hit.keys[0];
    const idx = hit.itemIndexByKey[key];
    if (idx === undefined) continue;
    const slot = `${key}#${idx}`;
    candidates.push({ query: q, hit, slot });
    slotCounts.set(slot, (slotCounts.get(slot) ?? 0) + 1);
  }

  for (const { query, hit, slot } of candidates) {
    if ((slotCounts.get(slot) ?? 0) !== 1) continue;
    matches.set(query.txKey, hit);
    const next = consumeAmazonMatch(working, hit, query.txKey);
    if (next !== working) {
      working = next;
      changed = true;
    }
  }

  return { matches, ledger: working, changed };
}

/**
 * Record that an order's (or item's) charge was found, so it is not offered to
 * another. Defensively refuses to overwrite conflicting ownership or corrupt
 * records, and returns the original ledger reference when nothing changed.
 */
export function consumeAmazonMatch(
  ledger: AmazonLedger,
  match: AmazonMatch,
  txKey: string,
): AmazonLedger {
  let next: AmazonLedger | null = null;
  for (const key of match.keys) {
    const rec = (next ?? ledger)[key];
    if (!rec) continue;
    const consumedItems = readConsumedItems(rec);
    if (consumedItems === 'corrupt') continue;
    const idx = match.itemIndexByKey?.[key];
    if (idx !== undefined) {
      if (rec.consumedBy) continue;
      if (!rec.items || !Number.isInteger(idx) || idx < 0 || idx >= rec.items.length) continue;
      const existing = consumedItems.get(idx);
      if (existing === txKey) continue;
      if (existing && existing !== txKey) continue;
      next ??= { ...ledger };
      next[key] = { ...rec, consumedItems: { ...rec.consumedItems, [String(idx)]: txKey } };
    } else {
      if (consumedItems.size > 0) continue;
      if (rec.consumedBy === txKey) continue;
      if (rec.consumedBy && rec.consumedBy !== txKey) continue;
      next ??= { ...ledger };
      next[key] = { ...rec, consumedBy: txKey };
    }
  }
  return next ?? ledger;
}

/**
 * The description to store, with the order's categories folded in.
 *
 * APPENDED, never substituted: the bank's own text is what the user recognises on
 * a statement, and it is also what every `mapTransactionRules` merchant rule
 * matches on, so replacing it would silently change how existing rules type the
 * row.
 *
 * `Amazon:` prefixes the label so the one-time Wealthfolio categorization rule can
 * match something unmistakable. A bare `Lawn & Garden` would also match a genuine
 * garden centre's charge.
 *
 * A MIXED order is deliberately written differently — `Amazon: mixed — A + B` —
 * and the reason is mechanical, not cosmetic. Wealthfolio's rules match on
 * substrings, so `Amazon: Home Improvement + Bath` would fire the
 * `Amazon: Home Improvement` rule and file the whole charge under Housing. But the
 * per-label amounts do not exist in the email, so that is a guess: a $200 order
 * could be $190 of electronics and $10 of groceries or the reverse, and nothing
 * here can tell. Putting `mixed` immediately after the colon means no
 * single-category rule can match, so the charge keeps its readable categories and
 * lands in the needs-a-category sweep for a human to split — which is honest,
 * where an invisible guess on real money is not.
 *
 * An order with NO labels but item lines (Amazon's 2026-11 emails name the items
 * and no longer the categories) is written `Amazon: items — <titles>`. `items —`
 * follows the colon for the same reason `mixed —` does: no single-label rule can
 * match it, and the five readers of ` · Amazon: ` keep working. Titles are made
 * safe first (`amazonNoteTitle`): `|` splits rows in the CLI fallback and ` · `
 * splits the note, so neither may appear inside a title. Labels win when both exist.
 */
export function amazonDescription(
  description: string,
  labels: string[],
  partial = false,
  items: readonly AmazonItem[] = [],
): string {
  if (labels.length === 0) {
    return items.length ? `${description}${AMAZON_ITEMS_NOTE_MARK}${amazonItemsNote(items)}` : description;
  }
  if (labels.length === 1 && !partial) {
    return `${description} · Amazon: ${labels[0]}`;
  }
  // "+ more" when Amazon withheld the rest, so the list never looks exhaustive.
  return `${description} · Amazon: mixed — ${labels.join(' + ')}${partial ? ' + more' : ''}`;
}
