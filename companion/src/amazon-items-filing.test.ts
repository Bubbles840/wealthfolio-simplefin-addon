import { describe, it, expect, vi } from 'vitest';
import type { AmazonItem } from '../../shared/amazon.js';
import type { AmazonLedger } from '../../shared/amazon-ledger.js';
import type { ChangeDraft, ItemFilingSide } from '../../shared/change-entries.js';
import { accountTxKey } from '../../shared/transfers.js';
import type { AmazonFilingRow } from './amazon-filing.js';
import {
  AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP, fileAmazonItemCharges, itemFilingFor, type AmazonItemsFilingDeps,
} from './amazon-items-filing.js';

const KEY = accountTxKey('sfin-1', 'TRN-1');
const BOOTS: AmazonItem = { title: "Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium", quantity: 1, unitCents: 5098 };
const FISH: AmazonItem = { title: 'Nature Made Fish Oil 1000 mg, 250 Softgels', quantity: 1, unitCents: 2914 };
const CATS = [{ id: 'cat-clo', name: 'Clothing' }, { id: 'cat-hea', name: 'Health' }, { id: 'cat-sho', name: 'Shopping' }];
const NAMES: Record<string, string> = { 'cat-clo': 'Clothing', 'cat-hea': 'Health', 'cat-sho': 'Shopping' };
const nameOf = (id: string) => NAMES[id] ?? '';

const row = (over: Partial<AmazonFilingRow> = {}): AmazonFilingRow => ({
  activityId: 'act-1', notes: "AMAZON MKTPL*BB1 · Amazon: items — Lands' End Waterproof · TRN-1", wfAccountId: 'wf-card',
  accountName: 'Card', amountCents: 5562, date: '2026-11-28', direction: 'out', ...over,
});
const ledgerWith = (items: AmazonItem[], totalCents = 5562, consumedBy = KEY, orderId = '111-0000001-0000001'): AmazonLedger => ({
  [`${orderId}|shipped|${totalCents}`]: {
    orderId, kind: 'shipped', totalCents, itemCount: items.length, labels: [], items, emailDate: '2026-11-27', consumedBy,
  },
});

function make(over: Partial<AmazonItemsFilingDeps> = {}) {
  const writes: string[] = [];
  const recorded: ChangeDraft[] = [];
  let attempts: Record<string, number> = {};
  const deps: AmazonItemsFilingDeps = {
    uncategorized: vi.fn(async () => [row()]),
    ruleCategorized: vi.fn(async () => []),
    categories: vi.fn(async () => CATS),
    ledger: vi.fn(async () => ledgerWith([BOOTS])),
    readConfig: vi.fn(async () => ({})),
    amazonFilings: vi.fn(async () => []),
    receiptFilings: vi.fn(async () => []),
    readAttempts: vi.fn(async () => ({ ...attempts })),
    writeAttempts: vi.fn(async (next) => { attempts = next; }),
    categorizeItems: vi.fn(async (_store: string, titles: string[]) => ({ state: 'ok' as const, ids: titles.map(() => 'cat-clo') })),
    wf: {
      assign: vi.fn(async (id: string, cat: string) => { writes.push(`assign ${id} ${cat}`); }),
      replaceSplits: vi.fn(async (id: string, lines) => { writes.push(`split ${id} ${lines.map((l) => `${l.categoryId}=${l.amount}`).join(',')}`); }),
      clearSplits: vi.fn(async (id: string) => { writes.push(`clear ${id}`); }),
    },
    // Unchanged since the sweep read the rows: an uncategorised charge reads back as no filing.
    currentFiling: vi.fn(async (): Promise<ItemFilingSide | undefined> => null),
    sfinAccountOf: (wf) => (wf === 'wf-card' ? 'sfin-1' : undefined),
    noAutoFile: () => false,
    record: (d) => { recorded.push(d); },
    log: vi.fn(),
    ...over,
  };
  return { deps, writes, recorded, attempts: () => attempts, setAttempts: (a: Record<string, number>) => { attempts = a; } };
}

describe('itemFilingFor', () => {
  it('files one category whole', () => {
    expect(itemFilingFor([BOOTS, FISH], ['cat-clo', 'cat-clo'], 8741, nameOf)).toEqual({ categoryId: 'cat-clo', categoryName: 'Clothing' });
  });

  it('splits several categories by item price, in whole cents that add up to the charge', () => {
    expect(itemFilingFor([BOOTS, FISH], ['cat-clo', 'cat-hea'], 8741, nameOf)).toEqual({ lines: [
      { categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 },
    ] });
  });

  it('falls back to the biggest item when the prices come to more than the charge', () => {
    // #96: `$6390` against a $59.54 total, a discount whose item is unknown.
    const a = { title: 'Coat', quantity: 1, unitCents: 6390 };
    const b = { title: 'Gloves', quantity: 1, unitCents: 1000 };
    expect(itemFilingFor([b, a], ['cat-hea', 'cat-clo'], 5954, nameOf)).toEqual({ categoryId: 'cat-clo', categoryName: 'Clothing' });
  });

  it('falls back below 75% of the charge, and splits at exactly 75%', () => {
    const a = { title: 'A', quantity: 1, unitCents: 2000 };
    const b = { title: 'B', quantity: 1, unitCents: 1000 };
    expect(itemFilingFor([a, b], ['cat-clo', 'cat-hea'], 4001, nameOf)).toEqual({ categoryId: 'cat-clo', categoryName: 'Clothing' });
    expect(itemFilingFor([a, b], ['cat-clo', 'cat-hea'], 4000, nameOf)).toEqual({ lines: [
      { categoryId: 'cat-clo', categoryName: 'Clothing', cents: 2667 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 1333 },
    ] });
  });

  it('weighs an item by unit price times quantity, and takes the first item when no price reads', () => {
    const socks = { title: 'Socks', quantity: 4, unitCents: 1500 };
    const hat = { title: 'Hat', quantity: 1, unitCents: null };
    expect(itemFilingFor([BOOTS, socks, hat], ['cat-clo', 'cat-hea', 'cat-sho'], 20000, nameOf)).toEqual({ categoryId: 'cat-hea', categoryName: 'Health' });
    expect(itemFilingFor([{ ...hat, title: 'A' }, { ...hat, title: 'B' }], ['cat-sho', 'cat-clo'], 1000, nameOf)).toEqual({ categoryId: 'cat-sho', categoryName: 'Shopping' });
  });
});

describe('fileAmazonItemCharges', () => {
  it('files a charge under the category the model picked, and records it as automatic', async () => {
    const m = make();
    const res = await fileAmazonItemCharges(m.deps);
    expect(m.writes).toEqual(['assign act-1 cat-clo']);
    expect(m.deps.categorizeItems).toHaveBeenCalledWith('Amazon', [BOOTS.title], []);
    expect(res.filed).toEqual([expect.objectContaining({
      txKey: KEY, activityId: 'act-1', amountCents: 5562, signedCents: -5562, fromModel: true, categoryOf: ['cat-clo'],
      filing: { categoryId: 'cat-clo', categoryName: 'Clothing' }, description: 'AMAZON MKTPL*BB1',
    })]);
    expect(m.recorded).toEqual([expect.objectContaining({
      kind: 'amazon-items-filed', actor: 'auto', summary: 'Filed AMAZON MKTPL*BB1 under Clothing (Amazon items)',
      subject: expect.objectContaining({ txKeys: [KEY], activityIds: ['act-1'], amountCents: -5562 }),
      before: { categoryId: null, categoryName: null },
      why: "Amazon: items — Lands' End Waterproof Insulated Womens Snow Boots, Winter",
    })]);
  });

  it('splits a mixed package by item price', async () => {
    const m = make({
      uncategorized: vi.fn(async () => [row({ amountCents: 8741 })]),
      ledger: vi.fn(async () => ledgerWith([BOOTS, FISH], 8741)),
      categorizeItems: vi.fn(async () => ({ state: 'ok' as const, ids: ['cat-clo', 'cat-hea'] })),
    });
    await fileAmazonItemCharges(m.deps);
    expect(m.writes).toEqual(['split act-1 cat-clo=55.62,cat-hea=31.79']);
    expect(m.recorded[0].summary).toBe('Split AMAZON MKTPL*BB1 $87.41: Clothing $55.62, Health $31.79');
  });

  it("answers from remembered choices first — Amazon's newest, then the receipt reader's — and files silently", async () => {
    const m = make({
      amazonFilings: vi.fn(async () => [{ text: BOOTS.title, categoryId: 'cat-sho' }, { text: BOOTS.title.toUpperCase(), categoryId: 'cat-clo' }]),
      receiptFilings: vi.fn(async () => [{ text: BOOTS.title, categoryId: 'cat-hea' }]),
    });
    const res = await fileAmazonItemCharges(m.deps);
    expect(m.writes).toEqual(['assign act-1 cat-clo']);
    expect(m.deps.categorizeItems).not.toHaveBeenCalled();
    expect(res.filed[0].fromModel).toBe(false);
  });

  it('asks again about an item whose remembered category no longer exists', async () => {
    const m = make({ amazonFilings: vi.fn(async () => [{ text: BOOTS.title, categoryId: 'cat-gone' }]) });
    await fileAmazonItemCharges(m.deps);
    expect(m.deps.categorizeItems).toHaveBeenCalledTimes(1);
    expect(m.writes).toEqual(['assign act-1 cat-clo']);
  });

  it("replaces a rule's category, recording it as the filing before", async () => {
    const m = make({
      uncategorized: vi.fn(async () => []),
      ruleCategorized: vi.fn(async () => [row({ categoryId: 'cat-sho', categoryName: 'Shopping' })]),
      currentFiling: vi.fn(async () => ({ categoryId: 'cat-sho', categoryName: 'Shopping' })),
    });
    await fileAmazonItemCharges(m.deps);
    expect(m.writes).toEqual(['assign act-1 cat-clo']);
    expect(m.recorded[0].before).toEqual({ categoryId: 'cat-sho', categoryName: 'Shopping' });
  });

  it('leaves a charge whose ledger record is gone, or that has no tx key', async () => {
    for (const over of [
      { ledger: vi.fn(async () => ({})) },
      { ledger: vi.fn(async () => ledgerWith([BOOTS], 5562, accountTxKey('sfin-1', 'TRN-other'))) },
      { sfinAccountOf: () => undefined },
    ] as Array<Partial<AmazonItemsFilingDeps>>) {
      const m = make(over);
      expect(await fileAmazonItemCharges(m.deps)).toEqual({ filed: [], waiting: 0, gaveUp: 0 });
      expect(m.deps.categorizeItems).not.toHaveBeenCalled();
      expect(m.writes).toEqual([]);
      expect(m.attempts()).toEqual({});
    }
  });

  it('leaves a charge the person undid (noAutoFile)', async () => {
    const m = make({ noAutoFile: (k) => k === KEY });
    await fileAmazonItemCharges(m.deps);
    expect(m.writes).toEqual([]);
    expect(m.deps.categorizeItems).not.toHaveBeenCalled();
  });

  it('leaves charges for the next sync while the model is down, counting no attempt and asking only once', async () => {
    const key2 = accountTxKey('sfin-1', 'TRN-2');
    const m = make({
      uncategorized: vi.fn(async () => [row(), row({ activityId: 'act-2', notes: 'AMAZON MKTPL*CC2 · Amazon: items — Fish Oil · TRN-2', amountCents: 2914 })]),
      ledger: vi.fn(async () => ({ ...ledgerWith([BOOTS]), ...ledgerWith([FISH], 2914, key2, '111-0000002-0000002') })),
      categorizeItems: vi.fn(async () => ({ state: 'down' as const, ids: [] })),
    });
    expect(await fileAmazonItemCharges(m.deps)).toEqual({ filed: [], waiting: 2, gaveUp: 0 });
    expect(m.deps.categorizeItems).toHaveBeenCalledTimes(1);
    expect(m.attempts()).toEqual({});
  });

  it('keeps a stored attempt count through a sweep where the model is down', async () => {
    const m = make({ categorizeItems: vi.fn(async () => ({ state: 'down' as const, ids: [] })) });
    m.setAttempts({ [KEY]: 2 });
    expect(await fileAmazonItemCharges(m.deps)).toEqual({ filed: [], waiting: 1, gaveUp: 0 });
    expect(m.attempts()).toEqual({ [KEY]: 2 });
    expect(m.deps.writeAttempts).not.toHaveBeenCalled();
  });

  it("keeps the model out of it when the Amazon card's switch is off, but still files remembered items", async () => {
    const m = make({ readConfig: vi.fn(async () => ({ itemCategoriesFromModel: false })) });
    expect(await fileAmazonItemCharges(m.deps)).toMatchObject({ filed: [], waiting: 1 });
    expect(m.deps.categorizeItems).not.toHaveBeenCalled();
    const r = make({
      readConfig: vi.fn(async () => ({ itemCategoriesFromModel: false })),
      amazonFilings: vi.fn(async () => [{ text: BOOTS.title, categoryId: 'cat-clo' }]),
    });
    expect((await fileAmazonItemCharges(r.deps)).filed).toHaveLength(1);
  });

  it('counts an unusable answer, stops asking after 3, and prunes attempts to the charges this sweep saw', async () => {
    const m = make({ categorizeItems: vi.fn(async () => ({ state: 'ok' as const, ids: [''] })) });
    m.setAttempts({ [KEY]: 1, [accountTxKey('sfin-1', 'TRN-gone')]: 2 });
    await fileAmazonItemCharges(m.deps);
    expect(m.attempts()).toEqual({ [KEY]: 2 });
    await fileAmazonItemCharges(m.deps);
    expect(m.attempts()).toEqual({ [KEY]: 3 });
    const res = await fileAmazonItemCharges(m.deps);
    expect(res).toEqual({ filed: [], waiting: 0, gaveUp: 1 });
    expect(m.deps.categorizeItems).toHaveBeenCalledTimes(2);
    expect(m.writes).toEqual([]);
  });

  it('forgets the attempts once the charge is filed', async () => {
    const m = make();
    m.setAttempts({ [KEY]: 2 });
    await fileAmazonItemCharges(m.deps);
    expect(m.attempts()).toEqual({});
  });

  it('logs a refusal and carries on with the batch', async () => {
    const key2 = accountTxKey('sfin-1', 'TRN-2');
    const m = make({
      uncategorized: vi.fn(async () => [row(), row({ activityId: 'act-2', notes: 'AMAZON MKTPL*CC2 · Amazon: items — Fish Oil · TRN-2', amountCents: 2914 })]),
      ledger: vi.fn(async () => ({ ...ledgerWith([BOOTS]), ...ledgerWith([FISH], 2914, key2, '111-0000002-0000002') })),
    });
    (m.deps.wf.assign as any).mockImplementationOnce(async () => { throw new Error('account is not in Spending'); });
    const res = await fileAmazonItemCharges(m.deps);
    expect(res.filed.map((c) => c.activityId)).toEqual(['act-2']);
    expect(m.recorded).toHaveLength(1);
    expect(m.deps.log).toHaveBeenCalledWith(expect.stringContaining('account is not in Spending'));
  });

  it('reads only notes carrying "· Amazon: items —", and nothing else when there are none', async () => {
    const m = make({ uncategorized: vi.fn(async () => [row({ notes: 'AMAZON MKTPL*BB1 · Amazon: Skincare · TRN-1' })]) });
    expect(await fileAmazonItemCharges(m.deps)).toEqual({ filed: [], waiting: 0, gaveUp: 0 });
    expect(m.deps.ledger).not.toHaveBeenCalled();
  });

  it("uses one record's items per charge, not every record the charge consumed (ordered + shipped)", async () => {
    const base = { orderId: '111-0000001-0000001', totalCents: 8741, itemCount: 2, labels: [], items: [BOOTS, FISH], emailDate: '2026-11-27', consumedBy: KEY };
    const m = make({
      uncategorized: vi.fn(async () => [row({ amountCents: 8741 })]),
      ledger: vi.fn(async () => ({
        '111-0000001-0000001|ordered|8741': { ...base, kind: 'ordered' as const },
        '111-0000001-0000001|shipped|8741': { ...base, kind: 'shipped' as const },
      })),
      categorizeItems: vi.fn(async (_s: string, titles: string[]) => ({ state: 'ok' as const, ids: titles.map((t) => (t === BOOTS.title ? 'cat-clo' : 'cat-hea')) })),
    });
    const res = await fileAmazonItemCharges(m.deps);
    expect(m.deps.categorizeItems).toHaveBeenCalledWith('Amazon', [BOOTS.title, FISH.title], []);
    expect(m.writes).toEqual(['split act-1 cat-clo=55.62,cat-hea=31.79']);
    expect(res.filed[0].items).toHaveLength(2);
  });

  it('treats a rejecting model like one that is down: files what is remembered, keeps attempts', async () => {
    const k2 = accountTxKey('sfin-1', 'TRN-2');
    const k3 = accountTxKey('sfin-1', 'TRN-3');
    const m = make({
      uncategorized: vi.fn(async () => [
        row(),
        row({ activityId: 'act-2', notes: 'AMAZON MKTPL*CC2 · Amazon: items — Fish Oil · TRN-2', amountCents: 2914 }),
        row({ activityId: 'act-3', notes: 'AMAZON MKTPL*DD3 · Amazon: items — Boots · TRN-3', amountCents: 5098 }),
      ]),
      ledger: vi.fn(async () => ({
        ...ledgerWith([BOOTS]), ...ledgerWith([FISH], 2914, k2, '111-0000002-0000002'),
        ...ledgerWith([{ ...BOOTS, title: 'Other Thing' }], 5098, k3, '111-0000003-0000003'),
      })),
      amazonFilings: vi.fn(async () => [{ text: FISH.title, categoryId: 'cat-hea' }]),
      categorizeItems: vi.fn(async () => { throw new Error('host unreachable'); }),
    });
    m.setAttempts({ [k3]: 1 });
    const res = await fileAmazonItemCharges(m.deps);
    expect(m.deps.categorizeItems).toHaveBeenCalledTimes(1);
    expect(res.filed.map((c) => c.activityId)).toEqual(['act-2']);
    expect(res.waiting).toBe(2);
    expect(m.attempts()).toEqual({ [k3]: 1 });
    expect(m.deps.log).toHaveBeenCalledWith(expect.stringContaining('host unreachable'));
  });

  it('leaves a charge whose filing changed while the model was asked: nothing written, recorded or counted', async () => {
    const byHand = { categoryId: 'cat-hea', categoryName: 'Health' };
    const ruleRow = row({ categoryId: 'cat-sho', categoryName: 'Shopping' });
    const cases: Array<{ name: string; rows: Partial<AmazonItemsFilingDeps>; live: () => Promise<ItemFilingSide | undefined> }> = [
      { name: 'set by hand', rows: {}, live: async () => byHand },
      { name: 'unreadable', rows: {}, live: async () => undefined },
      { name: 'read failed', rows: {}, live: async () => { throw new Error('db locked'); } },
      { name: 'rule category replaced by hand', rows: { uncategorized: vi.fn(async () => []), ruleCategorized: vi.fn(async () => [ruleRow]) }, live: async () => byHand },
      { name: 'rule category cleared', rows: { uncategorized: vi.fn(async () => []), ruleCategorized: vi.fn(async () => [ruleRow]) }, live: async () => null },
      { name: 'split by a receipt', rows: {}, live: async () => ({ lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }] }) },
    ];
    for (const c of cases) {
      let changed = false;
      const m = make({
        ...c.rows,
        // The person files the charge while the model is thinking: the sweep's rows are already read.
        categorizeItems: vi.fn(async (_s: string, titles: string[]) => { changed = true; return { state: 'ok' as const, ids: titles.map(() => 'cat-clo') }; }),
        currentFiling: vi.fn(async () => (changed ? c.live() : null)),
      });
      m.setAttempts({ [KEY]: 1 });
      expect(await fileAmazonItemCharges(m.deps), c.name).toEqual({ filed: [], waiting: 0, gaveUp: 0 });
      expect(m.deps.currentFiling, c.name).toHaveBeenCalledWith('act-1');
      expect(m.writes, c.name).toEqual([]);
      expect(m.recorded, c.name).toEqual([]);
      expect(m.attempts(), c.name).toEqual({ [KEY]: 1 });
      expect(m.deps.log, c.name).toHaveBeenCalledWith(expect.stringContaining('act-1'));
    }
  });

  it("files a rule's charge whose live filing reads back the same as the swept one, whatever the category is called now", async () => {
    const m = make({
      uncategorized: vi.fn(async () => []),
      ruleCategorized: vi.fn(async () => [row({ categoryId: 'cat-sho', categoryName: 'Shopping' })]),
      // A rename since the sweep read the row is not a change of filing.
      currentFiling: vi.fn(async () => ({ categoryId: 'cat-sho', categoryName: 'Online Shopping' })),
    });
    await fileAmazonItemCharges(m.deps);
    expect(m.writes).toEqual(['assign act-1 cat-clo']);
  });

  it(`asks the model about at most ${AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP} charges a sweep; the rest wait, uncounted, and remembered ones still file`, async () => {
    const n = AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP + 2;
    const thing = (i: number): AmazonItem => ({ title: `Thing ${i}`, quantity: 1, unitCents: 1000 });
    const rows = Array.from({ length: n + 1 }, (_, i) => row({ activityId: `act-${i}`, notes: `AMAZON MKTPL*${i} · Amazon: items — Thing ${i} · TRN-${i}`, amountCents: 1070 }));
    const ledger = Object.assign({}, ...rows.map((_, i) => ledgerWith([thing(i)], 1070, accountTxKey('sfin-1', `TRN-${i}`), `111-0000000-${String(i).padStart(7, '0')}`)));
    const m = make({
      uncategorized: vi.fn(async () => rows),
      ledger: vi.fn(async () => ledger),
      // The last charge's item is remembered: no model needed, so the cap does not hold it back.
      amazonFilings: vi.fn(async () => [{ text: `Thing ${n}`, categoryId: 'cat-sho' }]),
    });
    m.setAttempts({ [accountTxKey('sfin-1', `TRN-${n - 1}`)]: 1 });
    const res = await fileAmazonItemCharges(m.deps);
    expect(m.deps.categorizeItems).toHaveBeenCalledTimes(AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP);
    expect(res.filed.map((c) => c.activityId)).toEqual([
      ...Array.from({ length: AMAZON_ITEM_MODEL_CHARGES_PER_SWEEP }, (_, i) => `act-${i}`), `act-${n}`,
    ]);
    expect(res.waiting).toBe(2);
    expect(m.attempts()).toEqual({ [accountTxKey('sfin-1', `TRN-${n - 1}`)]: 1 });
  });

  it('files per-item Subscribe & Save charges independently from consumedItems with distinct change drafts (#101)', async () => {
    const k1 = accountTxKey('sfin-1', 'TRN-1');
    const k2 = accountTxKey('sfin-1', 'TRN-2');
    const m = make({
      uncategorized: vi.fn(async () => [
        row({ activityId: 'act-1', notes: 'AMAZON MKTPL*AA1 · Amazon: items — Waterproof Snow Boots · TRN-1', amountCents: 5562 }),
        row({ activityId: 'act-2', notes: 'AMAZON MKTPL*BB2 · Amazon: items — Fish Oil · TRN-2', amountCents: 3179 }),
      ]),
      ledger: vi.fn(async () => ({
        '111-0000001-0000001|shipped|8741': {
          orderId: '111-0000001-0000001',
          kind: 'shipped' as const,
          totalCents: 8741,
          itemCount: 2,
          labels: [],
          items: [BOOTS, FISH],
          emailDate: '2026-11-27',
          consumedItems: { '0': k1, '1': k2 },
        },
      })),
      categorizeItems: vi.fn(async (_s: string, titles: string[]) => ({
        state: 'ok' as const,
        ids: titles.map((t) => (t === BOOTS.title ? 'cat-clo' : 'cat-hea')),
      })),
    });

    const res = await fileAmazonItemCharges(m.deps);
    expect(m.writes).toEqual(['assign act-1 cat-clo', 'assign act-2 cat-hea']);
    expect(res.filed.map((c) => ({ id: c.activityId, items: c.items }))).toEqual([
      { id: 'act-1', items: [BOOTS] },
      { id: 'act-2', items: [FISH] },
    ]);
    expect(m.recorded).toHaveLength(2);
    expect(m.recorded[0]).toMatchObject({
      kind: 'amazon-items-filed',
      subject: expect.objectContaining({ txKeys: [k1], activityIds: ['act-1'], amountCents: -5562 }),
      before: null,
      after: { categoryId: 'cat-clo', categoryName: 'Clothing' },
    });
    expect(m.recorded[1]).toMatchObject({
      kind: 'amazon-items-filed',
      subject: expect.objectContaining({ txKeys: [k2], activityIds: ['act-2'], amountCents: -3179 }),
      before: null,
      after: { categoryId: 'cat-hea', categoryName: 'Health' },
    });
  });

  it('skips filing when two ledger records claim the same txKey with conflicting items', async () => {
    const k1 = accountTxKey('sfin-1', 'TRN-1');
    const m = make({
      uncategorized: vi.fn(async () => [
        row({ activityId: 'act-1', notes: 'AMAZON MKTPL*AA1 · Amazon: items — Waterproof Snow Boots · TRN-1', amountCents: 5562 }),
      ]),
      ledger: vi.fn(async () => ({
        '111-0000001-0000001|shipped|8741': {
          orderId: '111-0000001-0000001',
          kind: 'shipped' as const,
          totalCents: 8741,
          itemCount: 2,
          labels: [],
          items: [BOOTS, FISH],
          emailDate: '2026-11-27',
          consumedItems: { '0': k1 },
        },
        '111-0000002-0000002|shipped|5562': {
          orderId: '111-0000002-0000002',
          kind: 'shipped' as const,
          totalCents: 5562,
          itemCount: 1,
          labels: [],
          items: [FISH],
          emailDate: '2026-11-27',
          consumedBy: k1,
        },
      })),
    });

    const res = await fileAmazonItemCharges(m.deps);
    expect(res.filed).toEqual([]);
    expect(m.writes).toEqual([]);
    expect(m.recorded).toEqual([]);
  });
});
