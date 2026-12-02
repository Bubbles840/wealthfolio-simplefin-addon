/**
 * companion/src/amazon-items-menu.ts
 *
 * The Telegram notice for Amazon charges filed from item names, and its Change menu (#96, spec §4).
 *
 * Why not `renderCategoryPicker`: its callbacks are `cz:rc:` keyed by a receipt proposal, and the receipt host claims
 * those first. This menu has its own `cz:ai:` callbacks (still under the categorize prefix, so the listener's routing
 * and foreign-chat check apply) and a flat, paged picker over every category: the person is fixing one item, and the
 * parent-then-child drill-down would cost a tap more for nothing.
 *
 * Telegram caps callback_data at 64 bytes, so a tap carries a session token and indexes (item, category), never a
 * name. The category index refers to the snapshot taken when the picker opened, so it still means what the message
 * showed if the category list changes meanwhile.
 */
import { MENU_CALLBACK_PREFIX } from '../../shared/categorize-menu.js';
import type { ChangeDraft } from '../../shared/change-entries.js';
import { changeMoney } from '../../shared/change-entries.js';
import type { ItemFiling } from '../../shared/receipt-categories.js';
import { RECEIPT_PAGE_SIZE, type ReceiptCategory } from '../../shared/receipt-flow.js';
import { escapeMarkdown, type InlineKeyboard } from '../../shared/telegram.js';
import {
  applyItemFiling, itemFilingFor, itemsFiledDraft, type AmazonItemsCharge, type ItemFilingWriter,
} from './amazon-items-filing.js';

export const AMAZON_ITEMS_CALLBACK_PREFIX = `${MENU_CALLBACK_PREFIX}ai:`;
export const AMAZON_ITEMS_EXPIRED = 'That notice has expired — change it in Wealthfolio';

const MAX_CHANGE_BUTTONS = 5;
/** Bounded so a long-running daemon cannot collect sessions for notices nobody taps; the oldest go first. */
const MAX_SESSIONS = 50;

export interface AmazonItemsMenuDeps {
  /** Every spending category, subcategories included (no sync bookkeeping). */
  categories(): Promise<ReceiptCategory[]>;
  wf: ItemFilingWriter;
  /** Appends a correction to `amazon_item_filings` (newest 200). */
  remember(filing: ItemFiling): Promise<void>;
  record(draft: ChangeDraft): void;
  log(msg: string): void;
}

export interface AmazonItemsMenuUi {
  edit(text: string, keyboard?: InlineKeyboard): Promise<void>;
  answer(text?: string): Promise<void>;
}

export interface AmazonItemsMenu {
  /** The notice for the charges the model filed, a Change button each (up to 5); null when none. */
  notice(filed: readonly AmazonItemsCharge[]): { text: string; keyboard?: InlineKeyboard } | null;
  handles(data: string): boolean;
  onCallback(cb: { data: string }, ui: AmazonItemsMenuUi): Promise<void>;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function filingLine(c: AmazonItemsCharge): string {
  const f = c.filing;
  if ('lines' in f) {
    return `• ${changeMoney(c.amountCents)} split: ${f.lines.map((l) => `${escapeMarkdown(l.categoryName)} ${changeMoney(l.cents)}`).join(' · ')}`;
  }
  const more = c.items.length > 1 ? ` + ${c.items.length - 1} more` : '';
  return `• ${changeMoney(c.amountCents)} ${escapeMarkdown(cut(c.items[0]?.title ?? c.description, 40))}${more} → ${escapeMarkdown(f.categoryName)}`;
}

export function amazonItemsNoticeText(filed: readonly AmazonItemsCharge[]): string | null {
  const shown = filed.filter((c) => c.fromModel);
  if (shown.length === 0) return null;
  return ['*Amazon charges filed*', ...shown.map(filingLine)].join('\n');
}

interface Session { charge: AmazonItemsCharge; categories: ReceiptCategory[] }

export function createAmazonItemsMenu(deps: AmazonItemsMenuDeps): AmazonItemsMenu {
  const sessions = new Map<string, Session>();
  let counter = 0;
  const P = AMAZON_ITEMS_CALLBACK_PREFIX;

  const mint = (charge: AmazonItemsCharge): string => {
    const token = String(++counter);
    sessions.set(token, { charge, categories: [] });
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    return token;
  };

  const changeButton = (c: AmazonItemsCharge, token: string) => ({ text: `Change ${changeMoney(c.amountCents)}`, callback_data: `${P}o:${token}` });

  const labelOf = (cat: ReceiptCategory, all: readonly ReceiptCategory[]): string => {
    const parent = cat.parentId ? all.find((x) => x.id === cat.parentId) : undefined;
    return parent ? `${parent.name} / ${cat.name}` : cat.name;
  };

  /** The category name an item currently has: the snapshot, else the charge's own filing, else none. */
  const nameFor = (s: Session, n: number): string => {
    const id = s.charge.categoryOf[n];
    const snap = s.categories.find((c) => c.id === id);
    if (snap) return snap.name;
    const f = s.charge.filing;
    if ('lines' in f) return f.lines.find((l) => l.categoryId === id)?.categoryName ?? '';
    return f.categoryId === id ? f.categoryName : '';
  };

  const itemList = (token: string, s: Session) => ({
    text: escapeMarkdown('Which item goes under a different category?'),
    keyboard: {
      inline_keyboard: s.charge.items.map((item, n) => {
        const name = nameFor(s, n);
        return [{ text: cut(name ? `${item.title} · ${name}` : item.title, 60), callback_data: `${P}i:${token}:${n}` }];
      }),
    } satisfies InlineKeyboard,
  });

  const picker = (token: string, s: Session, n: number, page: number) => {
    const pages = Math.max(1, Math.ceil(s.categories.length / RECEIPT_PAGE_SIZE));
    const at = Math.min(Math.max(0, page), pages - 1);
    const rows = s.categories.slice(at * RECEIPT_PAGE_SIZE, (at + 1) * RECEIPT_PAGE_SIZE).map((cat, k) => [{
      text: labelOf(cat, s.categories), callback_data: `${P}s:${token}:${n}:${at * RECEIPT_PAGE_SIZE + k}`,
    }]);
    const nav = [
      ...(at > 0 ? [{ text: '‹ Prev', callback_data: `${P}p:${token}:${n}:${at - 1}` }] : []),
      ...(s.charge.items.length > 1 ? [{ text: '« Back', callback_data: `${P}o:${token}` }] : []),
      ...(at < pages - 1 ? [{ text: 'Next ›', callback_data: `${P}p:${token}:${n}:${at + 1}` }] : []),
    ];
    if (nav.length > 0) rows.push(nav);
    return {
      text: escapeMarkdown(`Category for "${cut(s.charge.items[n].title, 60)}"?`),
      keyboard: { inline_keyboard: rows } satisfies InlineKeyboard,
    };
  };

  const sessionOf = (token: string | undefined) => (token === undefined ? undefined : sessions.get(token));
  const index = (v: string | undefined, max: number): number | null => {
    const i = Number(v);
    return v !== undefined && /^\d+$/.test(v) && i < max ? i : null;
  };

  return {
    notice(filed) {
      const text = amazonItemsNoticeText(filed);
      if (text === null) return null;
      const buttons = filed.filter((c) => c.fromModel).slice(0, MAX_CHANGE_BUTTONS).map((c) => [changeButton(c, mint(c))]);
      return { text, keyboard: { inline_keyboard: buttons } };
    },

    handles: (data) => data.startsWith(P),

    async onCallback(cb, ui) {
      try {
        const [kind, token, a, b] = cb.data.slice(P.length).split(':');
        const s = sessionOf(token);
        if (!s) return void await ui.answer(AMAZON_ITEMS_EXPIRED);
        const { charge } = s;

        if (kind === 'o' || kind === 'i') {
          // The snapshot is taken on open and kept, so the indexes a later tap carries mean what this message showed.
          if (kind === 'o' || s.categories.length === 0) s.categories = await deps.categories();
          if (kind === 'o' && charge.items.length > 1) {
            const v = itemList(token, s);
            return void await ui.edit(v.text, v.keyboard);
          }
          const n = kind === 'o' ? 0 : index(a, charge.items.length);
          if (n === null) return void await ui.answer(AMAZON_ITEMS_EXPIRED);
          const v = picker(token, s, n, 0);
          return void await ui.edit(v.text, v.keyboard);
        }

        if (kind === 'p') {
          const n = index(a, charge.items.length);
          if (n === null || s.categories.length === 0) return void await ui.answer(AMAZON_ITEMS_EXPIRED);
          const v = picker(token, s, n, Number(b) || 0);
          return void await ui.edit(v.text, v.keyboard);
        }

        if (kind === 's') {
          const n = index(a, charge.items.length);
          const k = index(b, s.categories.length);
          if (n === null || k === null) return void await ui.answer(AMAZON_ITEMS_EXPIRED);
          const cat = s.categories[k];
          const item = charge.items[n];
          const categoryOf = charge.categoryOf.map((id, i) => (i === n ? cat.id : id));
          // The old filing knows names the snapshot may not (a category deleted since), so it backs the snapshot up.
          const oldNames = new Map<string, string>();
          if ('lines' in charge.filing) for (const l of charge.filing.lines) oldNames.set(l.categoryId, l.categoryName);
          else oldNames.set(charge.filing.categoryId, charge.filing.categoryName);
          const nameOf = (id: string) => s.categories.find((c) => c.id === id)?.name ?? oldNames.get(id) ?? '';
          const next = itemFilingFor(charge.items, categoryOf, charge.amountCents, nameOf);
          const correction: ItemFiling = { text: item.title, categoryId: cat.id };
          try {
            await applyItemFiling(deps.wf, charge.activityId, charge.filing, next, charge.items, categoryOf);
          } catch (err) {
            // Never reported as done: the person is told it did not happen and nothing is recorded.
            deps.log(`Amazon items: could not change ${charge.activityId}: ${String(err)}`);
            return void await ui.answer(`Couldn't change it: ${err instanceof Error ? err.message : String(err)}`);
          }
          // After the write, so a refused change teaches nothing; a failure to remember must not hide a change that happened.
          await deps.remember(correction).catch((err) => deps.log(`Amazon items: could not remember the correction: ${String(err)}`));
          const updated: AmazonItemsCharge = { ...charge, categoryOf, filing: next };
          deps.record(itemsFiledDraft(updated, charge.filing, 'you', correction));
          s.charge = updated;
          await ui.edit(`*Amazon charge changed*\n${filingLine(updated)}`, { inline_keyboard: [[changeButton(updated, token)]] });
          return void await ui.answer(`Set to ${cat.name}`);
        }

        await ui.answer(AMAZON_ITEMS_EXPIRED);
      } catch (err) {
        deps.log(`Amazon items menu failed: ${String(err)}`);
        await ui.answer('Could not save that — try again.').catch(() => {});
      }
    },
  };
}
