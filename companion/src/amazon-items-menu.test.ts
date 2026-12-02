import { describe, it, expect, vi } from 'vitest';
import type { AmazonItem } from '../../shared/amazon.js';
import type { ChangeDraft } from '../../shared/change-entries.js';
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
  const deps: AmazonItemsMenuDeps = {
    categories: vi.fn(async () => CATS),
    wf: {
      assign: vi.fn(async (id: string, c: string) => { writes.push(`assign ${id} ${c}`); }),
      replaceSplits: vi.fn(async (id: string, lines) => { writes.push(`split ${id} ${lines.map((l) => `${l.categoryId}=${l.amount}`).join(',')}`); }),
      clearSplits: vi.fn(async (id: string) => { writes.push(`clear ${id}`); }),
    },
    remember: vi.fn(async (f) => { remembered.push(f); }),
    record: (d) => { recorded.push(d); },
    log: vi.fn(),
    ...over,
  };
  return { menu: createAmazonItemsMenu(deps), deps, writes, remembered, recorded };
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
  it('opens the category picker straight away for a one-item charge, every category, eight a page', async () => {
    const { menu } = make();
    const open = buttons(menu.notice([charge()])!.keyboard)[0].callback_data;
    const u = ui();
    await menu.onCallback({ data: open }, u);
    const page0 = buttons(u.edit.mock.calls[0][1]);
    expect(page0.slice(0, 8).map((b) => b.text)).toEqual(['Clothing', 'Health', 'Shopping', 'Shopping / Shoes', 'Extra 0', 'Extra 1', 'Extra 2', 'Extra 3']);
    const next = page0.find((b) => b.text === 'Next ›')!;
    await menu.onCallback({ data: next.callback_data }, u);
    expect(buttons(u.edit.mock.calls[1][1]).map((b) => b.text)).toEqual(['Extra 4', 'Extra 5', 'Extra 6', 'Extra 7', '‹ Prev']);
  });

  it('opens the item list first for a charge with several items', async () => {
    const { menu } = make();
    const u = ui();
    await menu.onCallback({ data: buttons(menu.notice([split()])!.keyboard)[0].callback_data }, u);
    expect(buttons(u.edit.mock.calls[0][1]).map((b) => b.text)).toEqual([
      "Lands' End Waterproof Insulated Womens Snow Boots, Winter B…", 'Nature Made Fish Oil 1000 mg, 250 Softgels · Health',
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
