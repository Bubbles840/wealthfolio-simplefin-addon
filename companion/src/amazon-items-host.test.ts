import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AmazonItem } from '../../shared/amazon.js';
import { accountTxKey } from '../../shared/transfers.js';
import type { ItemFilingWriter, AmazonItemsCharge } from './amazon-items-filing.js';
import { createAmazonItemsMenu } from './amazon-items-menu.js';
import { amazonItemsWriter, readCurrentItemFiling, type CurrentFilingIo } from './amazon-items-host.js';
import { getNativeActivitySplits } from './sqlite-native.js';

const CATS = [
  { id: 'cat-clo', name: 'Clothing' }, { id: 'cat-hea', name: 'Health' }, { id: 'cat-sho', name: 'Shopping' },
];

/** A database holding what Wealthfolio would: assignments and split lines per activity. */
function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'sfin-items-host-'));
  const path = join(dir, 'wealthfolio.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE activity_taxonomy_assignments (activity_id TEXT, category_id TEXT, taxonomy_id TEXT);
    CREATE TABLE spending_activity_splits (id TEXT, activity_id TEXT, taxonomy_id TEXT, category_id TEXT, amount TEXT, sort_order INTEGER);
  `);
  const io: CurrentFilingIo = {
    splits: (id) => getNativeActivitySplits(path, id),
    assignments: async (id) => db.prepare('SELECT taxonomy_id AS taxonomyId, category_id AS categoryId FROM activity_taxonomy_assignments WHERE activity_id = ?').all(id) as any,
    categoryNames: () => CATS,
  };
  return { db, path, io, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('readCurrentItemFiling (#96)', () => {
  it('reads a split row as positive whole-cent lines, a one-category row as its category, an empty row as null', async () => {
    const { db, io, cleanup } = makeDb();
    try {
      db.exec(`
        INSERT INTO activity_taxonomy_assignments VALUES ('one', 'cat-hea', 'spending_categories');
        INSERT INTO activity_taxonomy_assignments VALUES ('two', 'cat-sho', 'income_categories');
        INSERT INTO spending_activity_splits VALUES ('s1', 'split', 'spending_categories', 'cat-clo', '-55.62', 0);
        INSERT INTO spending_activity_splits VALUES ('s2', 'split', 'spending_categories', 'cat-hea', '31.79', 1);
        INSERT INTO spending_activity_splits VALUES ('s3', 'split', 'income_categories', 'cat-sho', '9.00', 2);
        INSERT INTO activity_taxonomy_assignments VALUES ('split', 'cat-sho', 'spending_categories');
      `);
      expect(await readCurrentItemFiling(io, 'split')).toEqual({ lines: [
        { categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 },
      ] });
      expect(await readCurrentItemFiling(io, 'one')).toEqual({ categoryId: 'cat-hea', categoryName: 'Health' });
      // Another taxonomy's assignment is not a spending filing.
      expect(await readCurrentItemFiling(io, 'two')).toBeNull();
      expect(await readCurrentItemFiling(io, 'none')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('is undefined when the database cannot be read', async () => {
    const { io, cleanup } = makeDb();
    try {
      expect(await readCurrentItemFiling({ ...io, splits: () => null }, 'x')).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe('the Change menu wired to the same database as its writer (#96)', () => {
  const BOOTS: AmazonItem = { title: 'Snow Boots', quantity: 1, unitCents: 5562 };
  const FISH: AmazonItem = { title: 'Fish Oil', quantity: 1, unitCents: 3179 };

  it('lets a second Change on the same charge through, after a split and after a single category', async () => {
    const { db, io, cleanup } = makeDb();
    try {
      // The Wealthfolio client's behaviour on the database: a split replaces the category, a category needs no split.
      const client = {
        assignActivityCategory: vi.fn(async (id: string, taxonomy: string, categoryId: string) => {
          db.prepare('DELETE FROM activity_taxonomy_assignments WHERE activity_id = ?').run(id);
          db.prepare('INSERT INTO activity_taxonomy_assignments VALUES (?, ?, ?)').run(id, categoryId, taxonomy);
        }),
        replaceActivitySplits: vi.fn(async (id: string, lines: Array<{ taxonomyId: string; categoryId: string; amount: string; sortOrder: number }>) => {
          db.prepare('DELETE FROM activity_taxonomy_assignments WHERE activity_id = ?').run(id);
          db.prepare('DELETE FROM spending_activity_splits WHERE activity_id = ?').run(id);
          for (const l of lines) db.prepare('INSERT INTO spending_activity_splits VALUES (?, ?, ?, ?, ?, ?)').run(`${id}-${l.sortOrder}`, id, l.taxonomyId, l.categoryId, l.amount, l.sortOrder);
        }),
        clearActivitySplits: vi.fn(async (id: string) => { db.prepare('DELETE FROM spending_activity_splits WHERE activity_id = ?').run(id); }),
      };
      const wf: ItemFilingWriter = amazonItemsWriter(client as any);
      const filing = { lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 }] };
      const charge: AmazonItemsCharge = {
        txKey: accountTxKey('sfin-1', 'TRN-1'), activityId: 'act-1', description: 'AMAZON MKTPL*CC2', amountCents: 8741, signedCents: -8741,
        items: [BOOTS, FISH], categoryOf: ['cat-clo', 'cat-hea'], filing, fromModel: true,
      };
      // As the filer left it.
      await wf.replaceSplits('act-1', [
        { taxonomyId: 'spending_categories', categoryId: 'cat-clo', amount: '55.62', note: null, sortOrder: 0 },
        { taxonomyId: 'spending_categories', categoryId: 'cat-hea', amount: '31.79', note: null, sortOrder: 1 },
      ]);
      const recorded: unknown[] = [];
      const menu = createAmazonItemsMenu({
        categories: async () => CATS.map((c) => ({ ...c, parentId: null })),
        wf, currentFiling: (id) => readCurrentItemFiling(io, id), remember: async () => {}, record: (d) => { recorded.push(d); }, log: () => {},
      });
      const toasts: Array<string | undefined> = [];
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async (t?: string) => { toasts.push(t); }) };
      const token = (menu.notice([charge])!.keyboard!.inline_keyboard[0][0].callback_data).split(':')[3];
      const tap = (data: string) => menu.onCallback({ data }, ui);
      const pick = async (item: number, category: string) => {
        await tap(`cz:ai:i:${token}:${item}`);
        await tap(`cz:ai:s:${token}:${item}:${CATS.findIndex((c) => c.id === category)}`);
      };

      await tap(`cz:ai:o:${token}`);
      // Boots -> Health: both items are Health, so the charge becomes one category (clears the split).
      await pick(0, 'cat-hea');
      expect(toasts.at(-1)).toBe('Set to Health');
      expect(await readCurrentItemFiling(io, 'act-1')).toEqual({ categoryId: 'cat-hea', categoryName: 'Health' });
      // A SECOND Change on the same charge: must not be refused as "changed since".
      await pick(1, 'cat-sho');
      expect(toasts.at(-1)).toBe('Set to Shopping');
      expect(await readCurrentItemFiling(io, 'act-1')).toEqual({ lines: [
        { categoryId: 'cat-hea', categoryName: 'Health', cents: 5562 }, { categoryId: 'cat-sho', categoryName: 'Shopping', cents: 3179 },
      ] });
      // And a third, back from the split.
      await pick(0, 'cat-sho');
      expect(toasts.at(-1)).toBe('Set to Shopping');
      expect(recorded).toHaveLength(3);
    } finally {
      cleanup();
    }
  });
});
