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
import { randomBytes } from 'node:crypto';
import { MENU_CALLBACK_PREFIX } from '../../shared/categorize-menu.js';
import { changeMoney, type ChangeDraft, type ItemFilingSide } from '../../shared/change-entries.js';
import type { ItemFiling } from '../../shared/receipt-categories.js';
import { RECEIPT_PAGE_SIZE, type ReceiptCategory } from '../../shared/receipt-flow.js';
import { escapeMarkdown, type InlineKeyboard } from '../../shared/telegram.js';
import {
  applyItemFiling, itemFilingFor, itemsFiledDraft, type AmazonItemsCharge, type ItemFilingWriter,
} from './amazon-items-filing.js';

export const AMAZON_ITEMS_CALLBACK_PREFIX = `${MENU_CALLBACK_PREFIX}ai:`;
export const AMAZON_ITEMS_EXPIRED = 'That notice has expired — change it in Wealthfolio';
export const AMAZON_ITEMS_CHANGED = 'That charge has changed since — change it in Wealthfolio';

/** A notice lists this many charge lines; Telegram rejects text over 4096 characters, and a first sweep after a
 *  deploy can file a large backlog. */
const MAX_NOTICE_LINES = 20;
/** answerCallbackQuery refuses text over 200 characters. */
const MAX_TOAST = 180;

const MAX_CHANGE_BUTTONS = 5;
/** Bounded so a long-running daemon cannot collect sessions for notices nobody taps; the oldest go first. */
const MAX_SESSIONS = 50;

export interface AmazonItemsMenuDeps {
  /** Every spending category, subcategories included (no sync bookkeeping). */
  categories(): Promise<ReceiptCategory[]>;
  wf: ItemFilingWriter;
  /** The charge's filing as Wealthfolio has it right now; undefined = could not be read. */
  currentFiling(activityId: string): Promise<ItemFilingSide | undefined>;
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

function noticeText(charges: readonly AmazonItemsCharge[], header: string): string {
  const lines = charges.slice(0, MAX_NOTICE_LINES).map(filingLine);
  if (charges.length > MAX_NOTICE_LINES) lines.push(`+ ${charges.length - MAX_NOTICE_LINES} more — see the change log`);
  return [header, ...lines].join('\n');
}

export function amazonItemsNoticeText(filed: readonly AmazonItemsCharge[]): string | null {
  const shown = filed.filter((c) => c.fromModel);
  return shown.length === 0 ? null : noticeText(shown, '*Amazon charges filed*');
}

/** Same filing, ignoring names and line order: one category by id, a split by its (category, cents) pairs. */
function filingKey(f: ItemFilingSide): string {
  if (f === null) return 'none';
  if ('lines' in f) return `split:${f.lines.map((l) => `${l.categoryId}=${l.cents}`).sort().join(',')}`;
  return f.categoryId ? `one:${f.categoryId}` : 'none';
}

/** The charges one message shows; a tap on any of them redraws all of them. */
interface Notice { sessions: Session[]; /** Charges past the button limit: listed, not tappable. */ rest: AmazonItemsCharge[] }

interface Session { token: string; charge: AmazonItemsCharge; categories: ReceiptCategory[]; notice: Notice }

export function createAmazonItemsMenu(deps: AmazonItemsMenuDeps): AmazonItemsMenu {
  const sessions = new Map<string, Session>();
  let counter = 0;
  // A restart resets the counter; without a per-process prefix an old notice's button would open a NEW charge.
  const run = randomBytes(4).toString('hex');
  const P = AMAZON_ITEMS_CALLBACK_PREFIX;

  const mint = (charge: AmazonItemsCharge, notice: Notice): string => {
    const token = `${run}.${++counter}`;
    const session: Session = { token, charge, categories: [], notice };
    notice.sessions.push(session);
    sessions.set(token, session);
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    return token;
  };

  const changeButton = (c: AmazonItemsCharge, token: string) => ({ text: `Change ${changeMoney(c.amountCents)}`, callback_data: `${P}o:${token}` });

  /** The whole notice, every charge at its current filing, a Change button for each that can still be tapped. */
  const renderNotice = (notice: Notice, header: string) => ({
    text: noticeText([...notice.sessions.map((x) => x.charge), ...notice.rest], header),
    keyboard: {
      inline_keyboard: notice.sessions.slice(0, MAX_CHANGE_BUTTONS).filter((x) => sessions.get(x.token) === x)
        .map((x) => [changeButton(x.charge, x.token)]),
    } satisfies InlineKeyboard,
  });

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
      inline_keyboard: [
        ...s.charge.items.map((item, n) => {
          const name = nameFor(s, n);
          return [{ text: cut(name ? `${item.title} · ${name}` : item.title, 60), callback_data: `${P}i:${token}:${n}` }];
        }),
        [{ text: '« Back', callback_data: `${P}b:${token}` }],
      ],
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
      // Always a way back (the item list, or the notice for one item), so an empty category list is no dead end.
      { text: '« Back', callback_data: s.charge.items.length > 1 ? `${P}o:${token}` : `${P}b:${token}` },
      ...(at < pages - 1 ? [{ text: 'Next ›', callback_data: `${P}p:${token}:${n}:${at + 1}` }] : []),
    ];
    rows.push(nav);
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
      const notice: Notice = { sessions: [], rest: [] };
      const shown = filed.filter((c) => c.fromModel);
      shown.forEach((c, i) => { if (i < MAX_CHANGE_BUTTONS) mint(c, notice); else notice.rest.push(c); });
      return { text, keyboard: { inline_keyboard: notice.sessions.map((x) => [changeButton(x.charge, x.token)]) } };
    },

    handles: (data) => data.startsWith(P),

    async onCallback(cb, ui) {
      const say = (text?: string) => ui.answer(text === undefined ? undefined : cut(text, MAX_TOAST));
      try {
        const [kind, token, a, b] = cb.data.slice(P.length).split(':');
        const s = sessionOf(token);
        if (!s) return void await say(AMAZON_ITEMS_EXPIRED);
        const { charge } = s;
        // Navigation edits the message and then answers, or Telegram's spinner runs until it times out.
        const show = async (v: { text: string; keyboard: InlineKeyboard }) => { await ui.edit(v.text, v.keyboard); await say(); };

        if (kind === 'b') return void await show(renderNotice(s.notice, '*Amazon charges filed*'));

        if (kind === 'o' || kind === 'i') {
          // The snapshot is taken on open and kept, so the indexes a later tap carries mean what this message showed.
          if (kind === 'o' || s.categories.length === 0) s.categories = await deps.categories();
          if (kind === 'o' && charge.items.length > 1) return void await show(itemList(token, s));
          const n = kind === 'o' ? 0 : index(a, charge.items.length);
          if (n === null) return void await say(AMAZON_ITEMS_EXPIRED);
          return void await show(picker(token, s, n, 0));
        }

        if (kind === 'p') {
          const n = index(a, charge.items.length);
          if (n === null || s.categories.length === 0) return void await say(AMAZON_ITEMS_EXPIRED);
          return void await show(picker(token, s, n, Number(b) || 0));
        }

        if (kind === 's') {
          const n = index(a, charge.items.length);
          const k = index(b, s.categories.length);
          if (n === null || k === null) return void await say(AMAZON_ITEMS_EXPIRED);
          const cat = s.categories[k];
          const item = charge.items[n];
          if (charge.categoryOf[n] === cat.id) return void await say(`Already under ${cat.name}`);

          // The notice's filing may be stale: the person can have set a category by hand, or a receipt split the
          // charge, since. Writing from it would overwrite that and record a wrong "before" for Undo.
          let live: ItemFilingSide | undefined;
          try { live = await deps.currentFiling(charge.activityId); } catch (err) { deps.log(`Amazon items: could not read ${charge.activityId}: ${String(err)}`); }
          if (live === undefined || filingKey(live) !== filingKey(charge.filing)) return void await say(AMAZON_ITEMS_CHANGED);

          const categoryOf = charge.categoryOf.map((id, i) => (i === n ? cat.id : id));
          // The old filing knows names the snapshot may not (a category deleted since), so it backs the snapshot up.
          const oldNames = new Map<string, string>();
          if ('lines' in charge.filing) for (const l of charge.filing.lines) oldNames.set(l.categoryId, l.categoryName);
          else oldNames.set(charge.filing.categoryId, charge.filing.categoryName);
          const nameOf = (id: string) => s.categories.find((c) => c.id === id)?.name ?? oldNames.get(id) ?? '';
          const next = itemFilingFor(charge.items, categoryOf, charge.amountCents, nameOf);
          const correction: ItemFiling = { text: item.title, categoryId: cat.id };
          const remember = async (): Promise<boolean> => {
            try { await deps.remember(correction); return true; } catch (err) {
              deps.log(`Amazon items: could not remember the correction: ${String(err)}`);
              return false;
            }
          };
          if (filingKey(next) === filingKey(live)) {
            // The price fallback (or a $0 split line) files the charge the same way whatever this item is: nothing to
            // write or record, but the correction still applies to future charges with this item.
            const saved = await remember();
            s.charge = { ...charge, categoryOf };
            const where = 'lines' in next ? 'stays split' : `stays under ${next.categoryName}`;
            return void await say(saved ? `Remembered for next time — this charge ${where}` : `This charge ${where}, and I couldn't remember it for next time`);
          }
          try {
            await applyItemFiling(deps.wf, charge.activityId, live, next, charge.items, categoryOf);
          } catch (err) {
            // Never reported as done: the person is told it did not happen and nothing is recorded.
            deps.log(`Amazon items: could not change ${charge.activityId}: ${String(err)}`);
            return void await say(`Couldn't change it: ${err instanceof Error ? err.message : String(err)}`);
          }
          // After the write, so a refused change teaches nothing; a failure to remember must not hide a change that happened.
          const remembered = await remember();
          const updated: AmazonItemsCharge = { ...charge, categoryOf, filing: next };
          deps.record(itemsFiledDraft(updated, live, 'you', correction));
          s.charge = updated;
          const v = renderNotice(s.notice, '*Amazon charge changed*');
          await ui.edit(v.text, v.keyboard);
          return void await say(remembered ? `Set to ${cat.name}` : `Set to ${cat.name} — couldn't remember it for next time`);
        }

        await say(AMAZON_ITEMS_EXPIRED);
      } catch (err) {
        deps.log(`Amazon items menu failed: ${String(err)}`);
        await ui.answer('Could not save that — try again.').catch(() => {});
      }
    },
  };
}
