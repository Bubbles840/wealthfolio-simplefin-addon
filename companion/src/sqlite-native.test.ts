import { describe, it, expect, vi } from 'vitest';
import { neutralAdjustmentFields } from '../../shared/sync-core.js';
import { getNativeRuleCategorizedAmazonRows, getNativeWealthfolioSpending, getNativeWealthfolioSpendingBetween, getNativeWealthfolioBudgets, getNativeWealthfolioTopSpending,
  getNativeAccountBalances, nativeDbUris, getNativeUncategorizedSpendingTotal, getNativeUncategorizedSpending, getNativeCategoryCatalog, getNativeSubcategorySpending, getNativeSpendingCategories, getNativeCategorizedSpending, getNativeAccountIds, getNativeActivitySplits } from './sqlite-native.js';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function makeTestDb(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'sfin-sqlite-test-'));
  const path = join(dir, 'wealthfolio.db');
  const db = new DatabaseSync(path);
  db.exec(`
    -- taxonomy_id DEFAULTS to the spending taxonomy, and activities default to a
    -- cash account below, so the many existing fixtures that predate those two
    -- columns still describe a realistic row: in the real database every
    -- category belongs to a taxonomy and every activity to an account, and the
    -- spending reader now depends on both (see SPENDING_SIGN).
    CREATE TABLE taxonomy_categories (id TEXT PRIMARY KEY, name TEXT, parent_id TEXT, taxonomy_id TEXT DEFAULT 'spending_categories', icon TEXT, color TEXT, sort_order INTEGER);
    -- "notes" is the real column name for what the REST API calls "comment";
    -- SELECT comment FROM activities fails with "no such column: comment", so
    -- the fixture carries the SQLite name deliberately.
    CREATE TABLE activities (id TEXT PRIMARY KEY, amount TEXT, activity_date TEXT, activity_type TEXT, notes TEXT, account_id TEXT DEFAULT 'acct-cash', subtype TEXT, currency TEXT, source_group_id TEXT, activity_type_override TEXT);
    -- A filing's taxonomy defaults to spending, like the categories': the
    -- spending readers read the assignment's own taxonomy, as Wealthfolio does.
    CREATE TABLE activity_taxonomy_assignments (activity_id TEXT, category_id TEXT, taxonomy_id TEXT DEFAULT 'spending_categories', source TEXT, id TEXT, created_at TEXT);
    CREATE TABLE spending_activity_splits (id TEXT, activity_id TEXT, taxonomy_id TEXT, category_id TEXT, amount TEXT, sort_order INTEGER);
    CREATE TABLE budget_targets (category_id TEXT, amount TEXT, period_key TEXT, updated_at TEXT, target_type TEXT DEFAULT 'category', taxonomy_id TEXT DEFAULT 'spending_categories');
    CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT, account_type TEXT, is_archived INTEGER DEFAULT 0);
    CREATE TABLE budget_groups (id TEXT PRIMARY KEY, name TEXT, key TEXT, color TEXT, icon TEXT, sort_order INTEGER);
    CREATE TABLE budget_group_assignments (id TEXT PRIMARY KEY, group_id TEXT, taxonomy_id TEXT, category_id TEXT);
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT);
  `);
  // Spending tracking ON for every account the fixtures in this file use, the
  // state of a configured install: Wealthfolio only categorises (and only
  // totals) activities in these accounts, and the uncategorized readers now
  // honour the same scope. A test about an UNtracked account adds its own.
  // Wealthfolio's timezone is UTC here, so a row's stored date is the day it
  // is counted on wherever the suite runs; a test about a zone sets its own.
  db.exec(`
    INSERT INTO app_settings VALUES ('timezone', 'UTC');
    INSERT INTO app_settings VALUES ('spending.enabled', 'true');
    INSERT INTO app_settings VALUES ('spending.account_ids', '["acct-cash","acct-card","wf-a","wf-cash"]');
  `);
  // One account of each kind the classifier distinguishes. `acct-cash` is the
  // activities default, so a fixture that says nothing about accounts gets the
  // cash rules — which is what every pre-existing test here assumes.
  db.exec(`
    INSERT INTO accounts (id, name, account_type) VALUES ('acct-cash', 'Spend', 'CASH');
    INSERT INTO accounts (id, name, account_type) VALUES ('acct-card', 'Card', 'CREDIT_CARD');
  `);
  db.close();
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('sqlite-native', () => {
  it('returns empty record when db path does not exist', () => {
    const res = getNativeWealthfolioSpending('/nonexistent/wealthfolio.db', '2026-07');
    expect(res).toEqual({});
  });

  it('returns empty record for budgets when db path does not exist', () => {
    const res = getNativeWealthfolioBudgets('/nonexistent/wealthfolio.db', '2026-07');
    expect(res).toEqual({});
  });

  describe('getNativeWealthfolioBudgets month-vs-default selection', () => {
    it('prefers the month-specific budget row even when the default row was edited more recently', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-1', 'Groceries', NULL)`);
        // Month-specific row, edited FIRST (older updated_at)...
        db.exec(`INSERT INTO budget_targets (category_id, amount, period_key, updated_at)
                 VALUES ('cat-1', '400', '2026-07', '2026-06-01T00:00:00Z')`);
        // ...default row, edited LATER (newer updated_at) — must still lose.
        db.exec(`INSERT INTO budget_targets (category_id, amount, period_key, updated_at)
                 VALUES ('cat-1', '999', 'default', '2026-07-15T00:00:00Z')`);
        db.close();

        const result = getNativeWealthfolioBudgets(path, '2026-07');
        expect(result['Groceries']).toBe(400);
      } finally {
        cleanup();
      }
    });

    it('keys a budget by its top-level category in a three-level taxonomy, summing what sits below it', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('top', 'Food', NULL), ('mid', 'Restaurants', 'top'), ('low', 'Pizza', 'mid')`);
        db.exec(`INSERT INTO budget_targets (category_id, amount, period_key, updated_at) VALUES
          ('top', '300', 'default', '2026-06-01T00:00:00Z'), ('low', '40', 'default', '2026-06-01T00:00:00Z')`);
        db.close();
        // Upstream keys a budget and its actuals by `top_category_id`.
        expect(getNativeWealthfolioBudgets(path, '2026-07')).toEqual({ Food: 340 });
      } finally {
        cleanup();
      }
    });

    it('LU-E m2: counts only spending-taxonomy category targets, and drops excluded categories (upstream budget/service.rs:250-251)', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES
          ('food', 'Food', NULL, 'spending_categories'), ('edu', 'Education', NULL, 'spending_categories'),
          ('emp', 'Employment', NULL, 'income_sources')`);
        db.exec(`INSERT INTO budget_targets (category_id, amount, period_key, updated_at, target_type, taxonomy_id) VALUES
          ('food', '300', 'default', '2026-06-01T00:00:00Z', 'category', 'spending_categories'),
          ('edu', '120', 'default', '2026-06-01T00:00:00Z', 'category', 'spending_categories'),
          ('emp', '5000', 'default', '2026-06-01T00:00:00Z', 'category', 'income_sources'),
          (NULL, '777', 'default', '2026-06-01T00:00:00Z', 'group_buffer', NULL)`);
        db.exec(`INSERT INTO app_settings VALUES ('spending.excluded_category_ids', '["edu"]')`);
        db.close();
        expect(getNativeWealthfolioBudgets(path, '2026-07')).toEqual({ Food: 300 });
      } finally {
        cleanup();
      }
    });

    it('LU-E m2: an exclusion setting that is not JSON reads as no exclusions, not as no budgets', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('food', 'Food', NULL, 'spending_categories')`);
        db.exec(`INSERT INTO budget_targets (category_id, amount, period_key, updated_at, target_type, taxonomy_id) VALUES
          ('food', '300', 'default', '2026-06-01T00:00:00Z', 'category', 'spending_categories')`);
        db.exec(`INSERT INTO app_settings VALUES ('spending.excluded_category_ids', 'not json')`);
        db.close();
        expect(getNativeWealthfolioBudgets(path, '2026-07')).toEqual({ Food: 300 });
      } finally {
        cleanup();
      }
    });

    it('falls back to the default row when no month-specific row exists', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-1', 'Groceries', NULL)`);
        db.exec(`INSERT INTO budget_targets (category_id, amount, period_key, updated_at)
                 VALUES ('cat-1', '250', 'default', '2026-01-01T00:00:00Z')`);
        db.close();

        const result = getNativeWealthfolioBudgets(path, '2026-07');
        expect(result['Groceries']).toBe(250);
      } finally {
        cleanup();
      }
    });
  });

  describe('getNativeWealthfolioSpending month upper bound', () => {
    it('excludes transactions dated in a later month', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-1', 'Groceries', NULL)`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type)
                 VALUES ('a1', '-50', '2026-07-15', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a1', 'cat-1')`);
        // Next month — must NOT be counted in the July total.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type)
                 VALUES ('a2', '-999', '2026-08-01', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a2', 'cat-1')`);
        db.close();

        const result = getNativeWealthfolioSpending(path, '2026-07');
        expect(result['Groceries']).toBe(50);
      } finally {
        cleanup();
      }
    });
  });

  /**
   * Wealthfolio's classification, which this reader used to approximate as
   * `activity_type IN ('WITHDRAWAL','FEE','TAX')`. Every case below was wrong
   * under that rule, and every one of them over-reported spending — so the
   * Telegram reports told the user they had less left than the app did.
   *
   * The live instance: Food & Dining read $157.16 here against $16.35 in the
   * app, the gap being $140.81 of Venmo reimbursements.
   */
  describe('spending classification matches the app', () => {
    const seed = (db: any) => {
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-food', 'Food & Dining', NULL)`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-health', 'Health & Wellness', NULL)`);
      // The income-taxonomy twin every reimbursement also carries.
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('cat-income', 'Other Income', NULL, 'income_sources')`);
    };
    const add = (db: any, id: string, amount: string, type: string, opts: { acct?: string; subtype?: string; cat?: string } = {}) => {
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, subtype)
               VALUES ('${id}', '${amount}', '2026-08-05', '${type}', '${opts.acct ?? 'acct-cash'}', ${opts.subtype ? `'${opts.subtype}'` : 'NULL'})`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('${id}', '${opts.cat ?? 'cat-food'}')`);
    };

    it('nets a cash REIMBURSEMENT credit off the category it was filed under', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        seed(db);
        add(db, 'spend', '-157.16', 'WITHDRAWAL');
        add(db, 'back', '140.81', 'CREDIT', { subtype: 'REIMBURSEMENT' });
        db.close();
        // The exact figure the app shows for this month.
        expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')['Food & Dining'])
          .toBeCloseTo(16.35, 2);
      } finally { cleanup(); }
    });

    it('counts a reimbursement ONCE, despite its two taxonomy assignments', () => {
      // Every reimbursement is filed under both an income category and a
      // spending one. Joining all taxonomies counted the row twice, under two
      // names — and would now subtract it twice.
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        seed(db);
        add(db, 'spend', '-157.16', 'WITHDRAWAL');
        add(db, 'back', '140.81', 'CREDIT', { subtype: 'REIMBURSEMENT' });
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('back', 'cat-income')`);
        db.close();
        const res = getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01');
        expect(res['Food & Dining']).toBeCloseTo(16.35, 2);
        // The income side is not a spending category and must not appear at all.
        expect(res['Other Income']).toBeUndefined();
      } finally { cleanup(); }
    });

    it('treats ANY credit-card credit as a refund, subtype or not', () => {
      // Upstream ignores subtype entirely on a credit-card account, which is
      // how a $14.42 statement credit went uncounted.
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        seed(db);
        add(db, 'spend', '-100', 'WITHDRAWAL', { acct: 'acct-card', cat: 'cat-health' });
        add(db, 'credit', '14.42', 'CREDIT', { acct: 'acct-card', cat: 'cat-health' });
        db.close();
        expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')['Health & Wellness'])
          .toBeCloseTo(85.58, 2);
      } finally { cleanup(); }
    });

    it('ignores a bare cash credit, which is neither spend nor refund', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        seed(db);
        add(db, 'spend', '-100', 'WITHDRAWAL');
        add(db, 'credit', '25', 'CREDIT');
        db.close();
        expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')['Food & Dining'])
          .toBeCloseTo(100, 2);
      } finally { cleanup(); }
    });

    it('counts credit-card INTEREST and cash TRANSFER_OUT as spending', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        seed(db);
        add(db, 'int', '-9.99', 'INTEREST', { acct: 'acct-card', cat: 'cat-health' });
        add(db, 'out', '-20', 'TRANSFER_OUT');
        db.close();
        const res = getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01');
        expect(res['Health & Wellness']).toBeCloseTo(9.99, 2);
        expect(res['Food & Dining']).toBeCloseTo(20, 2);
      } finally { cleanup(); }
    });

    it('does not count cash INTEREST, which is income', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        seed(db);
        add(db, 'int', '4.13', 'INTEREST');
        db.close();
        expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')['Food & Dining'])
          .toBeUndefined();
      } finally { cleanup(); }
    });

    it('keeps a refund out of the biggest-spends list', () => {
      // That list answers "where did the money go"; a large refund topping it
      // would name the week's biggest INFLOW as its worst damage.
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        seed(db);
        add(db, 'spend', '-40', 'WITHDRAWAL');
        add(db, 'back', '140.81', 'CREDIT', { subtype: 'REIMBURSEMENT' });
        db.close();
        const top = getNativeWealthfolioTopSpending(path, '2026-08-01', '2026-09-01', 5);
        expect(top.map((t) => t.amount)).toEqual([40]);
      } finally { cleanup(); }
    });
  });

  describe('uncategorized spending total', () => {
    // The figure Wealthfolio shows as its "Uncategorized" bucket, and the one
    // every other reader here is blind to (they inner-join the assignments).
    it('counts unfiled charges but NOT internal transfers', () => {
      // The trap this exists for: a transfer between the user's own accounts is
      // uncategorizable in Wealthfolio, so it lands in exactly the "no
      // assignment" set. The first version of this query reported $3,210.62 for
      // a month whose real figure was $20.76 — a $3,000 savings transfer and two
      // card payments. A paired leg is the one thing with a source_group_id.
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, source_group_id)
                 VALUES ('t1', '-3000', '2026-08-10', 'TRANSFER_OUT', 'wf-transfer-abc')`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, source_group_id)
                 VALUES ('t2', '-94.93', '2026-08-05', 'TRANSFER_OUT', 'wf-transfer-def')`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type)
                 VALUES ('u1', '-10.59', '2026-08-20', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type)
                 VALUES ('u2', '-10.17', '2026-08-20', 'WITHDRAWAL')`);
        db.close();
        const res = getNativeUncategorizedSpendingTotal(path, '2026-08-01', '2026-09-01');
        // The live figure, matching the app's own Uncategorized bucket.
        expect(res.total).toBeCloseTo(20.76, 2);
        expect(res.count).toBe(2);
      } finally { cleanup(); }
    });

    it('counts a charge dismissed from the needs-a-category list, and nets a refund, as Wealthfolio does (1.62)', () => {
      // Dismissing says "I won't file this", not "this is not spending":
      // Wealthfolio's Uncategorized bucket still counts it, so the report does.
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type)
                 VALUES ('keep', '-25.00', '2026-08-20', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type)
                 VALUES ('dismissed', '-106.00', '2026-08-20', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id)
                 VALUES ('refund', '11.00', '2026-08-21', 'CREDIT', 'acct-card')`);
        db.close();
        expect(getNativeUncategorizedSpendingTotal(path, '2026-08-01', '2026-09-01')).toEqual({ count: 2, total: 120 }); // two charges; the refund nets the amount but is not a charge to file
      } finally { cleanup(); }
    });

    it('ignores a charge that HAS a category', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-1', 'Groceries', NULL)`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a1', '-50', '2026-08-02', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a1', 'cat-1')`);
        db.close();
        expect(getNativeUncategorizedSpendingTotal(path, '2026-08-01', '2026-09-01')).toEqual({ count: 0, total: 0 });
      } finally { cleanup(); }
    });

    it('ignores income, which is not spending however unfiled', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('d1', '2970', '2026-08-06', 'DEPOSIT')`);
        db.close();
        expect(getNativeUncategorizedSpendingTotal(path, '2026-08-01', '2026-09-01').total).toBe(0);
      } finally { cleanup(); }
    });
  });

  describe('getNativeWealthfolioSpendingBetween', () => {
    it('returns empty record when db path does not exist', () => {
      expect(getNativeWealthfolioSpendingBetween('/nonexistent/wealthfolio.db', '2026-07-06', '2026-08-01')).toEqual({});
    });

    it('counts only activities inside the half-open range', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-1', 'Groceries', NULL)`);
        // Before the window — earlier in the same month.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a1', '-500', '2026-07-05', 'WITHDRAWAL')`);
        // Inside the window.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a2', '-30', '2026-07-06', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a3', '-20', '2026-07-31', 'WITHDRAWAL')`);
        // At the exclusive upper bound — must not count.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a4', '-999', '2026-08-01', 'WITHDRAWAL')`);
        for (const id of ['a1', 'a2', 'a3', 'a4']) {
          db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('${id}', 'cat-1')`);
        }
        db.close();

        expect(getNativeWealthfolioSpendingBetween(path, '2026-07-06', '2026-08-01')).toEqual({ Groceries: 50 });
      } finally {
        cleanup();
      }
    });

    it('applies the same type filter, transfers exclusion and parent rollup as the month reader', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('p1', 'Food & Dining', NULL)`);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('c1', 'Restaurants', 'p1')`);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('t1', 'Transfers', NULL)`);
        // Child rolls up to the parent's name.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a1', '-12.5', '2026-07-06', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a1', 'c1')`);
        // FEE and TAX count too.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a2', '-2.25', '2026-07-07', 'FEE')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a2', 'c1')`);
        // A DEPOSIT does not.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a3', '-100', '2026-07-08', 'DEPOSIT')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a3', 'c1')`);
        // A withdrawal filed under a category NAMED like a transfer is still
        // spending to Wealthfolio — only a linked transfer is not — so since
        // 1.62 it is to the report too.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a4', '-400', '2026-07-08', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a4', 't1')`);
        // A linked transfer is not, whatever it is filed under.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, source_group_id) VALUES ('a5', '-300', '2026-07-08', 'TRANSFER_OUT', 'g-1')`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a5', 'c1')`);
        db.close();

        expect(getNativeWealthfolioSpendingBetween(path, '2026-07-06', '2026-08-01')).toEqual({ 'Food & Dining': 14.75, Transfers: 400 });
      } finally {
        cleanup();
      }
    });

    it('rejects a malformed date bound instead of interpolating it into SQL', () => {
      const { path, cleanup } = makeTestDb();
      try {
        expect(getNativeWealthfolioSpendingBetween(path, `2026-07-06' OR '1'='1`, '2026-08-01')).toEqual({});
      } finally {
        cleanup();
      }
    });

    it('is what the month reader delegates to — identical totals for the month window', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-1', 'Groceries', NULL)`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a1', '-40.10', '2026-12-01', 'WITHDRAWAL')`);
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a2', '-9.90', '2026-12-31', 'WITHDRAWAL')`);
        // December rolls the year over — the month reader must ask for
        // 2027-01-01 as its exclusive bound, not 2026-13-01.
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type) VALUES ('a3', '-1000', '2027-01-01', 'WITHDRAWAL')`);
        for (const id of ['a1', 'a2', 'a3']) {
          db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('${id}', 'cat-1')`);
        }
        db.close();

        expect(getNativeWealthfolioSpending(path, '2026-12')).toEqual({ Groceries: 50 });
        expect(getNativeWealthfolioSpending(path, '2026-12')).toEqual(
          getNativeWealthfolioSpendingBetween(path, '2026-12-01', '2027-01-01'),
        );
      } finally {
        cleanup();
      }
    });
  });

  describe('getNativeWealthfolioTopSpending', () => {
    /** A week's worth of spending covering every stored-note shape, plus the rows
     *  that must NOT make the list. Amounts are deliberately out of order. */
    function seedWeek(path: string): void {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('p1', 'Food & Dining', NULL)`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('c1', 'Restaurants', 'p1')`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('t1', 'Transportation', NULL)`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('s1', 'Shopping', NULL)`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('x1', 'Transfers', NULL)`);

      const rows: Array<[string, string, string, string, string | null, string]> = [
        // id, amount, date, type, notes, category
        // Plain synced note: description + tx id. Child category rolls up to its parent.
        ['a1', '-95.50', '2026-07-08', 'WITHDRAWAL', 'TARGET 00021479 · TRN-a1b2c3d4', 'c1'],
        // Biggest of the week, and a pending row: ` · pending` trails the id.
        ['a2', '-412.37', '2026-07-07', 'WITHDRAWAL', 'WHOLE FOODS MKT · TRN-b2c3d4e5 · pending', 'c1'],
        // An in-transit placeholder the user (or a Wealthfolio rule) has filed
        // as Shopping: Wealthfolio counts it, so since 1.62 the report does too.
        // (The sync files its own UNFILED bookkeeping rows under the excluded
        // "Sync bookkeeping" category, which keeps them off both.)
        ['a3', '-180.00', '2026-07-09', 'TRANSFER_OUT', '↔️ In-transit transfer · Online Transfer to Savings · TRN-c3d4e5f6', 's1'],
        // A description that itself contains ' · ': all of it must survive.
        ['a4', '-63.00', '2026-07-10', 'FEE', 'COSTCO GAS · PUMP 4 · TRN-d4e5f6a7', 't1'],
        // No note at all (a hand-entered row, or a blank bank description).
        ['a5', '-20.00', '2026-07-10', 'TAX', null, 's1'],
        // A linked transfer, even one filed under the Transfers category: never
        // spending (made a linked TRANSFER_OUT below), and it would otherwise top
        // the list by a wide margin.
        ['x1', '-5000.00', '2026-07-08', 'TRANSFER_OUT', 'Online Transfer to Savings · TRN-xxxx', 'x1'],
        // Not spending.
        ['x2', '-9999.00', '2026-07-08', 'DEPOSIT', 'PAYCHECK · TRN-yyyy', 'c1'],
        // Outside the window on both sides.
        ['x3', '-8888.00', '2026-07-05', 'WITHDRAWAL', 'LAST WEEK · TRN-zzzz', 'c1'],
        ['x4', '-7777.00', '2026-07-13', 'WITHDRAWAL', 'NEXT WEEK · TRN-wwww', 'c1'],
      ];
      for (const [id, amount, date, type, notes, cat] of rows) {
        const notesSql = notes === null ? 'NULL' : `'${notes.replace(/'/g, "''")}'`;
        db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, notes)
                 VALUES ('${id}', '${amount}', '${date}', '${type}', ${notesSql})`);
        db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('${id}', '${cat}')`);
      }
      db.exec(`UPDATE activities SET source_group_id = 'g-savings' WHERE id = 'x1'`);
      db.close();
    }

    it('returns an empty list when the db path does not exist', () => {
      expect(getNativeWealthfolioTopSpending('/nonexistent/wealthfolio.db', '2026-07-06', '2026-07-13', 5)).toEqual([]);
    });

    it('returns the biggest individual spends, largest first, with display-ready descriptions', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seedWeek(path);
        // Proves the primary node:sqlite path actually ran: a wrong column name
        // (`comment` — the REST API's name, not SQLite's) logs and falls through
        // to the sqlite3 CLI, which would return [] on most machines and could
        // return the right answer on some, hiding the bug either way.
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          expect(getNativeWealthfolioTopSpending(path, '2026-07-06', '2026-07-13', 5)).toEqual([
            { amount: 412.37, description: 'WHOLE FOODS MKT', categoryName: 'Food & Dining' },
            { amount: 180, description: 'Online Transfer to Savings', categoryName: 'Shopping' },
            { amount: 95.5, description: 'TARGET 00021479', categoryName: 'Food & Dining' },
            { amount: 63, description: 'COSTCO GAS · PUMP 4', categoryName: 'Transportation' },
            { amount: 20, description: '', categoryName: 'Shopping' },
          ]);
          expect(errors).not.toHaveBeenCalled();
        } finally {
          errors.mockRestore();
        }
      } finally {
        cleanup();
      }
    });

    it('limits to N — the caller asks for five, and a busy week has hundreds', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seedWeek(path);
        const top = getNativeWealthfolioTopSpending(path, '2026-07-06', '2026-07-13', 2);
        expect(top.map((t) => t.amount)).toEqual([412.37, 180]);
      } finally {
        cleanup();
      }
    });

    it('returns nothing for a non-positive or non-finite limit instead of interpolating it', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seedWeek(path);
        expect(getNativeWealthfolioTopSpending(path, '2026-07-06', '2026-07-13', 0)).toEqual([]);
        expect(getNativeWealthfolioTopSpending(path, '2026-07-06', '2026-07-13', -1)).toEqual([]);
        expect(getNativeWealthfolioTopSpending(path, '2026-07-06', '2026-07-13', NaN)).toEqual([]);
        expect(getNativeWealthfolioTopSpending(path, '2026-07-06', '2026-07-13', 1.5)).toHaveLength(1);
      } finally {
        cleanup();
      }
    });

    it('rejects a malformed date bound instead of interpolating it into SQL', () => {
      const { path, cleanup } = makeTestDb();
      try {
        expect(getNativeWealthfolioTopSpending(path, `2026-07-06' OR '1'='1`, '2026-07-13', 5)).toEqual([]);
        expect(getNativeWealthfolioTopSpending(path, '2026-07-06', `2026-07-13' --`, 5)).toEqual([]);
      } finally {
        cleanup();
      }
    });

    it('agrees with the aggregate spending reader about what counts as spending', () => {
      // Same window, same rows: summing the individual transactions per category
      // must reproduce the category totals exactly, or the report's headline and
      // its "biggest this week" list would be describing different data.
      const { path, cleanup } = makeTestDb();
      try {
        seedWeek(path);
        const totals: Record<string, number> = {};
        for (const t of getNativeWealthfolioTopSpending(path, '2026-07-06', '2026-07-13', 100)) {
          totals[t.categoryName] = Math.round(((totals[t.categoryName] ?? 0) + t.amount) * 100) / 100;
        }
        expect(totals).toEqual(getNativeWealthfolioSpendingBetween(path, '2026-07-06', '2026-07-13'));
      } finally {
        cleanup();
      }
    });

    it('returns an empty list for a week with no spending at all', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seedWeek(path);
        expect(getNativeWealthfolioTopSpending(path, '2026-06-01', '2026-06-08', 5)).toEqual([]);
      } finally {
        cleanup();
      }
    });
  });

  describe('getNativeRuleCategorizedAmazonRows', () => {
    it("returns labelled Amazon charges a RULE filed, never a user's own choice or an unlabelled charge", () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('c', 'Online Shopping', NULL);
          INSERT INTO activities (id, amount, activity_date, activity_type, notes) VALUES
            ('rule', '10.80', '2026-09-15T00:00:00Z', 'WITHDRAWAL', 'AMAZON MKTPL · Amazon: Hair Care · TRN-1'),
            ('mine', '20.00', '2026-09-15T00:00:00Z', 'WITHDRAWAL', 'AMAZON MKTPL · Amazon: Books · TRN-2'),
            ('bare', '30.00', '2026-09-15T00:00:00Z', 'WITHDRAWAL', 'AMAZON MKTPL · TRN-3'),
            ('old',  '40.00', '2026-06-01T00:00:00Z', 'WITHDRAWAL', 'AMAZON MKTPL · Amazon: Toys · TRN-4');
          INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id, source) VALUES
            ('rule', 'c', 'spending_categories', 'rule'),
            ('mine', 'c', 'spending_categories', 'manual'),
            ('bare', 'c', 'spending_categories', 'rule'),
            ('old',  'c', 'spending_categories', 'rule');
        `);
        db.close();
        // With the rule's category: the change log's "before" when the label's
        // category replaces it.
        expect(getNativeRuleCategorizedAmazonRows(path, '2026-08-01', '2026-10-01')).toEqual([{
          activityId: 'rule', notes: 'AMAZON MKTPL · Amazon: Hair Care · TRN-1', wfAccountId: 'acct-cash', accountName: 'Spend',
          amountCents: 1080, date: '2026-09-15', direction: 'out', categoryId: 'c', categoryName: 'Online Shopping',
        }]);
      } finally {
        cleanup();
      }
    });
    it('leaves out a split row, whose categories are on its lines (#96)', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('c', 'Online Shopping', NULL);
          INSERT INTO activities (id, amount, activity_date, activity_type, notes) VALUES
            ('rule', '87.41', '2026-09-15T00:00:00Z', 'WITHDRAWAL', 'AMAZON MKTPL · Amazon: items — Boots + Fish Oil · TRN-1');
          INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id, source) VALUES ('rule', 'c', 'spending_categories', 'rule');
          INSERT INTO spending_activity_splits (id, activity_id, taxonomy_id, category_id, amount, sort_order) VALUES ('s1', 'rule', 'spending_categories', 'c', '87.41', 0);
        `);
        db.close();
        expect(getNativeRuleCategorizedAmazonRows(path, '2026-08-01', '2026-10-01')).toEqual([]);
      } finally {
        cleanup();
      }
    });
    it("leaves out an account Wealthfolio's Spending page doesn't track: a category there is refused (#96)", () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO accounts (id, name, account_type) VALUES ('acct-untracked', 'Brokerage cash', 'CASH');
          INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('c', 'Online Shopping', NULL);
          INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES
            ('tracked', '10.80', '2026-09-15T00:00:00Z', 'WITHDRAWAL', 'AMAZON MKTPL · Amazon: items — Boots · TRN-1', 'acct-cash'),
            ('untracked', '20.00', '2026-09-15T00:00:00Z', 'WITHDRAWAL', 'AMAZON MKTPL · Amazon: items — Socks · TRN-2', 'acct-untracked');
          INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id, source) VALUES
            ('tracked', 'c', 'spending_categories', 'rule'),
            ('untracked', 'c', 'spending_categories', 'rule');
        `);
        db.close();
        expect(getNativeRuleCategorizedAmazonRows(path, '2026-08-01', '2026-10-01').map((r) => r.activityId)).toEqual(['tracked']);
        // Spending off: Wealthfolio files nothing, so nothing is offered.
        const off = new DatabaseSync(path);
        off.exec(`UPDATE app_settings SET setting_value = 'false' WHERE setting_key = 'spending.enabled'`);
        off.close();
        expect(getNativeRuleCategorizedAmazonRows(path, '2026-08-01', '2026-10-01')).toEqual([]);
      } finally {
        cleanup();
      }
    });
  });

  describe('getNativeUncategorizedSpending', () => {
    const seed = (path: string) => {
      const db = new DatabaseSync(path);
      db.exec(`
        INSERT INTO accounts (id, name) VALUES ('wf-a', 'Spend (4937)');
        INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-1', 'Groceries', NULL);
        -- Uncategorized spending: the one row the sweep exists to find.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-1', '45.16', '2026-07-09T00:00:00Z', 'WITHDRAWAL', 'VENMO PAYMENT · TRN-aaa', 'wf-a');
        -- Categorized: has an assignment, must not appear.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-2', '12.00', '2026-07-10T00:00:00Z', 'WITHDRAWAL', 'KROGER · TRN-bbb', 'wf-a');
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('act-2', 'cat-1');
        -- Non-spending types: transfers and deposits need no category.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-3', '700.00', '2026-07-11T00:00:00Z', 'TRANSFER_OUT', 'Payment · TRN-ccc', 'wf-a');
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-4', '61.05', '2026-07-11T00:00:00Z', 'DEPOSIT', 'Venmo in · TRN-ddd', 'wf-a');
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-4b', '70.00', '2026-07-11T00:00:00Z', 'CREDIT', 'Thankyou Points · TRN-ddd2', 'wf-a');
        -- Internal markers: never nag about rows the sync itself wrote.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-5', '1169.56', '2026-07-12T00:00:00Z', 'WITHDRAWAL', 'Starting balance · ACT-x', 'wf-a');
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-6', '10.00', '2026-07-12T00:00:00Z', 'WITHDRAWAL', 'Balance adjustment · sfin-1 · 2026-07-12', 'wf-a');
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-7', '1300.00', '2026-07-13T00:00:00Z', 'WITHDRAWAL', '↔️ In-transit transfer · PNC · TRN-eee', 'wf-a');
        -- Outside the window.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-8', '9.99', '2026-05-01T00:00:00Z', 'WITHDRAWAL', 'OLD ROW · TRN-fff', 'wf-a');
      `);
      db.close();
    };

    it('returns uncategorized spending AND income inside the window, never transfers or markers', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const rows = getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01');
        expect(rows.map((r) => r.activityId)).toEqual(['act-4', 'act-4b', 'act-1']);
        expect(rows[2]).toEqual({
          activityId: 'act-1',
          wfAccountId: 'wf-a',
          notes: 'VENMO PAYMENT · TRN-aaa',
          amountCents: 4516,
          date: '2026-07-09',
          accountName: 'Spend (4937)',
          direction: 'out',
          incomeEligible: false,
          activityType: 'WITHDRAWAL',
          pending: false,
        });
        expect(rows.map((r) => [r.activityType, r.pending])).toEqual([['DEPOSIT', false], ['CREDIT', false], ['WITHDRAWAL', false]]);
      } finally {
        cleanup();
      }
    });

    it('leaves out a split row: its categories are on the split lines, not an assignment', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO spending_activity_splits (id, activity_id, taxonomy_id, category_id, amount, sort_order)
                 VALUES ('s1', 'act-1', 'spending_categories', 'cat-1', '45.16', 0);`);
        db.close();
        expect(getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01').map((r) => r.activityId)).toEqual(['act-4', 'act-4b']);
      } finally {
        cleanup();
      }
    });

    // Wealthfolio 3.12 refuses a category on a row split in ANY taxonomy, and a
    // deposit splits on its own bucket's (income) taxonomy.
    it('leaves out a deposit split across income categories', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const db = new DatabaseSync(path);
        db.exec(`INSERT INTO spending_activity_splits (id, activity_id, taxonomy_id, category_id, amount, sort_order)
                 VALUES ('s1', 'act-4', 'income_categories', 'inc-1', '61.05', 0);`);
        db.close();
        expect(getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01').map((r) => r.activityId)).toEqual(['act-4b', 'act-1']);
      } finally {
        cleanup();
      }
    });

    it('still reads a database from before split lines existed', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const db = new DatabaseSync(path);
        db.exec('DROP TABLE spending_activity_splits;');
        db.close();
        expect(getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01').map((r) => r.activityId)).toEqual(['act-4', 'act-4b', 'act-1']);
      } finally {
        cleanup();
      }
    });

    it('reads the EFFECTIVE type: activity_type_override (3.8+) wins, a blank one is none (PB-I m4)', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const db = new DatabaseSync(path);
        // The test schema carries activity_type_override (Wealthfolio 3.8+) since 1.62's line-up.
        db.exec(`
          -- A deposit Wealthfolio's own override calls a transfer: no category wanted.
          UPDATE activities SET activity_type_override = 'TRANSFER_IN' WHERE id = 'act-4';
          -- A transfer its override calls a deposit: it now wants one.
          UPDATE activities SET activity_type_override = 'DEPOSIT' WHERE id = 'act-3';
          -- Blank reads as none.
          UPDATE activities SET activity_type_override = '  ' WHERE id = 'act-4b';
        `);
        db.close();
        const rows = getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01');
        expect(rows.map((r) => [r.activityId, r.activityType])).toEqual([['act-3', 'DEPOSIT'], ['act-4b', 'CREDIT'], ['act-1', 'WITHDRAWAL']]);
      } finally {
        cleanup();
      }
    });

    it('reads rows a live writer has not checkpointed yet (the two-day-stale snapshot bug)', () => {
      // The live incident: the main DB file was last checkpointed 07-31, the
      // write-ahead log held TWO DAYS of newer activity, and the immutable-mode
      // read the companion used sees only the checkpointed file — so the sweep
      // missed every recent uncategorized row and the daily reports were stale.
      // The reader must see through the WAL while a writer holds it open.
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const writer = new DatabaseSync(path);
        writer.exec("PRAGMA journal_mode=WAL;");
        writer.exec("INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('act-wal', '4.99', '2026-07-14T00:00:00Z', 'WITHDRAWAL', 'QR LIBRARY · TRN-wal', 'wf-a');");
        try {
          const rows = getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01');
          expect(rows.map((r) => r.activityId)).toContain('act-wal');
        } finally {
          writer.close();
        }
      } finally {
        cleanup();
      }
    });

    it('returns [] on malformed date bounds rather than querying with them', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        expect(getNativeUncategorizedSpending(path, "2026-07-01' OR 1=1 --", '2026-08-01')).toEqual([]);
      } finally {
        cleanup();
      }
    });
  });

  describe('getNativeCategoryCatalog', () => {
    const seed = (path: string) => {
      const db = new DatabaseSync(path);
      db.exec(`
        INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id,icon,color,sort_order) VALUES
          ('cat_transport','Transportation',NULL,'spending_categories','Car','#24837B',1),
          ('cat_transport_gas','Gas & Fuel','cat_transport','spending_categories','Fuel','#24837B',1),
          ('cat_transport_park','Parking','cat_transport','spending_categories','SquareParking','#24837B',2),
          -- Neither budgeted nor spent: the whole point. Personal Care was
          -- invisible in the addon because the old list was budget-or-spend only.
          ('cat_personal','Personal Care',NULL,'spending_categories','Sparkles','#B0552E',2),
          -- A different taxonomy must not leak in.
          ('inc_other','Other Income',NULL,'income_sources','Wallet','#4F6B92',1);
        INSERT INTO accounts (id,name) VALUES ('wf-a','Spend');
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('a1','71.00','2026-07-06T00:00:00Z','WITHDRAWAL','GAS','wf-a');
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a1','cat_transport_gas');
        INSERT INTO budget_targets (category_id,amount,period_key,updated_at)
          VALUES ('cat_transport','300','2026-07','2026-07-01T00:00:00Z');
      `);
      db.close();
    };

    it('returns every spending category, including ones with no budget and no spending', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const cat = getNativeCategoryCatalog(path, '2026-07');
        expect(cat.map((c) => c.name).sort()).toEqual(
          ['Gas & Fuel', 'Parking', 'Personal Care', 'Transportation'],
        );
        // Income lives in a different taxonomy and is not a spending category.
        expect(cat.map((c) => c.name)).not.toContain('Other Income');
      } finally {
        cleanup();
      }
    });

    it('carries the parent, and Wealthfolio own icon and colour', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const byName = new Map(getNativeCategoryCatalog(path, '2026-07').map((c) => [c.name, c]));
        expect(byName.get('Gas & Fuel')).toMatchObject({
          parent: 'Transportation', icon: 'Fuel', color: '#24837B',
        });
        expect(byName.get('Transportation')).toMatchObject({ parent: null, icon: 'Car' });
      } finally {
        cleanup();
      }
    });

    it('flags which categories have a budget and which saw money move', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const byName = new Map(getNativeCategoryCatalog(path, '2026-07').map((c) => [c.name, c]));
        // Budget sits on the parent; the spend sits on the child.
        expect(byName.get('Transportation')).toMatchObject({ hasBudget: true, hasSpend: false });
        expect(byName.get('Gas & Fuel')).toMatchObject({ hasBudget: false, hasSpend: true });
        // The flags are what the REPORT filters on; the addon shows all of them.
        expect(byName.get('Personal Care')).toMatchObject({ hasBudget: false, hasSpend: false });
      } finally {
        cleanup();
      }
    });


    it('carries the budget group each category belongs to, with its own icon and order', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id,icon,color,sort_order) VALUES
            ('cat_housing','Housing',NULL,'spending_categories','Home','#B0552E',1),
            ('cat_fun','Entertainment',NULL,'spending_categories','Film','#24837B',2),
            ('cat_loose','Uncategorised Thing',NULL,'spending_categories','Tag',NULL,3);
          INSERT INTO budget_groups (id,name,key,color,icon,sort_order) VALUES
            ('grp_needs','Needs','needs','#4F6B92','Home',1),
            ('grp_wants','Wants','wants','#B0552E','Tag',2);
          INSERT INTO budget_group_assignments (id,group_id,taxonomy_id,category_id) VALUES
            ('a1','grp_needs','spending_categories','cat_housing'),
            ('a2','grp_wants','spending_categories','cat_fun');
        `);
        db.close();

        const byName = new Map(getNativeCategoryCatalog(path, '2026-07').map((c) => [c.name, c]));
        expect(byName.get('Housing')).toMatchObject({ group: 'Needs', groupSort: 1 });
        expect(byName.get('Entertainment')).toMatchObject({ group: 'Wants', groupSort: 2 });
        // A category nobody assigned must still appear — dropping it would hide a
        // real category from the selector, which is the bug this catalog fixed.
        expect(byName.get('Uncategorised Thing')).toMatchObject({ group: null });
      } finally {
        cleanup();
      }
    });


    it('picks up a group and a category added later, with no code change', () => {
      // Groups are user-editable in Wealthfolio just like categories, so nothing
      // here may hardcode the six defaults: the catalog reads whatever exists at
      // query time and inherits Wealthfolio's own ordering.
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO budget_groups (id,name,key,color,icon,sort_order) VALUES
            ('grp_needs','Needs','needs',NULL,'Home',1);
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id,icon,color,sort_order)
            VALUES ('cat_housing','Housing',NULL,'spending_categories','Home',NULL,1);
          INSERT INTO budget_group_assignments (id,group_id,taxonomy_id,category_id)
            VALUES ('a1','grp_needs','spending_categories','cat_housing');
        `);
        db.close();
        expect(getNativeCategoryCatalog(path, '2026-07').map((c) => c.group)).toEqual(['Needs']);

        // The user adds a group AND a category, and assigns one to the other.
        const db2 = new DatabaseSync(path);
        db2.exec(`
          INSERT INTO budget_groups (id,name,key,color,icon,sort_order) VALUES
            ('grp_pets','Pet Care','pet_care',NULL,'PawPrint',2);
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id,icon,color,sort_order)
            VALUES ('cat_vet','Vet',NULL,'spending_categories','Stethoscope',NULL,1);
          INSERT INTO budget_group_assignments (id,group_id,taxonomy_id,category_id)
            VALUES ('a2','grp_pets','spending_categories','cat_vet');
        `);
        db2.close();

        const after = getNativeCategoryCatalog(path, '2026-07');
        expect(after.map((c) => [c.name, c.group])).toEqual([
          ['Housing', 'Needs'],   // group sort_order 1 first...
          ['Vet', 'Pet Care'],    // ...then the new group at 2
        ]);
        expect(after.find((c) => c.name === 'Vet')!.groupIcon).toBe('PawPrint');
      } finally {
        cleanup();
      }
    });

    it('returns [] rather than throwing when the database is missing', () => {
      expect(getNativeCategoryCatalog('/nonexistent/wealthfolio.db', '2026-07')).toEqual([]);
    });
  });

  describe('getNativeSpendingCategories', () => {
    it('returns id, name and parent for every spending category, parents before their children', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id,sort_order) VALUES
            ('p1','Food & Dining',NULL,'spending_categories',1),
            ('c1','Restaurants','p1','spending_categories',1),
            ('c2','Groceries','p1','spending_categories',2),
            ('t1','Transportation',NULL,'spending_categories',2);
        `);
        db.close();

        const cats = getNativeSpendingCategories(path);
        // Grouped by parent name (own name for top-level rows), parent row
        // first within its group, then children by sort_order.
        expect(cats.map((c) => c.name)).toEqual([
          'Food & Dining', 'Restaurants', 'Groceries', 'Transportation',
        ]);
      } finally {
        cleanup();
      }
    });

    it('carries id, parentId and parentName for a child, and nulls for a top-level category', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id,sort_order) VALUES
            ('p1','Food & Dining',NULL,'spending_categories',1),
            ('c1','Restaurants','p1','spending_categories',1);
        `);
        db.close();

        const byName = new Map(getNativeSpendingCategories(path).map((c) => [c.name, c]));
        expect(byName.get('Restaurants')).toEqual({
          id: 'c1', name: 'Restaurants', parentId: 'p1', parentName: 'Food & Dining',
        });
        expect(byName.get('Food & Dining')).toEqual({
          id: 'p1', name: 'Food & Dining', parentId: null, parentName: null,
        });
      } finally {
        cleanup();
      }
    });

    it('excludes categories from other taxonomies, e.g. income_sources', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id,sort_order) VALUES
            ('cat-1','Groceries',NULL,'spending_categories',1),
            ('inc-1','Salary',NULL,'income_sources',1);
        `);
        db.close();

        const names = getNativeSpendingCategories(path).map((c) => c.name);
        expect(names).toContain('Groceries');
        expect(names).not.toContain('Salary');
      } finally {
        cleanup();
      }
    });

    it('returns [] rather than throwing when the database is missing', () => {
      expect(getNativeSpendingCategories('/nonexistent/wealthfolio.db')).toEqual([]);
    });
  });

  describe('getNativeSubcategorySpending', () => {
    it('returns child-level rows keyed by parent, so the caller can choose rollup or breakdown', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id) VALUES
            ('p1','Transportation',NULL,'spending_categories'),
            ('c1','Gas & Fuel','p1','spending_categories'),
            ('c2','Parking','p1','spending_categories'),
            ('p2','Groceries',NULL,'spending_categories');
          INSERT INTO activities (id,amount,activity_date,activity_type) VALUES
            ('a1','-71.00','2026-07-06','WITHDRAWAL'),
            ('a2','-34.00','2026-07-07','WITHDRAWAL'),
            ('a3','-15.00','2026-07-08','WITHDRAWAL'),
            ('a4','-60.00','2026-07-09','WITHDRAWAL');
          INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES
            ('a1','c1'),('a2','c2'),('a3','c1'),('a4','p2');
        `);
        db.close();

        const rows = getNativeSubcategorySpending(path, '2026-07-01', '2026-08-01');
        // Children carry their parent; spend booked straight on a parent reports
        // with a null child, so no money can go missing from a breakdown.
        expect(rows).toEqual(expect.arrayContaining([
          { parent: 'Transportation', child: 'Gas & Fuel', spent: 86 },
          { parent: 'Transportation', child: 'Parking', spent: 34 },
          { parent: 'Groceries', child: null, spent: 60 },
        ]));
        expect(rows).toHaveLength(3);
      } finally {
        cleanup();
      }
    });

    it('sums to the same totals as the rolled-up reader, so the two views cannot disagree', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO taxonomy_categories (id,name,parent_id,taxonomy_id) VALUES
            ('p1','Transportation',NULL,'spending_categories'),
            ('c1','Gas & Fuel','p1','spending_categories');
          INSERT INTO activities (id,amount,activity_date,activity_type) VALUES
            ('a1','-71.00','2026-07-06','WITHDRAWAL'),('a2','-9.00','2026-07-07','FEE');
          INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('a1','c1'),('a2','c1');
        `);
        db.close();

        const rolled = getNativeWealthfolioSpendingBetween(path, '2026-07-01', '2026-08-01');
        const split = getNativeSubcategorySpending(path, '2026-07-01', '2026-08-01');
        const byParent: Record<string, number> = {};
        for (const r of split) byParent[r.parent] = (byParent[r.parent] ?? 0) + r.spent;
        expect(byParent).toEqual(rolled);
      } finally {
        cleanup();
      }
    });

    it('returns [] on a missing database or malformed bounds', () => {
      expect(getNativeSubcategorySpending('/nonexistent/x.db', '2026-07-01', '2026-08-01')).toEqual([]);
    });
  });

  describe('getNativeCategorizedSpending', () => {
    const seed = (path: string) => {
      const db = new DatabaseSync(path);
      db.exec(`
        INSERT INTO accounts (id, name) VALUES ('wf-a', 'Spend (4937)');
        INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES
          ('cat-spend', 'Groceries', NULL, 'spending_categories'),
          ('cat-inc', 'Salary', NULL, 'income_sources'),
          ('cat-spend-2', 'Restaurants', NULL, 'spending_categories');
        -- Carries an assignment in BOTH taxonomies: the load-bearing case —
        -- both must survive the fold, and each must resolve its name from its
        -- OWN taxonomy row, not the other's.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id)
          VALUES ('act-both', '-50.00', '2026-07-10', 'WITHDRAWAL', 'DUAL TAGGED · TRN-both', 'wf-a');
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id) VALUES
          ('act-both', 'cat-spend', 'spending_categories'),
          ('act-both', 'cat-inc', 'income_sources');
        -- Plain single-assignment row.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id)
          VALUES ('act-one', '-12.00', '2026-07-09', 'WITHDRAWAL', 'KROGER · TRN-one', 'wf-a');
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id)
          VALUES ('act-one', 'cat-spend-2', 'spending_categories');
        -- Uncategorized: no assignment row at all. Must be absent (INNER JOIN).
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id)
          VALUES ('act-uncat', '-9.00', '2026-07-09', 'WITHDRAWAL', 'VENMO · TRN-uncat', 'wf-a');
        -- Assignment points at a category id that no longer exists in
        -- taxonomy_categories — the LEFT JOIN yields NULL, which must coalesce
        -- to '' rather than dropping the row.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id)
          VALUES ('act-orphan', '-7.00', '2026-07-08', 'WITHDRAWAL', 'ORPHAN CAT · TRN-orphan', 'wf-a');
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id)
          VALUES ('act-orphan', 'cat-deleted', 'spending_categories');
        -- Internal marker note: categorized, but must never surface (mirrors
        -- the uncategorized reader's exclusion).
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id)
          VALUES ('act-marker', '-10.00', '2026-07-11', 'WITHDRAWAL', 'Balance adjustment · sfin-1 · 2026-07-11', 'wf-a');
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id)
          VALUES ('act-marker', 'cat-spend', 'spending_categories');
        -- Outside the window.
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id)
          VALUES ('act-old', '-1.00', '2026-05-01', 'WITHDRAWAL', 'OLD ROW · TRN-old', 'wf-a');
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id)
          VALUES ('act-old', 'cat-spend', 'spending_categories');
      `);
      db.close();
    };

    it('folds a row with assignments in two taxonomies into ONE tx with both entries, each name resolved from its own taxonomy', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const rows = getNativeCategorizedSpending(path, '2026-07-01', '2026-08-01');
        const both = rows.find((r) => r.activityId === 'act-both');
        expect(both).toBeDefined();
        expect(both!.assignments).toHaveLength(2);
        expect(both!.assignments).toEqual(expect.arrayContaining([
          { taxonomyId: 'spending_categories', categoryId: 'cat-spend', categoryName: 'Groceries' },
          { taxonomyId: 'income_sources', categoryId: 'cat-inc', categoryName: 'Salary' },
        ]));
      } finally {
        cleanup();
      }
    });

    it('returns a row with a single assignment as a one-entry array', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const rows = getNativeCategorizedSpending(path, '2026-07-01', '2026-08-01');
        const one = rows.find((r) => r.activityId === 'act-one');
        expect(one).toEqual({
          activityId: 'act-one',
          notes: 'KROGER · TRN-one',
          amountCents: 1200,
          date: '2026-07-09',
          accountName: 'Spend (4937)',
          activityType: 'WITHDRAWAL',
          // Neither the activity nor its account set these — must default to
          // '', not null/undefined, so the bucket predicate never sees a gap.
          subtype: '',
          accountType: '',
          assignments: [
            { taxonomyId: 'spending_categories', categoryId: 'cat-spend-2', categoryName: 'Restaurants' },
          ],
        });
      } finally {
        cleanup();
      }
    });

    it('excludes an uncategorized row entirely', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const rows = getNativeCategorizedSpending(path, '2026-07-01', '2026-08-01');
        expect(rows.map((r) => r.activityId)).not.toContain('act-uncat');
      } finally {
        cleanup();
      }
    });

    it('coalesces a NULL category name (deleted/orphaned category) to empty string rather than dropping the row', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const rows = getNativeCategorizedSpending(path, '2026-07-01', '2026-08-01');
        const orphan = rows.find((r) => r.activityId === 'act-orphan');
        expect(orphan).toBeDefined();
        expect(orphan!.assignments).toEqual([
          { taxonomyId: 'spending_categories', categoryId: 'cat-deleted', categoryName: '' },
        ]);
      } finally {
        cleanup();
      }
    });

    it('excludes rows carrying an internal stored-note marker even though categorized', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const rows = getNativeCategorizedSpending(path, '2026-07-01', '2026-08-01');
        expect(rows.map((r) => r.activityId)).not.toContain('act-marker');
      } finally {
        cleanup();
      }
    });

    it('respects the half-open date bounds', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        const rows = getNativeCategorizedSpending(path, '2026-07-01', '2026-08-01');
        expect(rows.map((r) => r.activityId)).not.toContain('act-old');
      } finally {
        cleanup();
      }
    });

    it('returns [] when the db path is missing', () => {
      expect(getNativeCategorizedSpending('/nonexistent/wealthfolio.db', '2026-07-01', '2026-08-01')).toEqual([]);
    });

    it('returns [] on malformed date bounds rather than querying with them', () => {
      const { path, cleanup } = makeTestDb();
      try {
        seed(path);
        expect(getNativeCategorizedSpending(path, "2026-07-01' OR 1=1 --", '2026-08-01')).toEqual([]);
      } finally {
        cleanup();
      }
    });

    it('carries the activity type, subtype and account type — the three inputs the bucket predicate needs, and nothing else about the activity', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`
          INSERT INTO accounts (id, name, account_type) VALUES ('wf-cash', 'Checking', 'CASH');
          INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('cat-spend', 'Groceries', NULL, 'spending_categories');
          INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id, subtype, currency)
            VALUES ('act-reimb', '-25.00', '2026-07-12', 'CREDIT', 'VENMO PAYBACK · TRN-reimb', 'wf-cash', 'REIMBURSEMENT', 'USD');
          INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id) VALUES ('act-reimb', 'cat-spend', 'spending_categories');
        `);
        db.close();

        const rows = getNativeCategorizedSpending(path, '2026-07-01', '2026-08-01');
        const reimb = rows.find((r) => r.activityId === 'act-reimb');
        expect(reimb).toBeDefined();
        expect(reimb).toMatchObject({
          activityType: 'CREDIT',
          subtype: 'REIMBURSEMENT',
          accountType: 'CASH',
        });
        // The row is a whole `NativeCategorizedTx` and nothing more: the account id
        // and currency were selected for the per-row subtype write this release
        // cut, and no caller has read either since.
        expect(reimb).not.toHaveProperty('accountId');
        expect(reimb).not.toHaveProperty('currency');
      } finally {
        cleanup();
      }
    });

  });
});

describe('getNativeAccountBalances', () => {
  // The only way to check a credit card. Wealthfolio's /valuations/latest
  // returns CASH accounts only (live: 6 accounts, 2 rows), so a card's balance
  // has no figure to compare SimpleFin against — which is why one card silently
  // carried a $235.40 opening gap for five months.
  it('sums the signed cash effect of an account\'s activities', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('c1', '100', '2026-08-01', 'WITHDRAWAL', 'acct-card', 'Coffee · t1'),
                      ('c2', '30',  '2026-08-02', 'WITHDRAWAL', 'acct-card', 'Lunch · t2'),
                      ('c3', '50',  '2026-08-03', 'TRANSFER_IN', 'acct-card', 'Payment · t3'),
                      ('c4', '5',   '2026-08-04', 'CREDIT',      'acct-card', 'Refund · t4')`);
      db.close();
      // −100 −30 +50 +5
      expect(getNativeAccountBalances(path).get('acct-card')).toBeCloseTo(-75, 2);
    } finally { cleanup(); }
  });

  it('reads credit-card INTEREST as a charge, unlike everywhere else', () => {
    // Upstream's one account-dependent exception: interest is income on a
    // brokerage and a charge on a card.
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('i1', '10', '2026-08-01', 'INTEREST', 'acct-card', 'Interest · t1'),
                      ('i2', '10', '2026-08-01', 'INTEREST', 'acct-cash', 'Interest · t2')`);
      db.close();
      const balances = getNativeAccountBalances(path);
      expect(balances.get('acct-card')).toBeCloseTo(-10, 2);
      expect(balances.get('acct-cash')).toBeCloseTo(10, 2);
    } finally { cleanup(); }
  });

  it('excludes pending rows, because SimpleFin reports the POSTED balance', () => {
    // Measured live: one card's posted total matched SimpleFin to the cent
    // while its two pending charges accounted for the whole apparent $87.54
    // gap. Counting them would report timing as drift, and would put that
    // difference into a starting-balance correction — real money, written wrong.
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('p1', '100', '2026-08-01', 'WITHDRAWAL', 'acct-card', 'Settled · t1'),
                      ('p2', '40',  '2026-08-02', 'WITHDRAWAL', 'acct-card', 'Not yet · t2 · pending')`);
      db.close();
      expect(getNativeAccountBalances(path).get('acct-card')).toBeCloseTo(-100, 2);
    } finally { cleanup(); }
  });

  it('ignores types that move no cash, and survives an unparseable amount', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('s1', '100', '2026-08-01', 'DEPOSIT',    'acct-cash', 'Pay · t1'),
                      ('s2', '5',   '2026-08-02', 'SPLIT',      'acct-cash', 'Split · t2'),
                      ('s3', NULL,  '2026-08-03', 'WITHDRAWAL', 'acct-cash', 'Broken · t3')`);
      db.close();
      expect(getNativeAccountBalances(path).get('acct-cash')).toBeCloseTo(100, 2);
    } finally { cleanup(); }
  });

  it('omits an account holding an in-flight transfer, rather than reporting an untrustworthy figure', () => {
    // The figure is only comparable to SimpleFin's when nothing is in flight.
    // Live on 2026-09-12: a $471.74 card payment had posted at the bank and not
    // yet at the card, so the ledger credited it and SimpleFin's balance did
    // not — a $208.78 disagreement that is pure timing. Reported as a balance
    // it would have become a starting-balance correction, i.e. a fabricated
    // $208.78 row on a real card. Omitting the account instead leaves
    // `canReadBalance` false, which is exactly how every un-valued account
    // behaved before this fallback existed: the correction waits.
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('a1', '100', '2026-08-01', 'WITHDRAWAL', 'acct-card', 'Coffee · t1'),
                      ('a2', '471.74', '2026-09-11', 'TRANSFER_IN', 'acct-card', '↔️ In-transit transfer · Payment · t2'),
                      ('b1', '50',  '2026-08-01', 'WITHDRAWAL', 'acct-cash', 'Lunch · t3')`);
      db.close();
      const balances = getNativeAccountBalances(path);
      expect(balances.has('acct-card')).toBe(false);
      // The settled account is unaffected — one account in flight must not cost
      // every other account its figure.
      expect(balances.get('acct-cash')).toBeCloseTo(-50, 2);
    } finally { cleanup(); }
  });

  it('returns an empty map for a database that is not there', () => {
    expect(getNativeAccountBalances('/nope/missing.db').size).toBe(0);
  });
});

describe('in-transit placeholder shapes against the spending classifier', () => {
  // Every placeholder shape, on every account type, in both directions,
  // counted exactly as Wealthfolio's classifier counts it (1.62): money IN is
  // never spending; money OUT filed under a spending category is — the
  // report no longer drops the sync's rows by their marker. The sync files
  // its UNFILED bookkeeping rows under the excluded "Sync bookkeeping"
  // category (3.9+), which takes them out of both figures; a row a rule or a
  // person filed is theirs. A control row proves the read is live, so a zero
  // cannot be the vacuous kind.
  const cases = [
    { accountType: 'CASH', acct: 'acct-cash', signed: 1300 },
    { accountType: 'CASH', acct: 'acct-cash', signed: -1300 },
    { accountType: 'CREDIT_CARD', acct: 'acct-card', signed: 429.71 },
    { accountType: 'CREDIT_CARD', acct: 'acct-card', signed: -429.71 },
  ];

  it.each(cases)('$accountType $signed counts as Wealthfolio counts it', ({ acct, accountType, signed }) => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-g', 'Groceries', NULL)`);
      // Control: an ordinary charge in the same category on the same account,
      // so the expected total is exactly its amount and never a vacuous zero.
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id)
               VALUES ('control', '-50', '2026-08-20', 'WITHDRAWAL', '${acct}')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('control', 'cat-g')`);
      const shape = neutralAdjustmentFields(accountType, signed);
      // Stored the way the sync writes it: the in-transit marker in front of
      // the note. Since v1.49 a CASH outflow placeholder is a bare TRANSFER_OUT
      // — an Expense to Wealthfolio's classifier (only a LINKED transfer is
      // neutral there) — and a card's is a WITHDRAWAL. Categorised here on
      // purpose: a Wealthfolio rule can auto-file the placeholder before its
      // counterpart posts, and then Wealthfolio counts it.
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('ph', '${shape.amount}', '2026-08-21', '${shape.activityType}', '${acct}', '↔️ In-transit transfer · PAYMENT · tx-1')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('ph', 'cat-g')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('plug', '${shape.amount}', '2026-08-22', '${shape.activityType}', '${acct}', 'Balance adjustment · sfin-1 · 2026-08-22')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('plug', 'cat-g')`);
      db.close();
      const outflow = signed < 0 ? Math.round(Math.abs(signed) * 2 * 100) / 100 : 0;
      expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')).toEqual({ Groceries: Math.round((50 + outflow) * 100) / 100 });
      expect(getNativeUncategorizedSpendingTotal(path, '2026-08-01', '2026-09-01')).toEqual({ count: 0, total: 0 });
    } finally { cleanup(); }
  });

  it('counts the sync\'s bookkeeping rows nowhere once they are filed under an excluded category (3.9+)', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-g', 'Groceries', NULL), ('cat-sb', 'Sync bookkeeping', NULL)`);
      db.exec(`INSERT INTO app_settings VALUES ('spending.excluded_category_ids', '["cat-sb"]')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, notes)
               VALUES ('control', '-50', '2026-08-20', 'WITHDRAWAL', 'KROGER · tx-1'),
                      ('ph', '1300', '2026-08-21', 'TRANSFER_OUT', '↔️ In-transit transfer · PAYMENT · tx-2')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('control', 'cat-g'), ('ph', 'cat-sb')`);
      db.close();
      expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')).toEqual({ Groceries: 50 });
      expect(getNativeUncategorizedSpendingTotal(path, '2026-08-01', '2026-09-01')).toEqual({ count: 0, total: 0 });
    } finally { cleanup(); }
  });

  it('a bare CASH TRANSFER_OUT counts as spending, as Wealthfolio counts it', () => {
    // A bare TRANSFER_OUT on a cash account IS spending to Wealthfolio (an
    // unlinked transfer classifies as Expense), so the readers agree.
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-g', 'Groceries', NULL)`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('bare', '1300', '2026-08-21', 'TRANSFER_OUT', 'acct-cash', 'Online Transfer to Savings · tx-9')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('bare', 'cat-g')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('bare-uncat', '12', '2026-08-21', 'TRANSFER_OUT', 'acct-cash', 'Online Transfer to Savings · tx-10')`);
      db.close();
      expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')).toEqual({ Groceries: 1300 });
      expect(getNativeUncategorizedSpendingTotal(path, '2026-08-01', '2026-09-01')).toEqual({ count: 1, total: 12 });
    } finally { cleanup(); }
  });

  it('would have caught the refund: a bare CREDIT on a card is NOT neutral', () => {
    // The shape the previous build wrote for a card inflow, kept as the
    // negative case so the table above cannot pass by testing nothing.
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-g', 'Groceries', NULL)`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id)
               VALUES ('bad', '429.71', '2026-08-27', 'CREDIT', 'acct-card')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('bad', 'cat-g')`);
      db.close();
      expect(getNativeWealthfolioSpendingBetween(path, '2026-08-01', '2026-09-01')).toEqual({ Groceries: -429.71 });
    } finally { cleanup(); }
  });
});

// Hoisted beside the tests they serve, matching the mid-file import pattern
// used elsewhere in this suite.
import {
  getNativeSpendMatrix, getNativeIncomeByMonthAccount, getNativeUncategorizedByMonthAccount,
} from './sqlite-native.js';

describe('report cube readers, month × account', () => {
  /** Two months across the two fixture accounts, with one row for every
   *  classification trap: a refund (negative spend), a transfer-in (never
   *  income), a card credit (refund, never income), and a dismissed
   *  uncategorized charge. */
  const seedTwoMonths = (path: string) => {
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-din', 'Dining', NULL)`);
    db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-gro', 'Groceries', NULL)`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('sp1', '-25.50', '2026-07-09', 'WITHDRAWAL', 'acct-cash')`);
    db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('sp1', 'cat-din')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('sp2', '-40', '2026-08-03', 'WITHDRAWAL', 'acct-card')`);
    db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('sp2', 'cat-gro')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('sp3', '10', '2026-08-10', 'CREDIT', 'acct-card')`);
    db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('sp3', 'cat-din')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('in1', '500', '2026-07-01', 'DEPOSIT', 'acct-cash')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('in2', '1.25', '2026-08-02', 'INTEREST', 'acct-cash')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('tin', '300', '2026-07-05', 'TRANSFER_IN', 'acct-cash')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('un1', '-12', '2026-08-20', 'WITHDRAWAL', 'acct-card', 'MYSTERY · TRN-9')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('uncat-dismissed', '-99', '2026-07-21', 'WITHDRAWAL', 'acct-cash', 'IGNORED · TRN-8')`);
    db.close();
  };

  it('getNativeSpendMatrix groups signed spend by month, parent category, and account', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seedTwoMonths(path);
      const rows = getNativeSpendMatrix(path, '2026-07-01', '2026-09-01');
      expect(rows).toContainEqual({ month: '2026-07', category: 'Dining', accountId: 'acct-cash', amount: 25.5 });
      expect(rows).toContainEqual({ month: '2026-08', category: 'Groceries', accountId: 'acct-card', amount: 40 });
      // The card credit is a refund: NEGATIVE spend, same cell addressing.
      expect(rows).toContainEqual({ month: '2026-08', category: 'Dining', accountId: 'acct-card', amount: -10 });
      // The transfer-in appears nowhere in spending.
      expect(rows.some((r) => r.amount === 300)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('getNativeIncomeByMonthAccount counts cash deposits and interest, never transfers or card credits', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seedTwoMonths(path);
      const rows = getNativeIncomeByMonthAccount(path, '2026-07-01', '2026-09-01');
      expect(rows).toContainEqual({ month: '2026-07', accountId: 'acct-cash', amount: 500 });
      expect(rows).toContainEqual({ month: '2026-08', accountId: 'acct-cash', amount: 1.25 });
      expect(rows.find((r) => r.accountId === 'acct-card')).toBeUndefined();
      expect(rows.some((r) => r.amount === 300)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('getNativeUncategorizedByMonthAccount counts every uncategorized charge, a dismissed one too (1.62)', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seedTwoMonths(path);
      const rows = getNativeUncategorizedByMonthAccount(path, '2026-07-01', '2026-09-01');
      expect(rows).toEqual([{ month: '2026-07', accountId: 'acct-cash', amount: 99 }, { month: '2026-08', accountId: 'acct-card', amount: 12 }]);
    } finally {
      cleanup();
    }
  });
});

import {
  getNativeMerchantRows, getNativeFeesInterestByMonth, getNativeDrillRows,
  getNativeSpendDailyTotals, getNativeValuationByMonth, NativeDbUnreadableError,
} from './sqlite-native.js';

describe('report cube readers, merchants / fees / daily / valuations', () => {
  const seed = (path: string) => {
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-din', 'Dining', NULL)`);
    // Categorized spend with a real note shape.
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('m1', '-25.50', '2026-07-09', 'WITHDRAWAL', 'acct-cash', 'CHIPOTLE 1234 · TRN-1')`);
    db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('m1', 'cat-din')`);
    // Uncategorized spend — merchants and daily totals must still see it.
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('m2', '-12', '2026-07-09', 'WITHDRAWAL', 'acct-card', 'MYSTERY · TRN-9')`);
    // Fees and interest: a cash fee and card interest count; cash interest is income.
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('f1', '-5', '2026-08-04', 'FEE', 'acct-cash')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('f2', '-2.50', '2026-08-06', 'INTEREST', 'acct-card')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('f3', '1.25', '2026-08-02', 'INTEREST', 'acct-cash')`);
    db.close();
  };

  it('getNativeMerchantRows hands back raw notes with month and amount, uncategorized included', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path);
      const rows = getNativeMerchantRows(path, '2026-07-01', '2026-09-01');
      // `date` feeds the subscription detector, which needs day-level cadence; `accountId` lets it join a renamed charge to its old name (1.63, C1).
      expect(rows).toContainEqual({ month: '2026-07', date: '2026-07-09', notes: 'CHIPOTLE 1234 · TRN-1', amount: 25.5, accountId: 'acct-cash' });
      expect(rows).toContainEqual({ month: '2026-07', date: '2026-07-09', notes: 'MYSTERY · TRN-9', amount: 12, accountId: 'acct-card' });
    } finally {
      cleanup();
    }
  });

  it('M-2: the cube’s uncategorized and daily series, strict, throw instead of answering zero when they cannot look', () => {
    expect(getNativeUncategorizedByMonthAccount('/nonexistent/wealthfolio.db', '2026-07-01', '2026-09-01')).toEqual([]);
    expect(() => getNativeUncategorizedByMonthAccount('/nonexistent/wealthfolio.db', '2026-07-01', '2026-09-01', true)).toThrow(NativeDbUnreadableError);
    expect(getNativeSpendDailyTotals('/nonexistent/wealthfolio.db', '2026-07-01', '2026-09-01')).toEqual([]);
    expect(() => getNativeSpendDailyTotals('/nonexistent/wealthfolio.db', '2026-07-01', '2026-09-01', true)).toThrow(NativeDbUnreadableError);
  });

  it('getNativeMerchantRows, strict (the cash forecast), throws instead of answering "no rows" when it cannot look', () => {
    expect(getNativeMerchantRows('/nonexistent/wealthfolio.db', '2026-07-01', '2026-09-01')).toEqual([]);
    expect(() => getNativeMerchantRows('/nonexistent/wealthfolio.db', '2026-07-01', '2026-09-01', true)).toThrow(NativeDbUnreadableError);
    expect(() => getNativeMerchantRows('', '2026-07-01', '2026-09-01', true)).toThrow(NativeDbUnreadableError);
    const { path, cleanup } = makeTestDb();
    try {
      seed(path);
      expect(getNativeMerchantRows(path, '2026-07-01', '2026-09-01', true))
        .toContainEqual({ month: '2026-07', date: '2026-07-09', notes: 'CHIPOTLE 1234 · TRN-1', amount: 25.5, accountId: 'acct-cash' });
    } finally {
      cleanup();
    }
  });

  it('getNativeFeesInterestByMonth sums FEE everywhere plus INTEREST on cards only', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path);
      expect(getNativeFeesInterestByMonth(path, '2026-07-01', '2026-09-01'))
        .toContainEqual({ month: '2026-08', amount: 7.5 });
    } finally {
      cleanup();
    }
  });

  it('getNativeSpendDailyTotals buckets spending by Wealthfolio’s local day, categorized and not', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path);
      const rows = getNativeSpendDailyTotals(path, '2026-07-01', '2026-09-01');
      expect(rows).toContainEqual({ date: '2026-07-09', amount: 37.5 }); // 25.50 + 12 uncategorized
      expect(rows).toContainEqual({ date: '2026-08-04', amount: 5 }); // a cash fee
      expect(rows).toContainEqual({ date: '2026-08-06', amount: 2.5 }); // card interest
    } finally {
      cleanup();
    }
  });

  describe('getNativeValuationByMonth', () => {
    it('returns [] when no valuation table exists', () => {
      const { path, cleanup } = makeTestDb();
      try {
        expect(getNativeValuationByMonth(path, ['2026-07'])).toEqual([]);
      } finally {
        cleanup();
      }
    });

    it('reads month-end totals per account when the table exists', () => {
      const { path, cleanup } = makeTestDb();
      try {
        const db = new DatabaseSync(path);
        db.exec(`CREATE TABLE daily_account_valuation (account_id TEXT, valuation_date TEXT, total_value TEXT)`);
        db.exec(`INSERT INTO daily_account_valuation VALUES ('acct-cash', '2026-07-15', '3000')`);
        db.exec(`INSERT INTO daily_account_valuation VALUES ('acct-cash', '2026-07-31', '4200')`); // month-end wins
        db.exec(`INSERT INTO daily_account_valuation VALUES ('acct-card', '2026-07-31', '-500')`);
        db.exec(`INSERT INTO daily_account_valuation VALUES ('acct-cash', '2026-08-10', '4300')`);
        db.close();
        const rows = getNativeValuationByMonth(path, ['2026-07', '2026-08']);
        expect(rows).toContainEqual({ month: '2026-07', accountId: 'acct-cash', amount: 4200 });
        expect(rows).toContainEqual({ month: '2026-07', accountId: 'acct-card', amount: -500 });
        expect(rows).toContainEqual({ month: '2026-08', accountId: 'acct-cash', amount: 4300 });
      } finally {
        cleanup();
      }
    });
  });
});

describe('uncategorized rows exclude linked transfers', () => {
  it('never lists a row that belongs to a transfer group, whatever its type', () => {
    // The live 2026-09-02 ghost: a LINKED pair can hold a WITHDRAWAL-typed leg
    // (links are not type-pure), and the ROW query lacked the group exclusion
    // the TOTAL query has — so /categorize offered a paired Citi payment for
    // categorization while the tile counted nothing.
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes, source_group_id)
               VALUES ('linked-leg', '-1043', '2026-07-20', 'WITHDRAWAL', 'acct-cash', 'CITI CARD ONLINE PAYMENT ACH WEB · TRN-c1', 'wf-transfer-abc')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('really-unfiled', '-12', '2026-07-21', 'WITHDRAWAL', 'acct-cash', 'MYSTERY · TRN-9')`);
      db.close();
      const rows = getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01');
      expect(rows.map((r) => r.activityId)).toEqual(['really-unfiled']);
    } finally {
      cleanup();
    }
  });
});

import { getNativeIncomeCategories } from './sqlite-native.js';

describe('direction and income categories', () => {
  it('every uncategorized row says which way the money moved', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('out-1', '-12', '2026-07-21', 'WITHDRAWAL', 'acct-cash', 'MYSTERY · TRN-9')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('in-1', '999', '2026-07-22', 'DEPOSIT', 'acct-cash', 'SCHOOL GRANT CHECK · TRN-8')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes)
               VALUES ('in-cc', '14.42', '2026-07-23', 'CREDIT', 'acct-card', 'STATEMENT CREDIT · TRN-7')`);
      db.close();
      const rows = getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01');
      const byId = new Map(rows.map((r) => [r.activityId, r]));
      expect(byId.get('out-1')?.direction).toBe('out');
      expect(byId.get('in-1')?.direction).toBe('in');
      // Eligibility is the BUCKET question, not the sign question: the cash
      // deposit may file as income, the card credit (money in, but a
      // spending-bucket refund) may not.
      expect(byId.get('out-1')?.incomeEligible).toBe(false);
      expect(byId.get('in-1')?.incomeEligible).toBe(true);
      expect(byId.get('in-cc')?.direction).toBe('in');
      expect(byId.get('in-cc')?.incomeEligible).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('getNativeIncomeCategories reads the income taxonomy only, with parent names', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('inc-1', 'Salary & Wages', NULL, 'income_sources')`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('inc-2', 'Grants', 'inc-1', 'income_sources')`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('sp-1', 'Groceries', NULL)`);
      db.close();
      const cats = getNativeIncomeCategories(path);
      expect(cats.map((c) => c.name).sort()).toEqual(['Grants', 'Salary & Wages']);
      expect(cats.find((c) => c.name === 'Grants')?.parentName).toBe('Salary & Wages');
      expect(cats.some((c) => c.name === 'Groceries')).toBe(false);
    } finally {
      cleanup();
    }
  });
});

describe('getNativeDrillRows (v1.48)', () => {
  it('lists each spending transaction under its ROLLED-UP category, newest first', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('cat-shop', 'Shopping', NULL, 'spending_categories')`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('cat-cloth', 'Clothing', 'cat-shop', 'spending_categories')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('d1', '-40', '2026-09-02', 'WITHDRAWAL', 'acct-cash', 'ZARA 123 · TRN-1')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('d1', 'cat-cloth')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('d2', '-25', '2026-09-05', 'WITHDRAWAL', 'acct-card', 'TARGET · TRN-2')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id, source) VALUES ('d2', 'cat-shop', 'rule')`);
      db.close();
      const rows = getNativeDrillRows(path, '2026-09-01', '2026-10-01');
      expect(rows.map((r) => r.category)).toEqual(['Shopping', 'Shopping']);
      expect(rows[0]).toMatchObject({ date: '2026-09-05', notes: 'TARGET · TRN-2', amount: 25 });
      expect(rows[1]).toMatchObject({ date: '2026-09-02', notes: 'ZARA 123 · TRN-1', amount: 40, account: 'Spend' });
      // 1.61: what the cube needs to say who filed each row — the leaf
      // category, not the rolled-up one, and the assignment's source.
      expect(rows[0]).toMatchObject({
        activityId: 'd2', accountId: 'acct-card', categoryId: 'cat-shop', source: 'rule', activityType: 'WITHDRAWAL',
      });
      expect(rows[1]).toMatchObject({ activityId: 'd1', accountId: 'acct-cash', categoryId: 'cat-cloth', source: '' });
    } finally {
      cleanup();
    }
  });

  it('a pipe in a category or account name cannot shift the ids and source into the wrong fields', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO accounts (id, name, account_type) VALUES ('acct-pipe', 'Joe|s Visa', 'CREDIT_CARD')`);
      db.exec(`UPDATE app_settings SET setting_value = '["acct-cash","acct-card","acct-pipe"]' WHERE setting_key = 'spending.account_ids'`);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('cat-pipe', 'Food|Drink', NULL, 'spending_categories')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('p1', '-9', '2026-09-03', 'WITHDRAWAL', 'acct-pipe', 'CAFE | BAR · TRN-9')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id, source) VALUES ('p1', 'cat-pipe', 'rule')`);
      db.close();
      const rows = getNativeDrillRows(path, '2026-09-01', '2026-10-01');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category: 'Food|Drink', account: 'Joe|s Visa', activityId: 'p1', accountId: 'acct-pipe',
        categoryId: 'cat-pipe', source: 'rule', activityType: 'WITHDRAWAL', amount: 9, notes: 'CAFE | BAR · TRN-9',
      });
    } finally {
      cleanup();
    }
  });

  it('keeps a category name containing a pipe unchanged, so it matches the cube’s other readers', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES ('cat-pipe', 'Food|Drink', NULL, 'spending_categories')`);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id, notes) VALUES ('p1', '-9', '2026-09-03', 'WITHDRAWAL', 'acct-card', 'CAFE · TRN-9')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id, source) VALUES ('p1', 'cat-pipe', 'rule')`);
      db.close();
      const drill = getNativeDrillRows(path, '2026-09-01', '2026-10-01');
      const spend = getNativeSpendMatrix(path, '2026-09-01', '2026-10-01');
      expect(drill.map((r) => r.category)).toEqual(['Food|Drink']);
      expect(spend.map((r) => r.category)).toContain('Food|Drink');
    } finally {
      cleanup();
    }
  });
});

describe('uncategorized readers: only accounts Wealthfolio tracks for spending', () => {
  // Wealthfolio refuses a category on any activity outside its spending
  // accounts ("Activity account is not opted into spending tracking", live
  // 2026-10-10 on six Robinhood cashback deposits), and its own totals leave
  // those accounts out. So a needs-a-category row there could never be filed,
  // and counting it made the digest run ahead of Wealthfolio.
  const seed = (path: string, settings?: { enabled?: string | null; accountIds?: string | null }) => {
    const db = new DatabaseSync(path);
    db.exec(`
      INSERT INTO accounts (id, name, account_type) VALUES ('acct-untracked', 'Brokerage cash', 'CASH');
      INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('in-scope', '12.00', '2026-07-09T00:00:00Z', 'WITHDRAWAL', 'KROGER · TRN-1', 'acct-cash');
      INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES ('out-of-scope', '30.00', '2026-07-09T00:00:00Z', 'WITHDRAWAL', 'BROKERAGE FEE · TRN-2', 'acct-untracked');
    `);
    if (settings) {
      db.exec(`DELETE FROM app_settings;`);
      if (settings.enabled !== null && settings.enabled !== undefined) {
        db.prepare(`INSERT INTO app_settings VALUES ('spending.enabled', ?)`).run(settings.enabled);
      }
      if (settings.accountIds !== null && settings.accountIds !== undefined) {
        db.prepare(`INSERT INTO app_settings VALUES ('spending.account_ids', ?)`).run(settings.accountIds);
      }
    }
    db.close();
  };
  const withDb = (settings: Parameters<typeof seed>[1], fn: (path: string) => void) => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path, settings);
      fn(path);
    } finally {
      cleanup();
    }
  };

  it('leaves an untracked account out of the needs-a-category list', () => withDb(undefined, (path) => {
    expect(getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01').map((r) => r.activityId))
      .toEqual(['in-scope']);
  }));

  it('leaves it out of the count and total, so they still describe the list', () => withDb(undefined, (path) => {
    expect(getNativeUncategorizedSpendingTotal(path, '2026-07-01', '2026-08-01')).toEqual({ count: 1, total: 12 });
  }));

  it('leaves it out of the report cube, the merchant rows and the daily totals', () => withDb(undefined, (path) => {
    expect(getNativeUncategorizedByMonthAccount(path, '2026-07-01', '2026-08-01'))
      .toEqual([{ month: '2026-07', accountId: 'acct-cash', amount: 12 }]);
    expect(getNativeMerchantRows(path, '2026-07-01', '2026-08-01').map((r) => r.amount)).toEqual([12]);
    expect(getNativeSpendDailyTotals(path, '2026-07-01', '2026-08-01')).toEqual([{ date: '2026-07-09', amount: 12 }]);
  }));

  it('lists nothing while spending tracking is off, as Wealthfolio files nothing then', () => withDb(
    { enabled: 'false', accountIds: '["acct-cash","acct-untracked"]' },
    (path) => expect(getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01')).toEqual([]),
  ));

  it('reads absent settings the way Wealthfolio does: tracking off, no accounts', () => withDb(
    { enabled: null, accountIds: null },
    (path) => expect(getNativeUncategorizedSpendingTotal(path, '2026-07-01', '2026-08-01')).toEqual({ count: 0, total: 0 }),
  ));

  it('reads an unparsable account list as empty rather than failing the query', () => withDb(
    { enabled: 'true', accountIds: 'not json' },
    (path) => expect(getNativeUncategorizedSpending(path, '2026-07-01', '2026-08-01')).toEqual([]),
  ));
});

describe('uncategorized readers: a transfer waiting for its other half', () => {
  // Live 2026-10-10: a $691.29 Robinhood card payment. The card's half arrived
  // and the sync typed it as an in-transit TRANSFER_IN; PNC's half was still
  // pending ("ACH DEBIT ROBINHOOD CCB"), and pending rows are never paired, so
  // it sat in the needs-a-category list as a $691 purchase — nagging, counted
  // in the digest, one tap from being filed as spending.
  const seed = (path: string, half: { id?: string; account?: string; type?: string; amount?: string; date?: string; group?: string | null }) => {
    const db = new DatabaseSync(path);
    db.prepare(`INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('bank-half', '691.29', '2026-10-10T00:00:00+00:00', 'WITHDRAWAL', 'ACH DEBIT ROBINHOOD CCB · TRN-x · pending', 'acct-cash');
    db.prepare(`INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id, source_group_id) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(half.id ?? 'card-half', half.amount ?? '691.29', half.date ?? '2026-10-09T00:00:00+00:00', half.type ?? 'TRANSFER_IN',
        '↔️ In-transit transfer · PENDING Payment · TRN-y', half.account ?? 'acct-card', half.group ?? null);
    db.close();
  };
  const listed = (half: Parameters<typeof seed>[1]) => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path, half);
      return getNativeUncategorizedSpending(path, '2026-10-01', '2026-11-01').map((r) => r.activityId);
    } finally {
      cleanup();
    }
  };

  it('leaves out a charge whose other half already waits in another account as a transfer', () => {
    expect(listed({})).toEqual([]);
  });

  it('counts it in the totals and the report cube, as Wealthfolio does until the halves link (1.62)', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path, {});
      expect(getNativeUncategorizedSpendingTotal(path, '2026-10-01', '2026-11-01')).toEqual({ count: 1, total: 691.29 });
      expect(getNativeUncategorizedByMonthAccount(path, '2026-10-01', '2026-11-01')).toEqual([{ month: '2026-10', accountId: 'acct-cash', amount: 691.29 }]);
      expect(getNativeSpendDailyTotals(path, '2026-10-01', '2026-11-01')).toEqual([{ date: '2026-10-10', amount: 691.29 }]);
      expect(getNativeMerchantRows(path, '2026-10-01', '2026-11-01').map((r) => r.amount)).toEqual([691.29]);
    } finally {
      cleanup();
    }
  });

  it('still lists it when the amounts differ by a cent', () => {
    expect(listed({ amount: '691.28' })).toEqual(['bank-half']);
  });

  it('still lists it when the two are more than 5 days apart', () => {
    expect(listed({ date: '2026-10-04T00:00:00+00:00' })).toEqual(['bank-half']);
  });

  it('still lists it when the transfer is in the same account', () => {
    expect(listed({ account: 'acct-cash' })).toEqual(['bank-half']);
  });

  it('still lists it when that transfer is already linked to something else', () => {
    expect(listed({ group: 'grp-1' })).toEqual(['bank-half']);
  });

  it('still lists it when the transfer moves money the same way', () => {
    // Money out of PNC pairs with money INTO the card, never with another outflow.
    expect(listed({ type: 'TRANSFER_OUT' })).toEqual(['bank-half']);
  });
});

// ── Suggested budgets' reads (project 4, Task 8) ─────────────────────────
import { getNativeBudgetSpend, getNativeSpendingHistoryStart } from './sqlite-native.js';

describe('getNativeBudgetSpend / getNativeSpendingHistoryStart', () => {
  const seed = (path: string) => {
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO accounts (id, name, account_type) VALUES ('acct-untracked', 'Elsewhere', 'CASH')`);
    db.exec(`INSERT INTO taxonomy_categories (id, name, parent_id) VALUES ('cat-food', 'Food', NULL), ('cat-fun', 'Fun', 'cat-food'), ('cat-gro', 'Groceries', NULL)`);
    const add = (id: string, amount: string, date: string, account: string, category: string) => {
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('${id}', '${amount}', '${date}', 'WITHDRAWAL', '${account}')`);
      db.exec(`INSERT INTO activity_taxonomy_assignments (activity_id, category_id) VALUES ('${id}', '${category}')`);
    };
    add('own', '-50', '2026-08-03', 'acct-cash', 'cat-food');
    add('sub', '-100', '2026-08-04', 'acct-cash', 'cat-fun');
    add('gro', '-30', '2026-08-05', 'acct-card', 'cat-gro');
    add('else', '-999', '2026-08-06', 'acct-untracked', 'cat-gro');
    db.exec(`INSERT INTO accounts (id, name, account_type) VALUES ('acct-sec', 'Brokerage', 'SECURITIES')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('old-sec', '5', '2026-02-01', 'DEPOSIT', 'acct-sec')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('early', '5', '2026-01-02T00:00:00+00:00', 'DEPOSIT', 'acct-untracked')`);
    db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, account_id) VALUES ('first', '5', '2026-06-20T04:00:00+00:00', 'DEPOSIT', 'acct-card')`);
    db.close();
  };
  /** Wealthfolio's own excluded categories, as its settings store them (3.9+). */
  const exclude = (path: string, ids: string[]) => {
    const db = new DatabaseSync(path);
    db.prepare(`INSERT INTO app_settings VALUES ('spending.excluded_category_ids', ?)`).run(JSON.stringify(ids));
    db.close();
  };

  it('counts only the spending accounts, rolled up to the parent name', () => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path);
      const rows = getNativeBudgetSpend(path, '2026-07-01', '2026-10-01');
      expect(rows).toContainEqual({ month: '2026-08', category: 'Food', accountId: 'acct-cash', amount: 150 });
      expect(rows).toContainEqual({ month: '2026-08', category: 'Groceries', accountId: 'acct-card', amount: 30 });
      expect(rows.some((r) => r.accountId === 'acct-untracked')).toBe(false);
    } finally { cleanup(); }
  });

  it("drops a row whose OWN category is excluded, so an excluded subcategory never rolls into its parent", () => {
    const { path, cleanup } = makeTestDb();
    try {
      seed(path);
      exclude(path, ['cat-fun']);
      const rows = getNativeBudgetSpend(path, '2026-07-01', '2026-10-01');
      expect(rows).toContainEqual({ month: '2026-08', category: 'Food', accountId: 'acct-cash', amount: 50 });
    } finally { cleanup(); }
    // Excluding a parent drops its subcategories' rows too.
    const other = makeTestDb();
    try {
      seed(other.path);
      exclude(other.path, ['cat-food']);
      const parentGone = getNativeBudgetSpend(other.path, '2026-07-01', '2026-10-01');
      expect(parentGone.some((r) => r.category === 'Food')).toBe(false);
      expect(parentGone.some((r) => r.category === 'Groceries')).toBe(true);
    } finally { other.cleanup(); }
  });

  it('throws on a database it cannot read, and refuses malformed bounds, rather than answering "nothing spent"', () => {
    expect(() => getNativeBudgetSpend('/nope/wealthfolio.db', '2026-07-01', '2026-10-01')).toThrow(NativeDbUnreadableError);
    const { path, cleanup } = makeTestDb();
    const noise = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => getNativeBudgetSpend(path, "2026-07-01' OR 1=1 --", '2026-10-01')).toThrow(/malformed/);
    } finally { noise.mockRestore(); cleanup(); }
  });

  it('reads the earliest activity day on the spending accounts only — null with no activity — and throws when unreadable', () => {
    const { path, cleanup } = makeTestDb();
    try {
      expect(getNativeSpendingHistoryStart(path, ['acct-cash', 'acct-card'])).toBeNull();
      seed(path);
      expect(getNativeSpendingHistoryStart(path, ['acct-cash', 'acct-card'])).toBe('2026-06-20');
      expect(getNativeSpendingHistoryStart(path, ['acct-untracked'])).toBe('2026-01-02');
      // A securities account never supports spending (upstream account_supports_purpose): its older row does not move the start.
      expect(getNativeSpendingHistoryStart(path, ['acct-cash', 'acct-card', 'acct-sec'])).toBe('2026-06-20');
      expect(getNativeSpendingHistoryStart(path, [])).toBeNull();
    } finally { cleanup(); }
    expect(() => getNativeSpendingHistoryStart('/nope/wealthfolio.db', ['acct-cash'])).toThrow(NativeDbUnreadableError);
  });
});

describe('getNativeAccountBalances signs the effective type (1.64, R14)', () => {
  it('reads an overridden row by its override, as Wealthfolio and the app do', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO activities (id, amount, activity_date, activity_type, activity_type_override, account_id, notes)
               VALUES ('o1', '100', '2026-08-01', 'WITHDRAWAL', NULL,          'acct-card', 'Coffee · t1'),
                      ('o2', '42.40', '2026-08-02', 'WITHDRAWAL', 'TRANSFER_IN', 'acct-card', 'Autopay · t2'),
                      ('o3', '5', '2026-08-03', 'CREDIT', '', 'acct-card', 'Refund · t3')`);
      db.close();
      // −100 +42.40 (the override, not the raw WITHDRAWAL) +5 (a blank override is none)
      expect(getNativeAccountBalances(path).get('acct-card')).toBeCloseTo(-52.6, 2);
    } finally { cleanup(); }
  });
});

describe('nativeDbUris — a live read or none (1.64, B2)', () => {
  it('drops the immutable snapshot, which ignores the write-ahead log, when the read must be live', () => {
    expect(nativeDbUris('/mnt/wealthfolio.db')).toEqual([
      'file:/mnt/wealthfolio.db?mode=ro', 'file:/mnt/wealthfolio.db?mode=ro&readonly_shm=1', 'file:/mnt/wealthfolio.db?immutable=1',
    ]);
    expect(nativeDbUris('/mnt/wealthfolio.db', true)).toEqual([
      'file:/mnt/wealthfolio.db?mode=ro', 'file:/mnt/wealthfolio.db?mode=ro&readonly_shm=1',
    ]);
    expect(nativeDbUris('file:/x.db', true)).toEqual(['file:/x.db']);
  });
});

describe('getNativeAccountIds (#50: is this file the profile the API serves?)', () => {
  it('lists every account id, archived ones included', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`DELETE FROM accounts;
               INSERT INTO accounts (id, name, account_type, is_archived) VALUES ('wf-b', 'B', 'CASH', 1), ('wf-a', 'A', 'CREDIT_CARD', 0);`);
      db.close();
      expect(getNativeAccountIds(path)).toEqual(['wf-a', 'wf-b']);
    } finally {
      cleanup();
    }
  });

  it('is empty for a database with no accounts', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec('DELETE FROM accounts;');
      db.close();
      expect(getNativeAccountIds(path)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('throws, never "no accounts", when the file cannot be read', () => {
    expect(() => getNativeAccountIds('/nonexistent/wealthfolio.db')).toThrow(NativeDbUnreadableError);
  });
});

import { getNativeFeeReversalRows } from './sqlite-native.js';

describe('getNativeFeeReversalRows (#79)', () => {
  it('reads fee-worded rows on tracked cash and card accounts, with each taxonomy’s category', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`
        INSERT INTO accounts (id, name, account_type) VALUES ('acct-inv', 'Brokerage', 'SECURITIES'), ('acct-off', 'Untracked', 'CASH');
        INSERT INTO taxonomy_categories (id, name, parent_id, taxonomy_id) VALUES
          ('cat-fees', 'Bank Fees', NULL, 'spending_categories'), ('cat-inc', 'Refunds', NULL, 'income_sources');
        INSERT INTO activities (id, amount, activity_date, activity_type, notes, account_id, subtype, source_group_id) VALUES
          ('fee',    '35.00', '2026-11-09T12:00:00Z', 'WITHDRAWAL', 'OVERDRAFT FEE · TRN-1', 'acct-cash', NULL, NULL),
          ('refund', '35.00', '2026-11-10T12:00:00Z', 'CREDIT', 'OVERDRAFT FEE REFUND · TRN-2', 'acct-cash', 'REFUND', NULL),
          ('late',   '40.00', '2026-11-11T12:00:00Z', 'CREDIT', 'LATE CHARGE ADJUSTMENT · TRN-3', 'acct-card', 'REFUND', NULL),
          ('coffee', '5.00',  '2026-11-11T12:00:00Z', 'WITHDRAWAL', 'COFFEE SHOP · TRN-4', 'acct-cash', NULL, NULL),
          ('inv',    '20.00', '2026-11-11T12:00:00Z', 'DEPOSIT', 'ADVISORY FEE REFUND · TRN-5', 'acct-inv', NULL, NULL),
          ('off',    '9.00',  '2026-11-11T12:00:00Z', 'WITHDRAWAL', 'ATM FEE · TRN-6', 'acct-off', NULL, NULL),
          ('linked', '3.00',  '2026-11-11T12:00:00Z', 'TRANSFER_OUT', 'TRANSFER FEE · TRN-7', 'acct-cash', NULL, 'g-1'),
          ('split',  '3.00',  '2026-11-11T12:00:00Z', 'WITHDRAWAL', 'ATM FEE · TRN-8', 'acct-cash', NULL, NULL),
          ('old',    '3.00',  '2026-07-01T12:00:00Z', 'WITHDRAWAL', 'ATM FEE · TRN-9', 'acct-cash', NULL, NULL);
        INSERT INTO activity_taxonomy_assignments (activity_id, category_id, taxonomy_id, source) VALUES
          ('fee', 'cat-fees', 'spending_categories', 'manual'),
          ('refund', 'cat-inc', 'income_sources', 'manual');
        INSERT INTO spending_activity_splits (id, activity_id, taxonomy_id, category_id, amount, sort_order) VALUES ('s1', 'split', 'spending_categories', 'cat-fees', '3.00', 0);
      `);
      db.close();
      expect(getNativeFeeReversalRows(path, '2026-08-20', '2026-11-19')).toEqual([
        {
          activityId: 'fee', wfAccountId: 'acct-cash', accountName: 'Spend', notes: 'OVERDRAFT FEE · TRN-1', description: 'OVERDRAFT FEE',
          amountCents: 3500, date: '2026-11-09', direction: 'out', activityType: 'WITHDRAWAL', subtype: null,
          spending: { categoryId: 'cat-fees', categoryName: 'Bank Fees' }, income: null,
        },
        {
          activityId: 'refund', wfAccountId: 'acct-cash', accountName: 'Spend', notes: 'OVERDRAFT FEE REFUND · TRN-2', description: 'OVERDRAFT FEE REFUND',
          amountCents: 3500, date: '2026-11-10', direction: 'in', activityType: 'CREDIT', subtype: 'REFUND',
          spending: null, income: { categoryId: 'cat-inc', categoryName: 'Refunds' },
        },
        {
          activityId: 'late', wfAccountId: 'acct-card', accountName: 'Card', notes: 'LATE CHARGE ADJUSTMENT · TRN-3', description: 'LATE CHARGE ADJUSTMENT',
          amountCents: 4000, date: '2026-11-11', direction: 'in', activityType: 'CREDIT', subtype: 'REFUND', spending: null, income: null,
        },
      ]);
    } finally {
      cleanup();
    }
  });

  it('reads nothing without a database', () => {
    expect(getNativeFeeReversalRows('/nonexistent/wealthfolio.db', '2026-08-20', '2026-11-19')).toEqual([]);
  });
});

describe('getNativeActivitySplits (#96)', () => {
  it("reads one activity's split lines in their order, in cents", () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec(`INSERT INTO spending_activity_splits (id, activity_id, taxonomy_id, category_id, amount, sort_order) VALUES
        ('s2', 'act-1', 'spending_categories', 'cat-hea', '31.79', 1),
        ('s1', 'act-1', 'spending_categories', 'cat-clo', '55.62', 0),
        ('s3', 'act-2', 'spending_categories', 'cat-clo', '9.99', 0);`);
      db.close();
      expect(getNativeActivitySplits(path, 'act-1')).toEqual([
        { taxonomyId: 'spending_categories', categoryId: 'cat-clo', cents: 5562 },
        { taxonomyId: 'spending_categories', categoryId: 'cat-hea', cents: 3179 },
      ]);
      expect(getNativeActivitySplits(path, "x' OR '1'='1")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('reads none from a database before split lines, and null without a database', () => {
    const { path, cleanup } = makeTestDb();
    try {
      const db = new DatabaseSync(path);
      db.exec('DROP TABLE spending_activity_splits;');
      db.close();
      expect(getNativeActivitySplits(path, 'act-1')).toEqual([]);
      expect(getNativeActivitySplits('/nope/wealthfolio.db', 'act-1')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('reads live or not at all: a snapshot that ignores the write-ahead log is never used (#96)', () => {
    // A WAL database in a read-only folder has no -shm to attach: the live opens fail, the immutable snapshot would still answer.
    const dir = mkdtempSync(join(tmpdir(), 'sfin-sqlite-live-'));
    const path = join(dir, 'wealthfolio.db');
    try {
      const db = new DatabaseSync(path);
      db.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE spending_activity_splits (id TEXT, activity_id TEXT, taxonomy_id TEXT, category_id TEXT, amount TEXT, sort_order INTEGER);
        INSERT INTO spending_activity_splits VALUES ('s1', 'act-1', 'spending_categories', 'cat-clo', '55.62', 0);`);
      db.close();
      chmodSync(dir, 0o555);
      expect(getNativeActivitySplits(path, 'act-1')).toBeNull();
    } finally {
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
