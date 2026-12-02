import { describe, it, expect, vi } from 'vitest';
import type { AmazonItem } from '../../shared/amazon.js';
import type { ChangeDraft, ItemFilingSide } from '../../shared/change-entries.js';
import { accountTxKey } from '../../shared/transfers.js';
import type { AmazonItemsCharge } from './amazon-items-filing.js';
import { AMAZON_ITEMS_EXPIRED, amazonItemsNoticeText, createAmazonItemsMenu, type AmazonItemsMenuDeps } from './amazon-items-menu.js';

const BOOTS: AmazonItem = { title: "Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium", quantity: 1, unitCents: 5098 };
const FISH: AmazonItem = { title: 'Nature Made Fish Oil 1000 mg, 250 Softgels', quantity: 1, unitCents: 2914 };
const CATS = [
  { id: 'cat-clo', name: 'Clothing', parentId: null }, { id: 'cat-hea', name: 'Health', parentId: null },
  { id: 'cat-sho', name: 'Shopping', parentId: null }, { id: 'cat-shoes', name: 'Shoes', parentId: 'cat-sho' },
  ...Array.from({ length: 8 }, (_, i) => ({ id: `cat-x${i}`, name: `Extra ${i}`, parentId: null })),
];
const charge = (over: Partial<AmazonItemsCharge> = {}): AmazonItemsCharge => ({
  txKey: accountTxKey('sfin-1', 'TRN-1'), activityId: 'act-1', account: { sfinId: 'sfin-1', wfId: 'wf-card', name: 'Card' },
  description: 'AMAZON MKTPL*BB1', amountCents: 5562, signedCents: -5562, date: '2026-11-28',
  items: [BOOTS], categoryOf: ['cat-clo'], filing: { categoryId: 'cat-clo', categoryName: 'Clothing' }, fromModel: true, ...over,
});
const split = () => charge({
  activityId: 'act-2', description: 'AMAZON MKTPL*CC2', amountCents: 8741, signedCents: -8741, items: [BOOTS, FISH], categoryOf: ['cat-clo', 'cat-hea'],
  filing: { lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 }] },
});

function make(over: Partial<AmazonItemsMenuDeps> = {}) {
  const writes: string[] = [];
  const remembered: Array<{ text: string; categoryId: string }> = [];
  const recorded: ChangeDraft[] = [];
  // What Wealthfolio "has" right now, by activity: starts as each charge's own filing.
  const live: Record<string, ItemFilingSide | undefined> = { 'act-1': charge().filing, 'act-2': split().filing, 'act-3': charge().filing };
  const deps: AmazonItemsMenuDeps = {
    currentFiling: vi.fn(async (id: string) => live[id]),
    categories: vi.fn(async () => CATS),
    wf: {
      // The live filing follows the writes, as Wealthfolio's would.
      assign: vi.fn(async (id: string, c: string) => { writes.push(`assign ${id} ${c}`); live[id] = { categoryId: c, categoryName: CATS.find((x) => x.id === c)!.name }; }),
      replaceSplits: vi.fn(async (id: string, lines) => {
        writes.push(`split ${id} ${lines.map((l) => `${l.categoryId}=${l.amount}`).join(',')}`);
        live[id] = { lines: lines.map((l) => ({ categoryId: l.categoryId, categoryName: CATS.find((x) => x.id === l.categoryId)!.name, cents: Math.round(Number(l.amount) * 100) })) };
      }),
      clearSplits: vi.fn(async (id: string) => { writes.push(`clear ${id}`); live[id] = null; }),
    },
    remember: vi.fn(async (f) => { remembered.push(f); }),
    record: (d) => { recorded.push(d); },
    log: vi.fn(),
    ...over,
  };
  return { menu: createAmazonItemsMenu(deps), deps, writes, remembered, recorded, live };
}
const ui = () => ({ edit: vi.fn(async (_t: string, _k?: unknown) => {}), answer: vi.fn(async (_t?: string) => {}) });
const buttons = (kb: any) => kb.inline_keyboard.flat() as Array<{ text: string; callback_data: string }>;

describe('the Amazon items notice', () => {
  it('lists what the model filed, one line a charge, plain values escaped', () => {
    expect(amazonItemsNoticeText([charge(), split(), charge({ activityId: 'act-3', fromModel: false })])).toBe([
      '*Amazon charges filed*',
      "• $55.62 Lands' End Waterproof Insulated Womens… → Clothing",
      '• $87.41 split: Clothing $55.62 · Health $31.79',
    ].join('\n'));
    expect(amazonItemsNoticeText([charge({ filing: { categoryId: 'c', categoryName: 'Kids_Toys' } })])).toContain('→ Kids\\_Toys');
  });

  it('shortens a title by characters, never cutting an emoji in half', () => {
    // The emoji sits where a 40-character cut falls; sliced by UTF-16 units it would leave a lone surrogate.
    const emoji = { title: `${'x'.repeat(38)}😀 Gift Wrap Set`, quantity: 1, unitCents: 5098 };
    expect(amazonItemsNoticeText([charge({ items: [emoji] })])).toBe(['*Amazon charges filed*', `• $55.62 ${'x'.repeat(38)}😀… → Clothing`].join('\n'));
  });

  it('says nothing when the model filed nothing', () => {
    expect(amazonItemsNoticeText([charge({ fromModel: false })])).toBeNull();
    expect(make().menu.notice([charge({ fromModel: false })])).toBeNull();
  });

  it('offers one "Change $…" button a charge, at most five, inside Telegram\'s 64 bytes', () => {
    const view = make().menu.notice(Array.from({ length: 7 }, (_, i) => charge({ activityId: `act-${i}` })))!;
    const all = buttons(view.keyboard);
    expect(all).toHaveLength(5);
    expect(all[0].text).toBe('Change $55.62');
    for (const b of all) {
      expect(b.callback_data.startsWith('cz:ai:o:')).toBe(true);
      expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    }
  });

  it('claims only its own taps', () => {
    const { menu } = make();
    expect(menu.handles('cz:ai:o:1')).toBe(true);
    for (const other of ['cz:al:1', 'cz:alc:1:0', 'cz:rc:ok:p1', 'cz:3:2']) expect(menu.handles(other)).toBe(false);
  });
});

describe('Change', () => {
  it('answers every navigation tap so the spinner stops', async () => {
    const { menu } = make();
    const u = ui();
    await menu.onCallback({ data: buttons(menu.notice([split()])!.keyboard)[0].callback_data }, u);
    expect(u.answer).toHaveBeenCalledTimes(1);
    await menu.onCallback({ data: buttons(u.edit.mock.calls[0][1])[0].callback_data }, u);
    const next = buttons(u.edit.mock.calls[1][1]).find((b) => b.text === 'Next ›')!;
    await menu.onCallback({ data: next.callback_data }, u);
    await menu.onCallback({ data: buttons(u.edit.mock.calls[2][1]).find((b) => b.text === '« Back')!.callback_data }, u);
    expect(u.edit).toHaveBeenCalledTimes(4);
    expect(u.answer).toHaveBeenCalledTimes(4);
  });

  it('refuses, writing nothing, when the charge changed since the notice', async () => {
    const m = make();
    m.live['act-1'] = { categoryId: 'cat-hea', categoryName: 'Health' };
    const u = ui();
    await m.menu.onCallback({ data: buttons(m.menu.notice([charge()])!.keyboard)[0].callback_data }, u);
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[0][1]).find((b) => b.text === 'Shopping')!.callback_data }, u);
    expect(u.answer).toHaveBeenLastCalledWith('That charge has changed since — change it in Wealthfolio');
    expect([m.writes, m.remembered, m.recorded]).toEqual([[], [], []]);
  });

  it('refuses when the live filing cannot be read, and records the live one as "before" when it matches', async () => {
    const m = make();
    m.live['act-1'] = undefined;
    const u = ui();
    await m.menu.onCallback({ data: buttons(m.menu.notice([charge()])!.keyboard)[0].callback_data }, u);
    const pick = buttons(u.edit.mock.calls[0][1]).find((b) => b.text === 'Health')!.callback_data;
    await m.menu.onCallback({ data: pick }, u);
    expect(u.answer).toHaveBeenLastCalledWith('That charge has changed since — change it in Wealthfolio');
    expect(m.writes).toEqual([]);
    m.live['act-1'] = { categoryId: 'cat-clo', categoryName: 'Clothing' };
    await m.menu.onCallback({ data: pick }, u);
    expect(m.writes).toEqual(['assign act-1 cat-hea']);
    expect(m.recorded[0].before).toEqual({ categoryId: 'cat-clo', categoryName: 'Clothing' });
  });

  it('answers a notice from before a restart as expired (tokens carry a per-process prefix)', async () => {
    const old = make();
    const data = buttons(old.menu.notice([charge()])!.keyboard)[0].callback_data;
    const fresh = make();
    fresh.menu.notice([charge()]);
    const u = ui();
    await fresh.menu.onCallback({ data }, u);
    expect(u.answer).toHaveBeenLastCalledWith(AMAZON_ITEMS_EXPIRED);
    expect(u.edit).not.toHaveBeenCalled();
    const { menu } = make();
    const open = buttons(menu.notice([split()])!.keyboard)[0].callback_data;
    const u2 = ui();
    await menu.onCallback({ data: open }, u2);
    const longest = Math.max(...buttons(u2.edit.mock.calls[0][1]).map((b) => Buffer.byteLength(b.callback_data)));
    await menu.onCallback({ data: buttons(u2.edit.mock.calls[0][1])[0].callback_data }, u2);
    for (const b of buttons(u2.edit.mock.calls[1][1])) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    expect(longest).toBeLessThanOrEqual(64);
  });

  it('keeps the whole notice after a change, and Back redraws it', async () => {
    const m = make();
    const view = m.menu.notice([charge(), charge({ activityId: 'act-3', description: 'AMAZON MKTPL*DD3' })])!;
    const [first, second] = buttons(view.keyboard);
    const u = ui();
    await m.menu.onCallback({ data: first.callback_data }, u);
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[0][1]).find((b) => b.text === 'Health')!.callback_data }, u);
    const done = u.edit.mock.calls[1];
    expect(done[0]).toBe(["*Amazon charge changed*", "• $55.62 Lands' End Waterproof Insulated Womens… → Health", "• $55.62 Lands' End Waterproof Insulated Womens… → Clothing"].join('\n'));
    expect(buttons(done[1])).toHaveLength(2);
    await m.menu.onCallback({ data: second.callback_data }, u);
    expect(u.edit.mock.calls[2][0]).toContain('Category for');
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[2][1]).find((b) => b.text === '« Back')!.callback_data }, u);
    expect(u.edit.mock.calls[3][0].startsWith('*Amazon charges filed*')).toBe(true);
    expect(buttons(u.edit.mock.calls[3][1])).toHaveLength(2);
    expect(buttons(u.edit.mock.calls[3][1])[1].callback_data).toBe(second.callback_data);
  });

  it('allows a second Change on the same charge, with the first change as "before"', async () => {
    const m = make();
    const open = buttons(m.menu.notice([charge()])!.keyboard)[0].callback_data;
    const u = ui();
    for (const name of ['Health', 'Shopping']) {
      await m.menu.onCallback({ data: open }, u);
      const pick = buttons(u.edit.mock.calls[u.edit.mock.calls.length - 1][1]).find((b) => b.text === name)!.callback_data;
      await m.menu.onCallback({ data: pick }, u);
    }
    expect(m.writes).toEqual(['assign act-1 cat-hea', 'assign act-1 cat-sho']);
    expect(m.recorded[1].before).toEqual({ categoryId: 'cat-hea', categoryName: 'Health' });
  });

  it('only remembers a change that leaves the whole filing as it is', async () => {
    const m = make();
    const X: AmazonItem = { title: 'Mystery gadget', quantity: 1, unitCents: null };
    const c = charge({ items: [BOOTS, X], categoryOf: ['cat-clo', 'cat-clo'] });
    const u = ui();
    await m.menu.onCallback({ data: buttons(m.menu.notice([c])!.keyboard)[0].callback_data }, u);
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[0][1])[1].callback_data }, u);
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[1][1]).find((b) => b.text === 'Health')!.callback_data }, u);
    expect([m.writes, m.recorded]).toEqual([[], []]);
    expect(m.remembered).toEqual([{ text: 'Mystery gadget', categoryId: 'cat-hea' }]);
    expect(u.answer).toHaveBeenLastCalledWith('Remembered for next time — this charge stays under Clothing');
  });

  it('says when it could not remember the correction, but still shows the change', async () => {
    const m = make({ remember: vi.fn(async () => { throw new Error('secret locked'); }) });
    const u = ui();
    await m.menu.onCallback({ data: buttons(m.menu.notice([charge()])!.keyboard)[0].callback_data }, u);
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[0][1]).find((b) => b.text === 'Health')!.callback_data }, u);
    expect(u.answer).toHaveBeenLastCalledWith("Set to Health — couldn't remember it for next time");
    expect(m.recorded).toHaveLength(1);
  });

  it('caps the notice at 20 lines and says how many more', () => {
    const text = amazonItemsNoticeText(Array.from({ length: 25 }, (_, i) => charge({ activityId: `a${i}` })))!;
    expect(text.split('\n')).toHaveLength(1 + 20 + 1);
    expect(text.endsWith('+ 5 more — see the change log')).toBe(true);
  });

  it('writes nothing when the item is already under that category', async () => {
    const m = make();
    const u = ui();
    await m.menu.onCallback({ data: buttons(m.menu.notice([charge()])!.keyboard)[0].callback_data }, u);
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[0][1]).find((b) => b.text === 'Clothing')!.callback_data }, u);
    expect(u.answer).toHaveBeenLastCalledWith('Already under Clothing');
    expect([m.writes, m.remembered, m.recorded]).toEqual([[], [], []]);
  });

  it('opens the category picker straight away for a one-item charge, every category, eight a page', async () => {
    const { menu } = make();
    const open = buttons(menu.notice([charge()])!.keyboard)[0].callback_data;
    const u = ui();
    await menu.onCallback({ data: open }, u);
    const page0 = buttons(u.edit.mock.calls[0][1]);
    expect(page0.slice(0, 8).map((b) => b.text)).toEqual(['Clothing', 'Health', 'Shopping', 'Shopping / Shoes', 'Extra 0', 'Extra 1', 'Extra 2', 'Extra 3']);
    const next = page0.find((b) => b.text === 'Next ›')!;
    await menu.onCallback({ data: next.callback_data }, u);
    expect(buttons(u.edit.mock.calls[1][1]).map((b) => b.text)).toEqual(['Extra 4', 'Extra 5', 'Extra 6', 'Extra 7', '‹ Prev', '« Back']);
  });

  it('opens the item list first for a charge with several items', async () => {
    const { menu } = make();
    const u = ui();
    await menu.onCallback({ data: buttons(menu.notice([split()])!.keyboard)[0].callback_data }, u);
    // The title is cut, never the category it is under.
    expect(buttons(u.edit.mock.calls[0][1]).map((b) => b.text)).toEqual([
      "Lands' End Waterproof Insulated Womens… · Clothing", 'Nature Made Fish Oil 1000 mg, 250 Softg… · Health', '« Back',
    ]);
  });

  it('stores the correction, re-files the whole charge, records a Change and shows it', async () => {
    const { menu, writes, remembered, recorded } = make();
    const u = ui();
    await menu.onCallback({ data: buttons(menu.notice([split()])!.keyboard)[0].callback_data }, u);
    await menu.onCallback({ data: buttons(u.edit.mock.calls[0][1])[1].callback_data }, u); // the fish oil
    const clothing = buttons(u.edit.mock.calls[1][1]).find((b) => b.text === 'Clothing')!;
    await menu.onCallback({ data: clothing.callback_data }, u);
    expect(remembered).toEqual([{ text: FISH.title, categoryId: 'cat-clo' }]);
    expect(writes).toEqual(['clear act-2', 'assign act-2 cat-clo']);
    expect(recorded).toEqual([expect.objectContaining({
      kind: 'amazon-items-filed', actor: 'you', summary: 'Filed AMAZON MKTPL*CC2 under Clothing (Amazon items)',
      before: { lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 }] },
      after: expect.objectContaining({ categoryId: 'cat-clo', correction: { text: FISH.title, categoryId: 'cat-clo' } }),
    })]);
    expect(u.edit.mock.calls[2][0]).toBe(["*Amazon charge changed*", "• $87.41 Lands' End Waterproof Insulated Womens… + 1 more → Clothing"].join('\n'));
  });

  it('says so and records nothing when Wealthfolio refuses', async () => {
    const m = make();
    (m.deps.wf.assign as any).mockImplementationOnce(async () => { throw new Error('account is not in Spending'); });
    const u = ui();
    await m.menu.onCallback({ data: buttons(m.menu.notice([charge()])!.keyboard)[0].callback_data }, u);
    await m.menu.onCallback({ data: buttons(u.edit.mock.calls[0][1]).find((b) => b.text === 'Health')!.callback_data }, u);
    expect(u.answer).toHaveBeenLastCalledWith("Couldn't change it: account is not in Spending");
    expect(m.recorded).toEqual([]);
  });

  it('answers a stale tap, and drops the oldest of more than 50 notices', async () => {
    const { menu } = make();
    const u = ui();
    await menu.onCallback({ data: 'cz:ai:o:999' }, u);
    expect(u.answer).toHaveBeenLastCalledWith(AMAZON_ITEMS_EXPIRED);
    const first = buttons(menu.notice([charge()])!.keyboard)[0].callback_data;
    for (let i = 0; i < 50; i++) menu.notice([charge({ activityId: `act-${i}` })]);
    await menu.onCallback({ data: first }, u);
    expect(u.answer).toHaveBeenLastCalledWith(AMAZON_ITEMS_EXPIRED);
    expect(u.edit).not.toHaveBeenCalled();
  });
});
