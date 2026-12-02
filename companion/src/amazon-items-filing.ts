/**
 * companion/src/amazon-items-filing.ts
 *
 * Filing an Amazon charge from what was in the box (#96, spec §3).
 *
 * Which charges: ones whose note carries ` · Amazon: items — …` (the enrichment wrote the titles there), found among
 * the uncategorised rows and those a categorization RULE filled (a rule runs on import, before the email arrives).
 * Where the items come from: the ledger record the charge consumed, found by tx key. A charge whose record was pruned
 * (or that has no tx key) is left alone: no model call, no attempt, no write.
 *
 * Each item's category: Amazon's own remembered corrections first, then the receipt reader's confirmations, then the
 * receipt reader's model. One category files the charge whole; several with usable prices split it by price;
 * otherwise the most expensive line's category takes it.
 *
 * An unusable model answer is counted per tx key (3 max, then the person is left to it). A model that is off or down
 * counts nothing and the sweep stops asking — the charge simply waits for the next sync. At most
 * AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP charges are asked of the model in one sweep, so a backlog (the first sync after a
 * deploy) spreads over several syncs instead of holding one for many minutes.
 *
 * The model can take minutes, so the person may file a charge while the sweep waits on it: just before writing, the
 * charge's live filing is read again, and a charge that no longer reads as it did when the sweep began is left alone.
 */
import { AMAZON_ITEM_MAX_ATTEMPTS } from '../../shared/amazon-item-filings.js';
import type { AmazonMailConfig } from '../../shared/amazon-config.js';
import type { AmazonItem } from '../../shared/amazon.js';
import { AMAZON_ITEMS_NOTE_MARK, amazonItemsNote, type AmazonLedger } from '../../shared/amazon-ledger.js';
import {
  amazonItemsFiledChange, type ChangeAccount, type ChangeActor, type ChangeDraft, type ItemFilingSide,
} from '../../shared/change-entries.js';
import { rememberedCategory, type ItemFiling } from '../../shared/receipt-categories.js';
import { splitLines, type SplitLine } from '../../shared/receipt-flow.js';
import { shareCents } from '../../shared/receipt.js';
import { descriptionFromComment, txIdFromComment } from '../../shared/sync-core.js';
import { accountTxKey } from '../../shared/transfers.js';
import type { AmazonFilingRow } from './amazon-filing.js';

/** Item prices must cover this share of the charge (and not exceed it) to split by them. */
export const USABLE_PRICE_FLOOR = 0.75;
/** Charges asked of the model in one sweep; the rest wait for the next sync, counting no attempt. */
export const AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP = 10;

export type AmazonItemsFiling = Exclude<ItemFilingSide, null>;

export interface ItemFilingWriter {
  assign(activityId: string, categoryId: string): Promise<void>;
  replaceSplits(activityId: string, lines: SplitLine[]): Promise<void>;
  clearSplits(activityId: string): Promise<void>;
}

export interface AmazonItemsCharge {
  txKey: string;
  activityId: string;
  account?: ChangeAccount;
  /** Bank text. */
  description: string;
  /** Magnitude. */
  amountCents: number;
  /** Money out negative. */
  signedCents: number;
  date?: string;
  items: AmazonItem[];
  /** Per item. */
  categoryOf: string[];
  filing: AmazonItemsFiling;
  /** At least one item's category came from the model. */
  fromModel: boolean;
}

export interface AmazonItemsFilingDeps {
  uncategorized(): Promise<AmazonFilingRow[]>;
  ruleCategorized(): Promise<AmazonFilingRow[]>;
  categories(): Promise<Array<{ id: string; name: string }>>;
  ledger(): Promise<AmazonLedger>;
  readConfig(): Promise<AmazonMailConfig | null>;
  amazonFilings(): Promise<ItemFiling[]>;
  receiptFilings(): Promise<ItemFiling[]>;
  readAttempts(): Promise<Record<string, number>>;
  writeAttempts(next: Record<string, number>): Promise<void>;
  categorizeItems(store: string, titles: string[], extraFilings: readonly ItemFiling[]): Promise<{ state: 'off' | 'down' | 'ok'; ids: string[] }>;
  wf: ItemFilingWriter;
  /** The charge's filing as Wealthfolio has it right now; undefined = could not be read. */
  currentFiling(activityId: string): Promise<ItemFilingSide | undefined>;
  sfinAccountOf(wfAccountId: string): string | undefined;
  noAutoFile(txKey: string): boolean;
  record(draft: ChangeDraft): void;
  log(msg: string): void;
}

export interface AmazonItemsFilingResult { filed: AmazonItemsCharge[]; waiting: number; gaveUp: number }

export function itemFilingFor(
  items: readonly AmazonItem[], categoryOf: readonly string[], chargeCents: number, nameOf: (id: string) => string,
): AmazonItemsFiling {
  const single = (id: string): AmazonItemsFiling => ({ categoryId: id, categoryName: nameOf(id) });
  const distinct = [...new Set(categoryOf)];
  if (distinct.length === 1) return single(distinct[0]);
  const weight = (i: number) => (items[i].unitCents ?? 0) * items[i].quantity;
  const sum = items.reduce((s, _, i) => s + weight(i), 0);
  // A discount on an unknown item pushes the sum past the charge: the prices then say nothing reliable.
  if (items.every((i) => i.unitCents !== null) && sum >= USABLE_PRICE_FLOOR * chargeCents && sum <= chargeCents) {
    const cents = shareCents(chargeCents, distinct.map((id) => items.reduce((s, _, i) => s + (categoryOf[i] === id ? weight(i) : 0), 0)));
    const lines = distinct.map((id, k) => ({ categoryId: id, categoryName: nameOf(id), cents: cents[k] })).filter((l) => l.cents > 0);
    if (lines.length > 1) return { lines };
    if (lines.length === 1) return single(lines[0].categoryId);
  }
  let biggest = 0;
  items.forEach((_, i) => { if (weight(i) > weight(biggest)) biggest = i; });
  return single(categoryOf[biggest]);
}

/** Same filing, ignoring names and line order: one category by id, a split by its (category, cents) pairs. */
export function filingKey(f: ItemFilingSide): string {
  if (f === null) return 'none';
  if ('lines' in f) return `split:${f.lines.map((l) => `${l.categoryId}=${l.cents}`).sort().join(',')}`;
  return f.categoryId ? `one:${f.categoryId}` : 'none';
}

export function itemSplitLines(
  filing: Extract<AmazonItemsFiling, { lines: unknown }>, items: readonly AmazonItem[], categoryOf: readonly string[],
): SplitLine[] {
  return splitLines(filing.lines.map((l) => ({
    categoryId: l.categoryId, cents: l.cents, items: items.filter((_, i) => categoryOf[i] === l.categoryId).map((i) => i.title),
  })));
}

/** A split replaces whatever is there (the server clears a single category); one category clears a split first. */
export async function applyItemFiling(
  wf: ItemFilingWriter, activityId: string, current: ItemFilingSide, next: AmazonItemsFiling,
  items: readonly AmazonItem[], categoryOf: readonly string[],
): Promise<void> {
  if ('lines' in next) {
    await wf.replaceSplits(activityId, itemSplitLines(next, items, categoryOf));
    return;
  }
  if (current && 'lines' in current) await wf.clearSplits(activityId);
  await wf.assign(activityId, next.categoryId);
}

export function itemsFiledDraft(c: AmazonItemsCharge, before: ItemFilingSide, actor: ChangeActor, correction?: ItemFiling): ChangeDraft {
  return amazonItemsFiledChange({
    actor, ...(c.account ? { account: c.account } : {}), txKey: c.txKey, activityId: c.activityId, description: c.description,
    amountCents: c.signedCents, ...(c.date ? { date: c.date } : {}), itemsNote: amazonItemsNote(c.items), before, after: c.filing,
    ...(correction ? { correction: { text: correction.text, categoryId: correction.categoryId } } : {}),
  });
}

export async function fileAmazonItemCharges(deps: AmazonItemsFilingDeps): Promise<AmazonItemsFilingResult> {
  const out: AmazonItemsFilingResult = { filed: [], waiting: 0, gaveUp: 0 };
  try {
    const byId = new Map<string, AmazonFilingRow>();
    for (const r of [...await deps.uncategorized(), ...await deps.ruleCategorized()]) {
      if (!byId.has(r.activityId) && r.notes.includes(AMAZON_ITEMS_NOTE_MARK)) byId.set(r.activityId, r);
    }
    if (byId.size === 0) return out;

    const [ledger, categories, config, amazonFilings, receiptFilings, stored] = await Promise.all([
      deps.ledger(), deps.categories(), deps.readConfig(), deps.amazonFilings(), deps.receiptFilings(), deps.readAttempts(),
    ]);
    const attempts = { ...stored };
    const seen = new Set<string>();
    const nameById = new Map(categories.map((c) => [c.id, c.name]));
    const nameOf = (id: string) => nameById.get(id) ?? '';

    // A charge consumes every record of its order (ordered, shipped, ...), each listing the same items: take one
    // record's, as the note does, or every item would count twice.
    const itemsByKey = new Map<string, AmazonItem[]>();
    for (const rec of Object.values(ledger)) {
      if (rec.consumedBy && rec.items?.length && !itemsByKey.has(rec.consumedBy)) itemsByKey.set(rec.consumedBy, rec.items);
    }
    const remembered = (title: string): string | null => {
      for (const list of [amazonFilings, receiptFilings]) {
        const id = rememberedCategory(title, list);
        if (id && nameById.has(id)) return id;
      }
      return null;
    };
    let model: 'unknown' | 'off' | 'down' = config?.itemCategoriesFromModel === false ? 'off' : 'unknown';
    let asked = 0;

    for (const row of byId.values()) {
      const sfinId = row.wfAccountId ? deps.sfinAccountOf(row.wfAccountId) : undefined;
      const txId = txIdFromComment(row.notes);
      if (!sfinId || !txId) continue;
      const txKey = accountTxKey(sfinId, txId);
      seen.add(txKey);
      if (deps.noAutoFile(txKey)) continue;
      const items = itemsByKey.get(txKey);
      if (!items) continue;

      const categoryOf = items.map((i) => remembered(i.title) ?? '');
      let fromModel = false;
      if (categoryOf.includes('')) {
        if (model !== 'unknown') { out.waiting++; continue; }
        if ((attempts[txKey] ?? 0) >= AMAZON_ITEM_MAX_ATTEMPTS) { out.gaveUp++; continue; }
        if (asked >= AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP) { out.waiting++; continue; }
        asked++;
        const missing = categoryOf.flatMap((c, i) => (c === '' ? [i] : []));
        let answer: Awaited<ReturnType<AmazonItemsFilingDeps['categorizeItems']>>;
        try {
          answer = await deps.categorizeItems('Amazon', missing.map((i) => items[i].title), amazonFilings);
        } catch (err) {
          // A host that rejects is a host that is down: latch, count nothing, keep filing what is remembered.
          deps.log(`Amazon items: the model could not be asked: ${String(err)}`);
          answer = { state: 'down', ids: [] };
        }
        if (answer.state !== 'ok') { model = answer.state; out.waiting++; continue; }
        missing.forEach((i, k) => { if (nameById.has(answer.ids[k])) categoryOf[i] = answer.ids[k]; });
        if (categoryOf.includes('')) { attempts[txKey] = (attempts[txKey] ?? 0) + 1; continue; }
        fromModel = true;
      }

      const filing = itemFilingFor(items, categoryOf, row.amountCents ?? 0, nameOf);
      const before: ItemFilingSide = row.categoryId ? { categoryId: row.categoryId, categoryName: row.categoryName ?? '' } : null;
      // The rows were read before the model was asked, minutes ago perhaps: a category the person set (or a receipt's
      // split) since then is theirs, and writing over it would also record a wrong "before" for Undo. Left alone with
      // no attempt counted; a filing that could not be read is tried again next sync.
      let live: ItemFilingSide | undefined;
      try { live = await deps.currentFiling(row.activityId); } catch (err) { deps.log(`Amazon items: could not read ${row.activityId}: ${String(err)}`); }
      if (live === undefined || filingKey(live) !== filingKey(before)) {
        deps.log(`Amazon items: left ${row.activityId}; its category changed during the sweep or could not be read.`);
        continue;
      }
      try {
        await applyItemFiling(deps.wf, row.activityId, before, filing, items, categoryOf);
      } catch (err) {
        deps.log(`Amazon items: could not file ${row.activityId}: ${String(err)}`);
        continue;
      }
      delete attempts[txKey];
      const amountCents = row.amountCents ?? 0;
      const charge: AmazonItemsCharge = {
        txKey, activityId: row.activityId, account: { sfinId, wfId: row.wfAccountId, name: row.accountName ?? '' },
        description: descriptionFromComment(row.notes).split(' · Amazon: ')[0], amountCents,
        signedCents: row.direction === 'in' ? amountCents : -amountCents, ...(row.date ? { date: row.date } : {}),
        items, categoryOf, filing, fromModel,
      };
      out.filed.push(charge);
      try {
        deps.record(itemsFiledDraft(charge, before, 'auto'));
      } catch (err) {
        deps.log(`Amazon items: could not record the change for ${row.activityId}: ${String(err)}`);
      }
    }

    // Pruned to what this sweep saw, so the secret cannot grow; written only when it moved.
    for (const k of Object.keys(attempts)) if (!seen.has(k)) delete attempts[k];
    if (JSON.stringify(attempts) !== JSON.stringify(stored)) await deps.writeAttempts(attempts);
  } catch (err) {
    deps.log(`Amazon items filing sweep failed: ${String(err)}`);
  }
  return out;
}
