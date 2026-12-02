import { describe, it, expect, vi } from 'vitest';
import { fileAmazonCharges, amazonLabelFromNote } from './amazon-filing.js';

const CATEGORIES = [
  { id: 'cat-health', name: 'Health & Wellness' },
  { id: 'cat-personal', name: 'Personal Care' },
  { id: 'cat-housing', name: 'Housing' },
  { id: 'cat-shopping', name: 'Shopping' },
];

function make(over: Partial<Parameters<typeof fileAmazonCharges>[0]> = {}) {
  const assigned: Array<[string, string]> = [];
  const deps = {
    uncategorized: vi.fn(async () => [] as Array<{ activityId: string; notes: string }>),
    categories: vi.fn(async () => CATEGORIES),
    readConfig: vi.fn(async () => ({} as any)),
    assign: vi.fn(async (a: string, c: string) => { assigned.push([a, c]); }),
    log: vi.fn(),
    ...over,
  };
  return { deps, assigned };
}

describe('amazonLabelFromNote', () => {
  it('reads the label out of an enriched note', () => {
    expect(amazonLabelFromNote('Amazon · Amazon: Skincare · TRN-abc')).toBe('Skincare');
  });

  it('returns null for a note with no Amazon label', () => {
    expect(amazonLabelFromNote('TRADER JOE S #628 · TRN-abc')).toBeNull();
  });

  it('hands a MIXED order back verbatim for the filer to route', () => {
    // The label is no longer swallowed here: fileAmazonCharges routes mixed
    // orders to the DEFAULT category (the user's choice), so the extractor's
    // job is only to say what the note carries.
    expect(amazonLabelFromNote('Amazon · Amazon: mixed — Tools + Groceries · TRN-x')).toBe('mixed — Tools + Groceries');
  });
});

describe('fileAmazonCharges', () => {
  it('files a labelled charge under the category its label maps to', async () => {
    // The live case: three Amazon charges sat uncategorized while the addon
    // reported the category it "would" have used, because nothing ever
    // assigned it.
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [
        { activityId: 'a1', notes: 'Amazon · Amazon: Skincare · TRN-1' },
        { activityId: 'a2', notes: 'Amazon · Amazon: Tools · TRN-2' },
      ]),
    });
    const res = await fileAmazonCharges(deps as any);
    expect(res.filed).toBe(2);
    expect(assigned).toEqual([['a1', 'cat-personal'], ['a2', 'cat-housing']]);
  });

  it('honours a user override ahead of the built-in rules', async () => {
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'Amazon · Amazon: Tools · TRN-1' }]),
      readConfig: vi.fn(async () => ({ labelOverrides: { Tools: 'Shopping' } } as any)),
    });
    await fileAmazonCharges(deps as any);
    expect(assigned).toEqual([['a1', 'cat-shopping']]);
  });

  it('files a mixed order under the default Amazon category', async () => {
    // The user's decision (2026-09-02): a charge covering several categories
    // has no single honest label, but leaving it stranded meant hand-filing
    // every mixed order forever — so it goes to the configured default, the
    // same knob every unmatched label's rule advice points at.
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [
        { activityId: 'a1', notes: 'Amazon · Amazon: mixed — Tools + Groceries · TRN-1' },
      ]),
    });
    const res = await fileAmazonCharges(deps as any);
    expect(res.filed).toBe(1);
    expect(assigned).toEqual([['a1', 'cat-shopping']]);
    expect(res.needRule).toEqual([]); // mixed can never have a rule — no nagging
  });

  it('honours a configured default category for mixed orders', async () => {
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [
        { activityId: 'a1', notes: 'Amazon · Amazon: mixed — Tools + Groceries · TRN-1' },
      ]),
      readConfig: vi.fn(async () => ({ defaultCategory: 'Housing' } as any)),
    });
    await fileAmazonCharges(deps as any);
    expect(assigned).toEqual([['a1', 'cat-housing']]);
  });

  it('ignores rows that are not Amazon at all', async () => {
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'CHILI\'S HURSTBOURNE · TRN-1' }]),
    });
    await fileAmazonCharges(deps as any);
    expect(assigned).toEqual([]);
  });

  it('leaves a label NO rule matched unfiled, and reports it', async () => {
    // The default is a guess. Filing on a guess buries it where nothing shows
    // it, destroying the "needs a rule" signal the Amazon card counts on — and
    // an uncategorised charge is at least visible.
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [
        { activityId: 'a1', notes: 'Amazon · Amazon: Something Unusual · TRN-1' },
      ]),
    });
    const res = await fileAmazonCharges(deps as any);
    expect(assigned).toEqual([]);
    expect(res.filed).toBe(0);
    expect(res.needRule).toEqual(['Something Unusual']);
  });

  it('files an unmatched label once the user overrides it', async () => {
    // The override IS the rule — `resolveAmazonCategory` reports `matched` for
    // it — so the "Change: <label>" button in Telegram makes it file.
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [
        { activityId: 'a1', notes: 'Amazon · Amazon: Something Unusual · TRN-1' },
      ]),
      readConfig: vi.fn(async () => ({ labelOverrides: { 'Something Unusual': 'Housing' } } as any)),
    });
    await fileAmazonCharges(deps as any);
    expect(assigned).toEqual([['a1', 'cat-housing']]);
  });

  it('reports a category this Wealthfolio does not have, instead of retrying it silently', async () => {
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'Amazon · Amazon: Pet Supplies · TRN-1' }]),
      categories: vi.fn(async () => [{ id: 'cat-shopping', name: 'Shopping' }]),
      readConfig: vi.fn(async () => ({ labelOverrides: { 'Pet Supplies': 'Pet Care' } } as any)),
    });
    const res = await fileAmazonCharges(deps as any);
    expect(assigned).toEqual([]);
    expect(res.unknownCategories).toEqual(['Pet Care']);
  });

  it('matches a category name case-insensitively', async () => {
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'Amazon · Amazon: Tools · TRN-1' }]),
      readConfig: vi.fn(async () => ({ labelOverrides: { Tools: 'housing' } } as any)),
    });
    await fileAmazonCharges(deps as any);
    expect(assigned).toEqual([['a1', 'cat-housing']]);
  });

  describe('subcategories', () => {
    // Order as `getNativeSpendingCategories` returns it: grouped by parent name.
    const TREE = [
      { id: 'cat-hobbies', name: 'Hobbies', parentName: null },
      { id: 'cat-hobbies-clothing', name: 'Clothing', parentName: 'Hobbies' },
      { id: 'cat-shopping', name: 'Shopping', parentName: null },
      { id: 'cat-shopping-clothing', name: 'Clothing', parentName: 'Shopping' },
      { id: 'cat-shopping-home', name: 'Home Goods', parentName: 'Shopping' },
    ];
    const run = async (value: string, categories: typeof TREE = TREE) => {
      const { deps, assigned } = make({
        uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'Amazon · Amazon: Tools · TRN-1' }]),
        readConfig: vi.fn(async () => ({ labelOverrides: { Tools: value } } as any)),
        categories: vi.fn(async () => categories),
      });
      const res = await fileAmazonCharges(deps as any);
      return { res, assigned };
    };

    it('files a Parent / Child value under exactly that subcategory', async () => {
      expect((await run('Hobbies / Clothing')).assigned).toEqual([['a1', 'cat-hobbies-clothing']]);
      expect((await run('shopping / clothing')).assigned).toEqual([['a1', 'cat-shopping-clothing']]);
    });

    it('still files an old bare name that one subcategory has', async () => {
      const { res, assigned } = await run('Home Goods');
      expect(assigned).toEqual([['a1', 'cat-shopping-home']]);
      expect(res.ambiguousCategories).toEqual([]);
    });

    it('keeps filing an old bare name two subcategories share where it always did, and reports it', async () => {
      const { res, assigned } = await run('Clothing');
      // Builds before this one let the last same-named category win.
      expect(assigned).toEqual([['a1', 'cat-shopping-clothing']]);
      expect(res.ambiguousCategories).toEqual([{ value: 'Clothing', filedUnder: 'Shopping / Clothing' }]);
      expect(res.unknownCategories).toEqual([]);
    });

    it('takes a bare name to the top-level category over a same-named subcategory', async () => {
      const tree = [...TREE, { id: 'cat-zz-shopping', name: 'Shopping', parentName: 'Zz Misc' }];
      const { res, assigned } = await run('Shopping', tree);
      expect(assigned).toEqual([['a1', 'cat-shopping']]);
      expect(res.ambiguousCategories).toEqual([]);
    });

    it('reports a path this Wealthfolio does not have', async () => {
      const { res, assigned } = await run('Hobbies / Home Goods');
      expect(assigned).toEqual([]);
      expect(res.unknownCategories).toEqual(['Hobbies / Home Goods']);
    });

    it('resolves the default category for a mixed order the same way', async () => {
      const { deps, assigned } = make({
        uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'Amazon · Amazon: mixed — a + b · TRN-1' }]),
        readConfig: vi.fn(async () => ({ defaultCategory: 'Shopping / Home Goods' } as any)),
        categories: vi.fn(async () => TREE),
      });
      await fileAmazonCharges(deps as any);
      expect(assigned).toEqual([['a1', 'cat-shopping-home']]);
    });
  });

  it('keeps filing the rest when one row is refused', async () => {
    const { deps } = make({
      uncategorized: vi.fn(async () => [
        { activityId: 'bad', notes: 'Amazon · Amazon: Tools · TRN-1' },
        { activityId: 'good', notes: 'Amazon · Amazon: Skincare · TRN-2' },
      ]),
      assign: vi.fn(async (id: string) => { if (id === 'bad') throw new Error('refused'); }),
    });
    const res = await fileAmazonCharges(deps as any);
    expect(res.filed).toBe(1);
  });

  it('never throws when the sweep itself fails', async () => {
    // It runs after a sync that already succeeded; a filing problem is not a
    // sync failure.
    const { deps } = make({ uncategorized: vi.fn(async () => { throw new Error('no database'); }) });
    await expect(fileAmazonCharges(deps as any)).resolves.toEqual({ filed: 0, unknownCategories: [], needRule: [], ambiguousCategories: [] });
  });

  it('does nothing, and reads nothing, when no row carries a label', async () => {
    const { deps } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'PANERA BREAD · TRN-1' }]),
    });
    await fileAmazonCharges(deps as any);
    expect(deps.categories).not.toHaveBeenCalled();
    expect(deps.readConfig).not.toHaveBeenCalled();
  });

  it('leaves an items note to the item filer, even one whose title a label rule would match (#96)', async () => {
    // Read as a label, "Cat Food" fires the Pet Care rule's `\bcat\b` and the charge is filed unasked.
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'AMAZON MKTPL*BB1 · Amazon: items — Purina Cat Food, 16 lb Bag · TRN-1' }]),
      categories: vi.fn(async () => [...CATEGORIES, { id: 'cat-pet', name: 'Pet Care' }]),
    });
    const res = await fileAmazonCharges(deps as any);
    expect(res).toMatchObject({ filed: 0, needRule: [], unknownCategories: [] });
    expect(assigned).toEqual([]);
  });
});

describe('a rule category is a fallback the order email replaces (v1.56.1)', () => {
  // A broad rule ("Amazon → Online Shopping") files each charge on import,
  // before its order email arrives. Wealthfolio records that assignment as
  // source "rule"; the filer's own assignment is "manual" and rule re-runs
  // never overwrite manual ones. So the email's label now wins over a rule
  // (live, 2026-09-24: every Amazon charge stuck in Online Shopping).
  it('re-files a rule-categorized charge by its label', async () => {
    const { deps, assigned } = make({
      ruleCategorized: vi.fn(async () => [{ activityId: 'r1', notes: 'AMAZON MKTPL · Amazon: Hair Care · TRN-1' }]),
    } as any);
    const res = await fileAmazonCharges(deps as any);
    expect(res.filed).toBe(1);
    expect(assigned).toHaveLength(1);
    expect(assigned[0][0]).toBe('r1');
  });

  it('files a charge once even when it shows up in both lists', async () => {
    const row = { activityId: 'x', notes: 'AMAZON · Amazon: Hair Care · TRN-2' };
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [row]),
      ruleCategorized: vi.fn(async () => [row]),
    } as any);
    await fileAmazonCharges(deps as any);
    expect(assigned).toHaveLength(1);
  });
});

describe('fileAmazonCharges — change log', () => {
  it('records each filing that landed, with the category it had before', async () => {
    const drafts: unknown[] = [];
    const { deps } = make({
      uncategorized: vi.fn(async () => [{
        activityId: 'a1', notes: 'AMAZON MKTPL*2K4 · Amazon: Skincare · TRN-1', wfAccountId: 'wf-citi', accountName: 'Citi',
        amountCents: 1080, date: '2026-09-15', direction: 'out' as const,
      }]),
      ruleCategorized: vi.fn(async () => [{
        activityId: 'r1', notes: 'AMAZON MKTPL · Amazon: Tools · TRN-2', wfAccountId: 'wf-citi', accountName: 'Citi',
        amountCents: 2500, date: '2026-09-16', direction: 'out' as const, categoryId: 'cat-online', categoryName: 'Online Shopping',
      }]),
      record: (d: unknown) => drafts.push(d),
      sfinAccountOf: (wf: string) => (wf === 'wf-citi' ? 'ACT-9c8d' : undefined),
    } as any);
    await fileAmazonCharges(deps as any);
    expect(drafts).toEqual([
      expect.objectContaining({
        kind: 'category-filed', actor: 'auto', summary: 'Filed AMAZON MKTPL*2K4 under Personal Care',
        why: 'Amazon: Skincare',
        account: { sfinId: 'ACT-9c8d', wfId: 'wf-citi', name: 'Citi' },
        subject: expect.objectContaining({ txKeys: ['ACT-9c8d\u0000TRN-1'], activityIds: ['a1'], amountCents: -1080 }),
        before: { categoryId: null, categoryName: null },
        after: { categoryId: 'cat-personal', categoryName: 'Personal Care', taxonomyId: 'spending_categories' },
      }),
      expect.objectContaining({
        summary: 'Moved AMAZON MKTPL from Online Shopping to Housing',
        subject: expect.objectContaining({ txKeys: ['ACT-9c8d\u0000TRN-2'] }),
        before: { categoryId: 'cat-online', categoryName: 'Online Shopping', taxonomyId: 'spending_categories' },
        after: { categoryId: 'cat-housing', categoryName: 'Housing', taxonomyId: 'spending_categories' },
      }),
    ]);
  });

  it('records nothing for a filing Wealthfolio refused', async () => {
    const drafts: unknown[] = [];
    const { deps } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'Amazon · Amazon: Skincare · TRN-1' }]),
      assign: vi.fn(async () => { throw new Error('400'); }),
      record: (d: unknown) => drafts.push(d),
    } as any);
    await fileAmazonCharges(deps as any);
    expect(drafts).toEqual([]);
  });

  it('a recorder that throws never costs the filing', async () => {
    const { deps, assigned } = make({
      uncategorized: vi.fn(async () => [{ activityId: 'a1', notes: 'Amazon · Amazon: Skincare · TRN-1' }, { activityId: 'a2', notes: 'Amazon · Amazon: Skincare · TRN-2' }]),
      record: () => { throw new Error('boom'); },
    } as any);
    const res = await fileAmazonCharges(deps as any);
    expect(res.filed).toBe(2);
    expect(assigned).toHaveLength(2);
  });
});
