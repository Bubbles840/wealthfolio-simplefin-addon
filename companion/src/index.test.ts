import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { maskUrl, publishLiveReports, validateStartupEnv, startupWarnings, runCompanionSync, resolvePassword, sendDailyTelegramReport, sendWeeklyTelegramReport, sendMonthlyTelegramReport, previousYearMonth, sendImportNotice, readBudgetSnapshot, composeDailyDigestMessage, composeDailyDigest, composeWeeklyReportMessage, composeMonthlyWrapUpMessage, runCompanionSyncExclusive, markNotTransferExclusive, FIX_SYNC_RUNNING, syncStatus, wealthfolioDbPath, verifyProfileDatabase, createWealthfolioClient, resetProfileDbPinForTest, profileDbFile, buildTelegramCommandHandler, applyTelegramDismissal, undoTelegramDismissal, formatDismissedReply, buildTelegramListenerDeps, buildCategorizeController, buildCategorizeDeps, rememberImportScope, sendUnmappedAccountsNotice, updateCheckDeps, buildAskSessions, cubeBuildDeps, haIoFor, signInWealthfolio, wealthfolioSession } from './index.js';
import { findingHandle } from '../../shared/findings.js';
import { whyRunHandle } from './why-menu.js';
import { formatHelpReply, parseCommand } from '../../shared/telegram-commands.js';
import { SIMPLEFIN_SYNC_VERSION } from '../../shared/version.js';
import { runSyncCore } from '../../shared/sync-core.js';
import { getNativeUncategorizedByMonthAccount, getNativeSpendDailyTotals, getNativeWealthfolioSpending, getNativeWealthfolioSpendingBetween, getNativeWealthfolioBudgets, getNativeWealthfolioTopSpending, getNativeUncategorizedSpending, getNativeCategorizedSpending, getNativeSpendingCategories, getNativeTxSearchRows, getNativeBudgetSpend, getNativeSpendingHistoryStart } from './sqlite-native.js';
import { getNativeAuditSettings } from './sqlite-audit.js';
import { ingestAmazonMail } from './amazon-mail.js';
import { AMAZON_ITEMS_EXPIRED } from './amazon-items-menu.js';
import { rewriteCardBookkeeping } from './card-bookkeeping-rewrite.js';
import { fileCardOpeningDebts } from './opening-balance-category.js';
import { runDateRepair } from './date-repair.js';
import { fileSyncBookkeeping } from './bookkeeping-category.js';
import { ingestVenmoMail } from './venmo-mail.js';
import { getNativePastFilings } from './sqlite-guess.js';
import { AMAZON_MAIL_STATUS_SECRET_KEY, AMAZON_MAIL_SAMPLES_SECRET_KEY, UNCATEGORIZED_STATUS_SECRET_KEY, VENMO_MAIL_SAMPLES_SECRET_KEY } from '../../shared/status-keys.js';
import { CATEGORIZE_ENTRY_CALLBACK, escapeMarkdown } from '../../shared/telegram.js';
import { categoryFiledChange, paybackFiledChange, stampChange, transactionRemovedChange } from '../../shared/change-entries.js';
import { PAYBACK_UPDATE_ADDON } from '../../shared/payback-copy.js';
import { changesData } from './changes-menu.js';
import { existsSync } from 'fs';
import type { SyncResult } from '../../shared/sync-core.js';
import { AUDIT_SNAPSHOT_SECRET_KEY, buildAuditSnapshot } from '../../shared/audit-snapshot.js';
import { explainBalances } from '../../shared/audit-balance.js';
import { explainHeadline } from '../../shared/audit-headline.js';
import { healthIssues } from '../../shared/audit-health.js';


/**
 * A dismissal timestamp comfortably inside the 60-day pruning window.
 *
 * Relative to the clock — a literal date is a time bomb — and computed in a
 * `beforeEach`, never at import: the code under test prunes against the clock
 * of the TEST, and an import-time value is a different clock's (it broke with
 * the system date moved). It is still ONE value for the whole test, because
 * several tests compare the fixture's timestamp against the value that comes
 * back: evaluating `Date.now()` separately on each side passes on a fast
 * machine and fails by one millisecond on a slow one.
 */
let RECENT_DISMISSAL = '';
beforeEach(() => {
  RECENT_DISMISSAL = new Date(Date.now() - 10 * 86_400_000).toISOString();
});

/** A promise plus its resolve/reject, for tests that need to control exactly
 *  when an in-flight async operation settles. */
function createDeferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const FAKE_SYNC_RESULT: SyncResult = {
  imported: 0, skipped: 0, errors: [], stuckTransferAlerts: [],
  importedTransactions: [], largeTransactionAlerts: [], balanceDriftAlerts: [],
  prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
};

vi.mock('../../shared/sync-core.js', async (importOriginal) => ({
  // The real module's parsers (descriptionFromComment etc.) stay real; only the
  // sync engine itself is faked.
  ...(await importOriginal<object>()),
  runSyncCore: vi.fn(async () => ({ imported: 2, skipped: 1, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], importedTransactions: [], largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [] })),
}));

vi.mock('./wealthfolio.js', () => {
  return {
    WealthfolioClient: vi.fn().mockImplementation(function (this: any) {
      this.login = vi.fn(async () => {});
      // #50: opens the profile before the sync reads its database; a no-op here.
      this.ensureProfile = vi.fn(async () => {});
      this.getAddonSecret = vi.fn(async (_addon: string, key: string) => {
        if (key === 'simplefin_access_url') return 'https://user:pass@bridge.simplefin.org/simplefin';
        return null;
      });
      this.setAddonSecret = vi.fn(async () => {});
      // The report-cube publish reads account types through this; the real
      // client always has it, so a missing stub is a mock gap that would make
      // the guarded publish silently skip in every test here.
      this.getAccounts = vi.fn(async () => []);
    }),
  };
});

vi.mock('./sqlite-native.js', () => ({
  getNativeUncategorizedSpending: vi.fn(() => []),
  // #50's database check; createWealthfolioClient's verify reads it.
  getNativeAccountIds: vi.fn(() => []),
  getNativeRuleCategorizedAmazonRows: vi.fn(() => []),
  getNativeActivitySplits: vi.fn(() => []),
  // v1.48 drill-down reader — bound by cubeBuildDeps, so it must exist here.
  getNativeDrillRows: vi.fn(() => []),
  // The categorized mirror: read by both menus' Undo before it un-files
  // anything, and by /recategorize's list. Must be listed here for the same
  // reason as the categories reader below — index.ts imports it.
  getNativeCategorizedSpending: vi.fn(() => []),
  // Read by the /categorize menu's category picker and by /newrule's resolver.
  // Present in this factory even though most tests never touch it: vi.mock
  // replaces the WHOLE module, so an export index.ts imports but the factory
  // omits fails at import time and takes every test in this file with it.
  getNativeSpendingCategories: vi.fn(() => []),
  countRulePatternMatches: vi.fn(() => ({ total: 0, spending: 0 })),
  getNativeSubcategorySpending: vi.fn(() => []),
  getNativeCategoryCatalog: vi.fn(() => ([
    { name: 'Transportation', parent: null, icon: 'Car', color: '#24837B', hasBudget: true, hasSpend: false },
    { name: 'Personal Care', parent: null, icon: 'Sparkles', color: '#B0552E', hasBudget: false, hasSpend: false },
  ])),
  getNativeWealthfolioSpending: vi.fn(() => ({ Groceries: 200, Dining: 550 })),
  // Week-scoped spend: a subset of the month totals above.
  getNativeWealthfolioSpendingBetween: vi.fn(() => ({ Groceries: 50, Dining: 100 })),
  getNativeWealthfolioBudgets: vi.fn(() => ({ Groceries: 800, Dining: 500 })),
  // The week's biggest individual spends, display-ready (the reader strips the
  // stored note's tx id, pending marker and in-transit prefix).
  // Default: nothing unfiled, so the many digest tests that predate this
  // reader keep asserting the totals they always did.
  getNativeUncategorizedSpendingTotal: vi.fn(() => ({ count: 0, total: 0 })),
  getNativeWealthfolioTopSpending: vi.fn(() => ([
    { amount: 412.37, description: 'WHOLE FOODS MKT', categoryName: 'Dining' },
    { amount: 95.5, description: 'SQ *BLUE BOTTLE', categoryName: 'Dining' },
    { amount: 63, description: 'COSTCO GAS · PUMP 4', categoryName: 'Groceries' },
  ])),
  // Report-cube readers. Present because index.ts imports them (a factory
  // missing an imported export fails every test in this file); empty results
  // are the "quiet database" every unrelated test wants.
  getNativeSpendMatrix: vi.fn(() => []),
  // Suggested budgets' readers (project 4): bound by budgetsMenuDeps in index.ts.
  getNativeBudgetSpend: vi.fn(() => []),
  getNativeSpendingHistoryStart: vi.fn(() => null),
  getNativeIncomeByMonthAccount: vi.fn(() => []),
  getNativeUncategorizedByMonthAccount: vi.fn(() => []),
  getNativeMerchantRows: vi.fn(() => []),
  getNativeFeesInterestByMonth: vi.fn(() => []),
  getNativeSpendDailyTotals: vi.fn(() => []),
  getNativeValuationByMonth: vi.fn(() => []),
  getNativeIncomeCategories: vi.fn(() => []),
  // "Why is this here?" (1.61): tx-story-host.ts's readers.
  getNativeTxDetails: vi.fn(() => ({ accountType: '', assignments: [] })),
  getNativeTxPartner: vi.fn(() => null),
  getNativeTxSearchRows: vi.fn(() => []),
  NativeDbUnreadableError: class NativeDbUnreadableError extends Error {},
}));

// The audits' strict readers (2c): mocked as a module, because sqlite-audit.ts
// reads its separator from the sqlite-native mock above at import time. An
// empty ledger is the "quiet database" every unrelated sync test wants.
vi.mock('./sqlite-audit.js', () => ({
  getNativeAuditLedger: vi.fn(() => ({ accounts: [], rows: [] })),
  getNativeHeadlineRows: vi.fn(() => []),
  getNativeAuditSettings: vi.fn(() => ({ timezone: null, excludedCategoryIds: [], categoryParents: {} })),
}));

// Wrapped, not replaced: the real filing and rewrite still run, and a test can read their order and arguments.
vi.mock('./card-bookkeeping-rewrite.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./card-bookkeeping-rewrite.js')>();
  return { ...actual, rewriteCardBookkeeping: vi.fn(actual.rewriteCardBookkeeping) };
});
vi.mock('./opening-balance-category.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./opening-balance-category.js')>();
  return { ...actual, fileCardOpeningDebts: vi.fn(actual.fileCardOpeningDebts) };
});
vi.mock('./date-repair.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./date-repair.js')>();
  return { ...actual, runDateRepair: vi.fn(actual.runDateRepair) };
});
vi.mock('./bookkeeping-category.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bookkeeping-category.js')>();
  return { ...actual, fileSyncBookkeeping: vi.fn(actual.fileSyncBookkeeping) };
});

vi.mock('./amazon-mail.js', async (importOriginal) => ({
  // Real `amazonMailConfigured`, `htmlToText`, etc. stay real; only the two
  // functions that would otherwise try a real IMAP connection are faked.
  ...(await importOriginal<object>()),
  createImapSource: vi.fn(async () => ({ close: vi.fn(async () => {}) })),
  ingestAmazonMail: vi.fn(async () => ({
    scanned: 0, added: 0, unparsed: 0, ignored: 0, pruned: 0, newLabels: [], unparsedSenders: {}, cancelled: 0, samples: [],
  })),
}));

// Guessed categories' strict reader (3): mocked as a module for the same reason
// as sqlite-audit.js — it reads its separator from the sqlite-native mock.
vi.mock('./sqlite-guess.js', () => ({
  getNativePastFilings: vi.fn(() => []),
}));

// Venmo's ingest (3) reads the same faked mailbox: a quiet result by default,
// so every Amazon test above keeps exactly the mailbox it had.
vi.mock('./venmo-mail.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ingestVenmoMail: vi.fn(async () => ({ scanned: 0, added: 0, ignored: 0, unparsed: 0, pruned: 0, samples: [] })),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn(() => true) };
});

describe('maskUrl', () => {
  it('replaces user:pass segment with ***', () => {
    expect(maskUrl('https://user:pass@bridge.simplefin.org/path')).toBe(
      'https://***@bridge.simplefin.org/path',
    );
  });

  it('is a no-op when there are no credentials in the URL', () => {
    const plain = 'https://bridge.simplefin.org/path';
    expect(maskUrl(plain)).toBe(plain);
  });
});

describe('startupWarnings', () => {
  it('names a password file that does not exist, instead of letting it fail as a bad login', () => {
    const warnings = startupWarnings({ WEALTHFOLIO_PASSWORD_FILE: '/run/secrets/wf', TZ: 'America/New_York' }, () => false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/run/secrets/wf');
  });

  it('stays quiet about the file when another credential is set, or the file exists', () => {
    expect(startupWarnings({ WEALTHFOLIO_PASSWORD_FILE: '/x', WEALTHFOLIO_PASSWORD: 'p', TZ: 'UTC' }, () => false)).toEqual([]);
    expect(startupWarnings({ WEALTHFOLIO_PASSWORD_FILE: '/x', TZ: 'UTC' }, () => true)).toEqual([]);
  });

  it('warns when TZ is unset, because every schedule then runs on UTC', () => {
    const warnings = startupWarnings({ WEALTHFOLIO_PASSWORD: 'p' }, () => true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/TZ is not set/);
  });
});

const PROFILE = '22222222-2222-4222-8222-222222222222';

describe('WEALTHFOLIO_PROFILE_ID (#50)', () => {
  afterEach(() => {
    delete process.env.WEALTHFOLIO_PROFILE_ID;
  });

  it('refuses a value that is not a profile ID at startup, before it reaches a path or a request', () => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    for (const bad of ['../../etc/passwd', 'Business', `${PROFILE}/..`, '22222222-2222-4222-8222-22222222222']) {
      process.env.WEALTHFOLIO_PROFILE_ID = bad;
      expect(() => validateStartupEnv()).toThrow('WEALTHFOLIO_PROFILE_ID');
    }
    process.env.WEALTHFOLIO_PROFILE_ID = ` ${PROFILE.toUpperCase()} `;
    expect(() => validateStartupEnv()).not.toThrow();
  });

  it("reads the profile's own database file when it exists, else WEALTHFOLIO_DB_PATH", () => {
    const env = { WEALTHFOLIO_DB_PATH: '/mnt/wealthfolio/wealthfolio.db', WEALTHFOLIO_PROFILE_ID: PROFILE.toUpperCase() };
    const own = `/mnt/wealthfolio/profiles/${PROFILE}/app.db`;
    expect(wealthfolioDbPath(env, (p) => p === own)).toBe(own);
    expect(wealthfolioDbPath(env, () => false)).toBe('/mnt/wealthfolio/wealthfolio.db');
    expect(wealthfolioDbPath({ WEALTHFOLIO_DB_PATH: '/mnt/wealthfolio/wealthfolio.db' }, () => true)).toBe('/mnt/wealthfolio/wealthfolio.db');
  });

  describe('profileDbFile: the file the check decides on, knowing whether the profile is the original', () => {
    const configured = '/mnt/wealthfolio/wealthfolio.db';
    const own = `/mnt/wealthfolio/profiles/${PROFILE}/app.db`;
    const registry = '/mnt/wealthfolio/profiles.json';

    it('the original profile keeps WEALTHFOLIO_DB_PATH', () => {
      expect(profileDbFile(configured, PROFILE, true, () => true)).toBe(configured);
    });

    it('another profile reads its own file', () => {
      expect(profileDbFile(configured, PROFILE, false, (p) => p === own || p === registry)).toBe(own);
    });

    it("beside profiles.json, a profile whose folder is missing gets its missing file, never the original's", () => {
      expect(profileDbFile(configured, PROFILE, false, (p) => p === registry || p === configured)).toBe(own);
    });

    it("a path pointed straight at the profile's file (no profiles.json beside it) stands", () => {
      expect(profileDbFile('/mnt/business/app.db', PROFILE, false, (p) => p === '/mnt/business/app.db')).toBe('/mnt/business/app.db');
    });
  });

  it('never builds a path from an ID that is not a UUID', () => {
    const seen: string[] = [];
    expect(wealthfolioDbPath({ WEALTHFOLIO_DB_PATH: '/mnt/w/w.db', WEALTHFOLIO_PROFILE_ID: '../../x' }, (p) => { seen.push(p); return true; })).toBe('/mnt/w/w.db');
    expect(seen).toEqual([]);
  });

  describe('verifyProfileDatabase', () => {
    const deps = (ids: string[] | Error, exists = true) => ({
      dbPath: '/mnt/w/profiles/x/app.db',
      exists: () => exists,
      readIds: () => { if (ids instanceof Error) throw ids; return ids; },
    });

    it('passes when every account the API lists is in the file', () => {
      expect(() => verifyProfileDatabase([{ id: 'a' }, { id: 'b' }], deps(['a', 'b', 'c']))).not.toThrow();
    });

    it("refuses when an account is missing from the file, naming the file and the fix", () => {
      expect(() => verifyProfileDatabase([{ id: 'a' }, { id: 'z' }], deps(['a', 'b']))).toThrow(
        /\/mnt\/w\/profiles\/x\/app\.db.*1 of its 2 accounts.*profiles\.json/,
      );
    });

    it('refuses an empty profile read against a file that has accounts', () => {
      expect(() => verifyProfileDatabase([], deps(['a']))).toThrow(/has no accounts/);
      expect(() => verifyProfileDatabase([], deps([]))).not.toThrow();
    });

    it('refuses a missing or unreadable file: a check that cannot run is not a pass', () => {
      expect(() => verifyProfileDatabase([{ id: 'a' }], deps([], false))).toThrow(/No database file at \/mnt\/w\/profiles\/x\/app\.db/);
      expect(() => verifyProfileDatabase([], deps([], false))).toThrow(/No database file/);
      expect(() => verifyProfileDatabase([{ id: 'a' }], deps(new Error('locked')))).toThrow('locked');
    });
  });

  it('pins the file its check proved, so a vanished profile folder never hands readers another file', async () => {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const { existsSync: exists } = await import('fs');
    const { getNativeAccountIds } = await import('./sqlite-native.js');
    resetProfileDbPinForTest();
    process.env.WEALTHFOLIO_DB_PATH = '/mnt/wealthfolio/wealthfolio.db';
    process.env.WEALTHFOLIO_PROFILE_ID = PROFILE;
    const own = `/mnt/wealthfolio/profiles/${PROFILE}/app.db`;
    vi.mocked(exists).mockImplementation((p) => p === own);
    vi.mocked(getNativeAccountIds).mockReturnValue(['acc-1']);
    try {
      createWealthfolioClient('http://wf');
      const opts = vi.mocked(WealthfolioClient).mock.calls.at(-1)![1] as { verify: (a: Array<{ id: string }>, p: { legacy: boolean }) => void };
      opts.verify([{ id: 'acc-1' }], { legacy: false });
      expect(vi.mocked(getNativeAccountIds)).toHaveBeenLastCalledWith(own);
      vi.mocked(exists).mockImplementation(() => false);
      expect(wealthfolioDbPath()).toBe(own);
    } finally {
      vi.mocked(exists).mockImplementation(() => true);
      vi.mocked(getNativeAccountIds).mockReturnValue([]);
      delete process.env.WEALTHFOLIO_DB_PATH;
      resetProfileDbPinForTest();
    }
  });

  it('builds every client with the profile and its check when the ID is set, and plainly otherwise', async () => {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient).mockClear();
    createWealthfolioClient('http://wf');
    expect(vi.mocked(WealthfolioClient).mock.calls.at(-1)).toEqual(['http://wf', undefined]);
    process.env.WEALTHFOLIO_PROFILE_ID = PROFILE.toUpperCase();
    createWealthfolioClient('http://wf');
    expect(vi.mocked(WealthfolioClient).mock.calls.at(-1)).toEqual(['http://wf', { id: PROFILE, verify: expect.any(Function), log: expect.any(Function) }]);
  });
});

describe('validateStartupEnv', () => {
  beforeEach(() => {
    delete process.env.WEALTHFOLIO_API_URL;
    delete process.env.WEALTHFOLIO_PASSWORD;
    delete process.env.WEALTHFOLIO_PASSWORD_FILE;
    delete process.env.WEALTHFOLIO_API_KEY;
  });

  it('throws when WEALTHFOLIO_API_URL is missing', () => {
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    expect(() => validateStartupEnv()).toThrow('WEALTHFOLIO_API_URL');
  });

  it('throws when no password or API key is set', () => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    expect(() => validateStartupEnv()).toThrow('WEALTHFOLIO_PASSWORD');
  });

  it('requires only the Wealthfolio URL and password', () => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    expect(() => validateStartupEnv()).not.toThrow();
  });

  it('passes when WEALTHFOLIO_API_KEY is provided', () => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_API_KEY = 'key';
    expect(() => validateStartupEnv()).not.toThrow();
  });
});

describe('runCompanionSync', () => {
  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    vi.mocked(runSyncCore).mockClear();
  });

  it('calls runSyncCore using REST host and store adapters', async () => {
    await runCompanionSync();
    expect(runSyncCore).toHaveBeenCalledTimes(1);
  });

  it('with a profile, opens it before it reads the database path; without one, does not (#50)', async () => {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    await runCompanionSync();
    expect((vi.mocked(WealthfolioClient).mock.results.at(-1)!.value as any).ensureProfile).not.toHaveBeenCalled();
    process.env.WEALTHFOLIO_PROFILE_ID = '22222222-2222-4222-8222-222222222222';
    try {
      await runCompanionSync();
      const client = vi.mocked(WealthfolioClient).mock.results.at(-1)!.value as any;
      expect(client.ensureProfile).toHaveBeenCalledTimes(1);
      expect(client.ensureProfile.mock.invocationCallOrder[0]).toBeLessThan(client.getAddonSecret.mock.invocationCallOrder[0]);
    } finally {
      delete process.env.WEALTHFOLIO_PROFILE_ID;
    }
  });

  it('records a returned run for the status page, with its counts (#51)', async () => {
    await runCompanionSync();
    expect(syncStatus.snapshot()).toMatchObject({ running: false, lastRun: { outcome: 'synced', imported: 2, skipped: 1, error: null } });
  });

  it('records a run that throws before reaching Wealthfolio as failed, and still throws (#51)', async () => {
    delete process.env.WEALTHFOLIO_API_URL;
    await expect(runCompanionSync()).rejects.toThrow('Missing WEALTHFOLIO_API_URL');
    expect(syncStatus.snapshot()).toMatchObject({ running: false, lastRun: { outcome: 'failed', error: 'Missing WEALTHFOLIO_API_URL' } });
  });

  it('records a missing access URL as not-configured, not as a sync (#51)', async () => {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const usual = vi.mocked(WealthfolioClient).getMockImplementation()!;
    vi.mocked(WealthfolioClient).mockImplementationOnce(function (this: any, ...args: any[]) {
      (usual as any).apply(this, args);
      this.getAddonSecret = vi.fn(async () => null);
    } as any);
    await runCompanionSync();
    expect(syncStatus.snapshot().lastRun).toMatchObject({ outcome: 'not-configured', imported: 0, skipped: 0 });
  });

  it('runs the card bookkeeping rewrite BEFORE the opening-debt filing, marking through the card_bookkeeping_rewrite secret', async () => {
    vi.mocked(rewriteCardBookkeeping).mockClear();
    vi.mocked(fileCardOpeningDebts).mockClear();
    await runCompanionSync();
    expect(rewriteCardBookkeeping).toHaveBeenCalledTimes(1);
    expect(fileCardOpeningDebts).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rewriteCardBookkeeping).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fileCardOpeningDebts).mock.invocationCallOrder[0]);
    const deps = vi.mocked(rewriteCardBookkeeping).mock.calls[0][0];
    await deps.marker.get();
    await deps.marker.set('2026-10-14T15:00:00.000Z');
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = vi.mocked(WealthfolioClient).mock.results.at(-1)!.value as any;
    expect(client.getAddonSecret).toHaveBeenCalledWith('simplefin-sync', 'card_bookkeeping_rewrite');
    expect(client.setAddonSecret).toHaveBeenCalledWith('simplefin-sync', 'card_bookkeeping_rewrite', '2026-10-14T15:00:00.000Z');
  });

  it('runs the post-sync passes in the merged 1.62 order: sync, date repair, card rewrite, opening-debt filing, bookkeeping pass', async () => {
    for (const f of [runDateRepair, rewriteCardBookkeeping, fileCardOpeningDebts, fileSyncBookkeeping]) vi.mocked(f).mockClear();
    await runCompanionSync();
    const order = [runSyncCore, runDateRepair, rewriteCardBookkeeping, fileCardOpeningDebts, fileSyncBookkeeping]
      .map((f) => vi.mocked(f).mock.invocationCallOrder.at(-1)!);
    expect(order.every((n) => typeof n === 'number')).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("hands the card rewrite the bookkeeping pass's remembered category (sync_bookkeeping_filed); none or corrupt is null", async () => {
    vi.mocked(rewriteCardBookkeeping).mockClear();
    await runCompanionSync();
    const deps = vi.mocked(rewriteCardBookkeeping).mock.calls[0][0];
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = vi.mocked(WealthfolioClient).mock.results.at(-1)!.value as any;
    let filed: string | null = JSON.stringify({ categoryId: 'c-w3', ids: ['a1'] });
    client.getAddonSecret.mockImplementation(async (_addon: string, key: string) => (key === 'sync_bookkeeping_filed' ? filed : null));
    expect(await deps.rememberedBookkeepingCategory?.()).toBe('c-w3');
    expect(client.getAddonSecret).toHaveBeenCalledWith('simplefin-sync', 'sync_bookkeeping_filed');
    filed = null;
    expect(await deps.rememberedBookkeepingCategory?.()).toBeNull();
    filed = '{not json';
    expect(await deps.rememberedBookkeepingCategory?.()).toBeNull();
  });

  it('publishes the learned transfer names before the sync types anything (1.64, A4)', async () => {
    const { getNativeAuditLedger } = await import('./sqlite-audit.js');
    const leg = (id: string, accountId: string, type: string, notes: string) => ({
      id, accountId, date: new Date().toISOString().slice(0, 10), currency: 'USD', rawType: type, type, status: 'POSTED',
      absCents: 60000, group: 'g1', assetId: '', external: false, phantomCash: false, notes,
    });
    vi.mocked(getNativeAuditLedger).mockReturnValueOnce({
      accounts: [{ id: 'wf-sav', name: 'Savings', type: 'CASH', archived: false }, { id: 'wf-spend', name: 'Spend', type: 'CASH', archived: false }],
      rows: [leg('r1', 'wf-sav', 'TRANSFER_OUT', 'Withdrawal to PNC Bank XXXXXX0000 · TRN-1'),
        leg('r2', 'wf-spend', 'TRANSFER_IN', 'RT08C248B2E7C8B TRANSFER CAPITAL ONE ACH WEB PAYMENT · TRN-2')],
    });
    await runCompanionSync();
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = vi.mocked(WealthfolioClient).mock.results.at(-1)!.value as any;
    const call = client.setAddonSecret.mock.calls.findIndex((c: string[]) => c[1] === 'transfer_names');
    expect(call).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(client.setAddonSecret.mock.calls[call][2]).names).toEqual([
      { accountId: 'wf-sav', direction: 'out', signature: 'withdrawal to pnc bank' },
      { accountId: 'wf-spend', direction: 'in', signature: 'transfer capital one ach web payment' },
    ]);
    expect(client.setAddonSecret.mock.invocationCallOrder[call]).toBeLessThan(vi.mocked(runSyncCore).mock.invocationCallOrder[0]);
  });

  it('derives force from MIN_SYNC_INTERVAL_HOURS when called with no options, so the cron tick is unchanged', async () => {
    delete process.env.MIN_SYNC_INTERVAL_HOURS;
    await runCompanionSync();
    expect(vi.mocked(runSyncCore).mock.calls[0][2]).toMatchObject({ force: false });

    vi.mocked(runSyncCore).mockClear();
    process.env.MIN_SYNC_INTERVAL_HOURS = '0';
    try {
      await runCompanionSync();
      expect(vi.mocked(runSyncCore).mock.calls[0][2]).toMatchObject({ force: true });
    } finally {
      delete process.env.MIN_SYNC_INTERVAL_HOURS;
    }
  });

  it('forces the run when asked, whatever the interval says — an explicitly requested sync is never refused', async () => {
    process.env.MIN_SYNC_INTERVAL_HOURS = '1';
    try {
      await runCompanionSync({ force: true });
      expect(vi.mocked(runSyncCore).mock.calls[0][2]).toMatchObject({ force: true });
    } finally {
      delete process.env.MIN_SYNC_INTERVAL_HOURS;
    }
  });

  it('files an Amazon items charge after the label filer, from a remembered correction, under the same run (#96)', async () => {
    const at = new Date(2026, 10, 30, 8, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const original = vi.mocked(WealthfolioClient).getMockImplementation();
    try {
      const title = "Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium";
      const secrets = new Map<string, string>([
        ['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin'],
        ['account_mapping', JSON.stringify({ 'ACT-9c8d': 'wf-citi' })],
        ['amazon_order_ledger', JSON.stringify({ '111-0000001-0000001|shipped|5562': {
          orderId: '111-0000001-0000001', kind: 'shipped', totalCents: 5562, itemCount: 1, labels: [],
          items: [{ title, quantity: 1, unitCents: 5098 }], emailDate: '2026-11-27', consumedBy: 'ACT-9c8d\u0000TRN-1',
        } })],
        ['amazon_item_filings', JSON.stringify([{ text: title, categoryId: 'cat-clo' }])],
      ]);
      const client = new (WealthfolioClient as any)();
      client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
      client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
      client.assignActivityCategory = vi.fn(async () => {});
      // The filer reads the charge's live filing just before it writes: still uncategorised, so it files.
      client.getActivityAssignments = vi.fn(async () => []);
      vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([{
        activityId: 'a1', wfAccountId: 'wf-citi', notes: "AMAZON MKTPL*BB1 · Amazon: items — Lands' End Waterproof Insulated Womens Snow Boots, Winter · TRN-1",
        amountCents: 5562, date: '2026-11-28', accountName: 'Citi', direction: 'out', incomeEligible: false,
      }] as any);
      vi.mocked(getNativeSpendingCategories).mockReturnValue([{ id: 'cat-clo', name: 'Clothing', parentId: null, parentName: null }] as any);

      await runCompanionSync();

      expect(client.assignActivityCategory).toHaveBeenCalledWith('a1', 'spending_categories', 'cat-clo');
      const sink = vi.mocked(runSyncCore).mock.calls[0][2]!.changeLog!;
      const bucket = JSON.parse(secrets.get('change_log.companion.2026-11')!);
      expect(bucket.entries).toEqual([expect.objectContaining({
        kind: 'amazon-items-filed', run: sink.run, actor: 'auto', summary: 'Filed AMAZON MKTPL*BB1 under Clothing (Amazon items)',
        subject: expect.objectContaining({ txKeys: ['ACT-9c8d\u0000TRN-1'] }),
      })]);
    } finally {
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
      vi.mocked(getNativeSpendingCategories).mockReturnValue([]);
      vi.mocked(WealthfolioClient).mockImplementation(original!);
      vi.useRealTimers();
    }
  });

  it('skips the Amazon items sweep when amazon_config cannot be read, rather than reading the switch as on (#96)', async () => {
    const at = new Date(2026, 10, 30, 8, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const original = vi.mocked(WealthfolioClient).getMockImplementation();
    try {
      const title = 'Snow Boots';
      const secrets = new Map<string, string>([
        ['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin'],
        ['account_mapping', JSON.stringify({ 'ACT-9c8d': 'wf-citi' })],
        ['amazon_config', JSON.stringify({ itemCategoriesFromModel: false })],
        ['amazon_order_ledger', JSON.stringify({ '111-0000001-0000001|shipped|5562': {
          orderId: '111-0000001-0000001', kind: 'shipped', totalCents: 5562, itemCount: 1, labels: [],
          items: [{ title, quantity: 1, unitCents: 5098 }], emailDate: '2026-11-27', consumedBy: 'ACT-9c8d\u0000TRN-1',
        } })],
      ]);
      const client = new (WealthfolioClient as any)();
      client.getAddonSecret = vi.fn(async (_a: string, key: string) => {
        if (key === 'amazon_config') throw new Error('HTTP 500');
        return secrets.get(key) ?? null;
      });
      client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
      client.assignActivityCategory = vi.fn(async () => {});
      vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([{
        activityId: 'a1', wfAccountId: 'wf-citi', notes: 'AMAZON MKTPL*BB1 · Amazon: items — Snow Boots · TRN-1',
        amountCents: 5562, date: '2026-11-28', accountName: 'Citi', direction: 'out', incomeEligible: false,
      }] as any);
      vi.mocked(getNativeSpendingCategories).mockReturnValue([{ id: 'cat-clo', name: 'Clothing', parentId: null, parentName: null }] as any);

      await runCompanionSync();

      // The model host is asked for its settings only when titles are about to go to it.
      expect(client.getAddonSecret).not.toHaveBeenCalledWith('simplefin-sync', 'receipt_reader');
      expect(client.assignActivityCategory).not.toHaveBeenCalled();
      expect(secrets.has('amazon_item_attempts')).toBe(false);
      expect(secrets.has('change_log.companion.2026-11')).toBe(false);
    } finally {
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
      vi.mocked(getNativeSpendingCategories).mockReturnValue([]);
      vi.mocked(WealthfolioClient).mockImplementation(original!);
      vi.useRealTimers();
    }
  });

  it('hands the sync a change-log sink, and logs the Amazon filing after it under the same run', async () => {
    const at = new Date(2026, 9, 12, 8, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const original = vi.mocked(WealthfolioClient).getMockImplementation();
    try {
      const secrets = new Map<string, string>([
        ['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin'],
        ['account_mapping', JSON.stringify({ 'ACT-9c8d': 'wf-citi' })],
      ]);
      const client = new (WealthfolioClient as any)();
      client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
      client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
      client.assignActivityCategory = vi.fn(async () => {});
      vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([{
        activityId: 'a1', wfAccountId: 'wf-citi', notes: 'AMAZON MKTPL*2K4 · Amazon: Skincare · TRN-1', amountCents: 1080,
        date: '2026-09-15', accountName: 'Citi', direction: 'out', incomeEligible: false,
      }]);
      vi.mocked(getNativeSpendingCategories).mockReturnValue([{ id: 'cat-personal', name: 'Personal Care', parentId: null, parentName: null }] as any);

      await runCompanionSync();

      const sink = vi.mocked(runSyncCore).mock.calls[0][2]!.changeLog!;
      expect(sink).toMatchObject({ writer: 'companion', run: `c${at.getTime().toString(36)}` });
      const bucket = JSON.parse(secrets.get('change_log.companion.2026-10')!);
      expect(bucket.entries).toEqual([expect.objectContaining({
        kind: 'category-filed', run: sink.run, summary: 'Filed AMAZON MKTPL*2K4 under Personal Care',
        subject: expect.objectContaining({ txKeys: ['ACT-9c8d\u0000TRN-1'] }),
        account: expect.objectContaining({ sfinId: 'ACT-9c8d' }),
        after: expect.objectContaining({ taxonomyId: 'spending_categories' }),
      })]);
    } finally {
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
      vi.mocked(getNativeSpendingCategories).mockReturnValue([]);
      vi.mocked(WealthfolioClient).mockImplementation(original!);
      vi.useRealTimers();
    }
  });
});

describe('runCompanionSync — the needs-a-category status carries guesses', () => {
  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    vi.mocked(runSyncCore).mockClear();
  });

  it('the sync publish site reads the year’s filings (getNativePastFilings) and publishes each row’s guess', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-14T12:00:00Z'));
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const original = vi.mocked(WealthfolioClient).getMockImplementation();
    try {
      const secrets = new Map<string, string>([['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin']]);
      const client = new (WealthfolioClient as any)();
      client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
      client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
      vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([{
        activityId: 'a1', wfAccountId: 'wf-a', notes: 'KROGER #415 · TRN-1', amountCents: 4200,
        date: '2026-10-12', accountName: 'Checking', direction: 'out', incomeEligible: false,
      }]);
      vi.mocked(getNativePastFilings).mockClear();
      vi.mocked(getNativePastFilings).mockReturnValue([
        { description: 'KROGER #415', categoryId: 'cat-gro', categoryName: 'Groceries' },
        { description: 'KROGER #9', categoryId: 'cat-gro', categoryName: 'Groceries' },
      ]);

      await runCompanionSync();

      expect(vi.mocked(getNativePastFilings)).toHaveBeenCalledWith(expect.any(String), '2025-10-14');
      const status = JSON.parse(secrets.get(UNCATEGORIZED_STATUS_SECRET_KEY)!);
      expect(status.rows).toEqual([expect.objectContaining({ activityId: 'a1', guess: { categoryId: 'cat-gro', name: 'Groceries' } })]);
    } finally {
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
      vi.mocked(getNativePastFilings).mockReturnValue([]);
      vi.mocked(WealthfolioClient).mockImplementation(original!);
      vi.useRealTimers();
    }
  });
});

describe('runCompanionSync sync health', () => {
  let secrets: Map<string, string>;

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    secrets = new Map();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    vi.mocked(runSyncCore).mockClear();
  });

  it('records lastSuccessAt and clears any failure streak on success', async () => {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    await runCompanionSync();

    const health = JSON.parse(secrets.get('sync_health')!);
    expect(health.lastSuccessAt).toBeTruthy();
    expect(health.firstFailedAt).toBeUndefined();
  });

  it('sends one Telegram alert per stuck-transfer entry in the result', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [{ outTxId: 'tx-out', description: 'Payment ↔ Payment', amountCents: 130000, currency: 'USD' }],
    });
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', dailyReportEnabled: false }));

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).toHaveBeenCalled();
    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('$1,300.00');
  });

  it('escapes Markdown specials in a stuck-transfer description before sending', async () => {
    // Bank/card descriptors routinely contain `*` and `_` (e.g. card-network
    // descriptors like "AMAZON *MKTPLACE"), so this is realistically likelier
    // to break a send than a hand-written error message.
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [{ outTxId: 'tx-out', description: 'AMAZON *MKTPLACE ↔ Payment_Refund', amountCents: 500, currency: 'USD' }],
    });
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', dailyReportEnabled: false }));

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('AMAZON \\*MKTPLACE ↔ Payment\\_Refund');
  });

  it('records a failure streak with firstFailedAt set only on the first failure', async () => {
    const err1 = new Error('SimpleFin: connection refused');
    vi.mocked(runSyncCore).mockRejectedValueOnce(err1);

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    await expect(runCompanionSync()).rejects.toThrow('SimpleFin: connection refused');
    const firstHealth = JSON.parse(secrets.get('sync_health')!);
    expect(firstHealth.firstFailedAt).toBeTruthy();
    expect(firstHealth.lastError).toBe('SimpleFin: connection refused');
    expect(firstHealth.alerted).toBe(false);

    // A second consecutive failure must not push firstFailedAt forward —
    // otherwise the 24h alert clock would reset on every run and never fire.
    const firstFailedAt = firstHealth.firstFailedAt;
    const err2 = new Error('SimpleFin: still down');
    vi.mocked(runSyncCore).mockRejectedValueOnce(err2);
    await expect(runCompanionSync()).rejects.toThrow('SimpleFin: still down');
    const secondHealth = JSON.parse(secrets.get('sync_health')!);
    expect(secondHealth.firstFailedAt).toBe(firstFailedAt);
    expect(secondHealth.lastError).toBe('SimpleFin: still down');
  });

  async function useSecretsClient() {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
  }

  async function alertTextAfterFailure(message: string): Promise<string> {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-26T12:00:00.000Z'));
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      secrets.set('sync_health', JSON.stringify({
        lastSuccessAt: null, firstFailedAt: '2026-11-25T10:00:00.000Z', lastError: 'old error', alerted: false,
      }));
      vi.mocked(runSyncCore).mockRejectedValueOnce(new Error(message));
      await useSecretsClient();
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);
      await expect(runCompanionSync()).rejects.toThrow(message);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, sentBody] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
      return JSON.parse(sentBody.body).text;
    } finally { vi.useRealTimers(); }
  }

  it('stamps lastFailedAt on every failure, keeps firstFailedAt, and leaves it out on success', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await useSecretsClient();
      vi.setSystemTime(new Date('2026-11-25T10:00:00.000Z'));
      vi.mocked(runSyncCore).mockRejectedValueOnce(new Error('SimpleFin /accounts failed: 403'));
      await expect(runCompanionSync()).rejects.toThrow('403');
      vi.setSystemTime(new Date('2026-11-25T16:00:00.000Z'));
      vi.mocked(runSyncCore).mockRejectedValueOnce(new Error('SimpleFin /accounts failed: 403'));
      await expect(runCompanionSync()).rejects.toThrow('403');
      expect(JSON.parse(secrets.get('sync_health')!)).toMatchObject({
        firstFailedAt: '2026-11-25T10:00:00.000Z', lastFailedAt: '2026-11-25T16:00:00.000Z', lastError: 'SimpleFin /accounts failed: 403',
      });
      vi.setSystemTime(new Date('2026-11-25T22:00:00.000Z'));
      await runCompanionSync();
      expect(JSON.parse(secrets.get('sync_health')!)).toEqual({ lastSuccessAt: '2026-11-25T22:00:00.000Z' });
    } finally { vi.useRealTimers(); }
  });

  it('stamps lastFailedAt with when the failing run read its connection, not when it failed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await useSecretsClient();
      vi.setSystemTime(new Date('2026-11-25T10:00:00.000Z'));
      vi.mocked(runSyncCore).mockImplementationOnce(async () => {
        // A replace could land here: this run's failure is about what it read at 10:00.
        vi.setSystemTime(new Date('2026-11-25T10:05:00.000Z'));
        throw new Error('SimpleFin /accounts failed: 403');
      });
      await expect(runCompanionSync()).rejects.toThrow('403');
      expect(JSON.parse(secrets.get('sync_health')!)).toMatchObject({
        firstFailedAt: '2026-11-25T10:05:00.000Z', lastFailedAt: '2026-11-25T10:00:00.000Z',
      });
    } finally { vi.useRealTimers(); }
  });

  it("stamps the sync's own read of the connection, the one its download used", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await useSecretsClient();
      vi.setSystemTime(new Date('2026-11-25T10:00:00.000Z'));
      vi.mocked(runSyncCore).mockImplementationOnce(async (_host, store) => {
        vi.setSystemTime(new Date('2026-11-25T10:02:00.000Z'));
        await store.getAccessUrl();
        vi.setSystemTime(new Date('2026-11-25T10:05:00.000Z'));
        throw new Error('SimpleFin /accounts failed: 403');
      });
      await expect(runCompanionSync()).rejects.toThrow('403');
      expect(JSON.parse(secrets.get('sync_health')!).lastFailedAt).toBe('2026-11-25T10:02:00.000Z');
    } finally { vi.useRealTimers(); }
  });

  it('stamps the failure time when the run failed before it could read the connection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { WealthfolioClient } = await import('./wealthfolio.js');
      const client = new (WealthfolioClient as any)();
      client.getAddonSecret = vi.fn(async (_a: string, key: string) => {
        if (key === 'simplefin_access_url') {
          vi.setSystemTime(new Date('2026-11-25T10:05:00.000Z'));
          throw new Error('secret read failed');
        }
        return secrets.get(key) ?? null;
      });
      client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
      vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
      vi.setSystemTime(new Date('2026-11-25T10:00:00.000Z'));
      await expect(runCompanionSync()).rejects.toThrow('secret read failed');
      expect(JSON.parse(secrets.get('sync_health')!).lastFailedAt).toBe('2026-11-25T10:05:00.000Z');
    } finally { vi.useRealTimers(); }
  });

  it('adds the replace-token line to the 24h alert when SimpleFIN refused the connection', async () => {
    const text = await alertTextAfterFailure('SimpleFin /accounts failed: 403');
    expect(text).toContain('Last error: SimpleFin /accounts failed: 403\nSimpleFIN no longer accepts this connection. Paste a new setup token in SimpleFin Sync → Settings → SimpleFIN connection; your mapping and rules stay.');
  });

  it('leaves the 24h alert as it was for any other failure', async () => {
    const text = await alertTextAfterFailure('SimpleFin /accounts failed: 402');
    expect(text.endsWith('Last error: SimpleFin /accounts failed: 402')).toBe(true);
    expect(text).not.toContain('no longer accepts');
  });

  it('sends exactly one 24h-failure Telegram alert and marks the streak alerted', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', JSON.stringify({
      lastSuccessAt: null,
      firstFailedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      lastError: 'old error',
      alerted: false,
    }));
    const err = new Error('SimpleFin: still failing');
    vi.mocked(runSyncCore).mockRejectedValueOnce(err);

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(runCompanionSync()).rejects.toThrow('SimpleFin: still failing');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('failing since');
    // "Oct 9, 3:40 PM", not the container locale's "10/9/2026, 3:40:00 PM".
    expect(text).toMatch(/failing since [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M\*/);
    const health = JSON.parse(secrets.get('sync_health')!);
    expect(health.alerted).toBe(true);

    // A further failing run must not alert again — the streak is already marked.
    fetchMock.mockClear();
    vi.mocked(runSyncCore).mockRejectedValueOnce(new Error('SimpleFin: still failing'));
    await expect(runCompanionSync()).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not mark the streak alerted when the Telegram send itself fails, and retries next run', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', JSON.stringify({
      lastSuccessAt: null,
      firstFailedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      lastError: 'old error',
      alerted: false,
    }));
    vi.mocked(runSyncCore).mockRejectedValueOnce(new Error('invalid_grant: *access denied*'));

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    // Telegram itself rejects the send (rate limit, bad token, etc.) —
    // sendTelegramMessage resolves { ok: false }, it does not throw.
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: false, description: 'Too Many Requests' }) }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(runCompanionSync()).rejects.toThrow('invalid_grant');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    let health = JSON.parse(secrets.get('sync_health')!);
    expect(health.alerted).toBe(false); // must not be marked delivered — it wasn't

    // A second failing run must retry the alert (not skip it) and, once
    // Telegram accepts it, escape the Markdown specials in lastError so the
    // send itself can't fail on them.
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => ({ json: async () => ({ ok: true }) }));
    vi.mocked(runSyncCore).mockRejectedValueOnce(new Error('invalid_grant: *access denied*'));

    await expect(runCompanionSync()).rejects.toThrow('invalid_grant');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('invalid\\_grant: \\*access denied\\*');
    health = JSON.parse(secrets.get('sync_health')!);
    expect(health.alerted).toBe(true); // now actually delivered
  });

  it('does not fire the 24h alert on a run that just succeeded', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', JSON.stringify({
      lastSuccessAt: null,
      firstFailedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      lastError: 'old error',
      alerted: false,
    }));
    // imported: 0 so the unrelated "new transactions imported" notification
    // doesn't also fire and confuse the "no alert was sent" assertion below.
    vi.mocked(runSyncCore).mockResolvedValueOnce({ imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [] });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    // Success clears the streak (updateSyncHealth writes a fresh { lastSuccessAt }
    // record with no firstFailedAt) before checkSyncHealthAlert runs in `finally`.
    await runCompanionSync();

    expect(fetchMock).not.toHaveBeenCalled();
    const health = JSON.parse(secrets.get('sync_health')!);
    expect(health.firstFailedAt).toBeUndefined();
  });

  it('does not let a failure inside health persistence mask the original sync error', async () => {
    const originalError = new Error('SimpleFin: token revoked');
    vi.mocked(runSyncCore).mockRejectedValueOnce(originalError);
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => {
      if (key === 'sync_health') return 'not valid json{{{';
      return secrets.get(key) ?? null;
    });
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    await expect(runCompanionSync()).rejects.toThrow('SimpleFin: token revoked');
  });
});

describe('runCompanionSync import-notice visibility', () => {
  // Covers the "I got two new transactions but never got a Telegram message"
  // report: rows can land in Wealthfolio while the notice about them goes
  // silent for three different reasons, and each one must leave a `log`-level
  // line naming how many transactions went unannounced.
  let secrets: Map<string, string>;
  const importedTx = {
    txId: 'tx-a', sfAccountId: 'sfin-1', description: 'TRADER JOE S #628',
    amountCents: 6774, currency: 'USD', accountName: 'Spend (4937)',
    activityType: 'WITHDRAWAL', pending: false, inTransit: false,
  };

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    secrets = new Map();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    vi.mocked(runSyncCore).mockClear();
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
  });

  async function client() {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c: any = new (WealthfolioClient as any)();
    c.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    c.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    return c;
  }

  it('logs the count and does not fail the sync when the notice itself throws', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 2, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      importedTransactions: [importedTx], largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [],
    });
    // The example from the report that prompted this: a locked database on
    // the uncategorized sweep inside sendImportNotice. The status-tile publish
    // earlier in the sync reads the same function but swallows its own
    // errors, so this must stay thrown on every call, not just the first, to
    // reach sendImportNotice's unguarded read.
    vi.mocked(getNativeUncategorizedSpending).mockImplementation(() => {
      throw new Error('database is locked');
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = await client();
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);

    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runCompanionSync();
      expect(result.imported).toBe(2);
      const allLogs = logs.mock.calls.flat().join('\n');
      expect(allLogs).toMatch(/2.*not announced/i);
      expect(allLogs).toContain('database is locked');
    } finally {
      logs.mockRestore();
    }
  });

  it('logs an explanatory line and sends no notice when notifyOnImport is off', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, notifyOnImport: false }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 3, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      importedTransactions: [importedTx], largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = await client();
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCompanionSync();
      // No message was sent for the import — notifyOnImport is off.
      const sendCall = fetchMock.mock.calls.find((call: any[]) => String(call[0]).includes('sendMessage'));
      expect(sendCall).toBeUndefined();
      const allLogs = logs.mock.calls.flat().join('\n');
      expect(allLogs).toMatch(/3.*not announced/i);
    } finally {
      logs.mockRestore();
    }
  });

  it('sends no notice, and says why, when every import was a buy or sell and those are switched off', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, notifyOnImportTrades: false }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 2, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      importedTransactions: [
        // As the feed sends them: cash on an investment account.
        { ...importedTx, txId: 'tx-b', description: 'Buy ABC', activityType: 'WITHDRAWAL', investment: true },
        { ...importedTx, txId: 'tx-s', description: 'Sell XYZ', activityType: 'DEPOSIT', investment: true },
      ],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = await client();
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCompanionSync();
      const sendCall = fetchMock.mock.calls.find((call: any[]) => String(call[0]).includes('sendMessage'));
      expect(sendCall).toBeUndefined();
      expect(logs.mock.calls.flat().join('\n')).toMatch(/all 2 imported transaction\(s\) were buys or sells/i);
    } finally {
      logs.mockRestore();
    }
  });

  it('announces only the non-trade rows when buys and sells are switched off', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, notifyOnImportTrades: false }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 2, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      importedTransactions: [importedTx, { ...importedTx, txId: 'tx-b', description: 'YOU BOUGHT EXAMPLE FUND', activityType: 'WITHDRAWAL', investment: true }],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = await client();
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCompanionSync();
      const sendCall: any = fetchMock.mock.calls.find((call: any[]) => String(call[0]).includes('sendMessage'));
      const text = JSON.parse(sendCall[1].body).text as string;
      expect(text).toContain('1 new transaction');
      expect(text).toContain('TRADER JOE');
      expect(text).not.toContain('BOUGHT SHARES');
    } finally {
      logs.mockRestore();
    }
  });

  it('logs an explanatory line and sends no notice when Telegram is not configured at all', async () => {
    // No telegram_config secret set at all.
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 5, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      importedTransactions: [importedTx], largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = await client();
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCompanionSync();
      // No message was sent for the import — there is no config to send with.
      const sendCall = fetchMock.mock.calls.find((call: any[]) => String(call[0]).includes('sendMessage'));
      expect(sendCall).toBeUndefined();
      const allLogs = logs.mock.calls.flat().join('\n');
      expect(allLogs).toMatch(/5.*not announced/i);
      expect(allLogs).toContain('Telegram not configured');
    } finally {
      logs.mockRestore();
    }
  });

  it('says "disabled", not "not configured", when the user deliberately turned Telegram off', async () => {
    // A config that fully exists but is switched off — genuinely different
    // from no config at all, and an operator reading the log must be able to
    // tell the two apart rather than go hunting for a missing secret they
    // never set because they didn't need to.
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: false }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 4, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      importedTransactions: [importedTx], largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = await client();
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCompanionSync();
      const sendCall = fetchMock.mock.calls.find((call: any[]) => String(call[0]).includes('sendMessage'));
      expect(sendCall).toBeUndefined();
      const allLogs = logs.mock.calls.flat().join('\n');
      expect(allLogs).toMatch(/4.*not announced/i);
      expect(allLogs).toContain('Telegram disabled');
      expect(allLogs).not.toContain('Telegram not configured');
    } finally {
      logs.mockRestore();
    }
  });

  it('logs nothing new when nothing was imported', async () => {
    // No telegram_config either, so both the "skipped" and "not configured"
    // paths are live candidates for firing — neither may, since imported is 0.
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      importedTransactions: [], largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = await client();
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);

    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCompanionSync();
      const allLogs = logs.mock.calls.flat().join('\n');
      expect(allLogs).not.toMatch(/not announced/i);
    } finally {
      logs.mockRestore();
    }
  });
});

describe('stuck-transfer alert delivery confirmation', () => {
  let secrets: Map<string, string>;

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    secrets = new Map();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    // Daily report OFF: with it on (the default), the report's list carries
    // this instead — pinned in its own test below.
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', dailyReportEnabled: false }));
    vi.mocked(runSyncCore).mockClear();
  });

  it('sends nothing while the daily report is on, and counts it as told', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true }));
    secrets.set('transfer_link_failures', JSON.stringify({
      'tx-out': { count: 3, firstFailedAt: '2026-07-01T00:00:00Z', alerted: true },
    }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [{ outTxId: 'tx-out', description: 'Payment ↔ Payment', amountCents: 50000, currency: 'USD' }],
    });
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get('transfer_link_failures')!)['tx-out'].alerted).toBe(true);
  });

  it('rolls the ledger entry back to un-alerted when the Telegram send fails', async () => {
    // runSyncCore has already persisted alerted:true for this pair when it
    // queued the alert. A failed delivery must undo that so the next sync
    // re-alerts.
    secrets.set('transfer_link_failures', JSON.stringify({
      'tx-out': { count: 3, firstFailedAt: '2026-07-01T00:00:00Z', alerted: true },
    }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [{ outTxId: 'tx-out', description: 'Payment ↔ Payment', amountCents: 50000, currency: 'USD' }],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: false, description: 'Bad Request' }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const failures = JSON.parse(secrets.get('transfer_link_failures')!);
    expect(failures['tx-out'].alerted).toBe(false);
    expect(failures['tx-out'].count).toBe(3);
    expect(failures['tx-out'].firstFailedAt).toBe('2026-07-01T00:00:00Z');
  });

  it('leaves the ledger entry alerted when the send succeeds', async () => {
    secrets.set('transfer_link_failures', JSON.stringify({
      'tx-out': { count: 3, firstFailedAt: '2026-07-01T00:00:00Z', alerted: true },
    }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [{ outTxId: 'tx-out', description: 'Payment ↔ Payment', amountCents: 50000, currency: 'USD' }],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const failures = JSON.parse(secrets.get('transfer_link_failures')!);
    expect(failures['tx-out'].alerted).toBe(true);
    expect(failures['tx-out'].count).toBe(3);
    expect(failures['tx-out'].firstFailedAt).toBe('2026-07-01T00:00:00Z');
  });

  it('rolls back only the entry whose send failed', async () => {
    secrets.set('transfer_link_failures', JSON.stringify({
      'tx-out': { count: 3, firstFailedAt: '2026-07-01T00:00:00Z', alerted: true },
      'tx-out-2': { count: 3, firstFailedAt: '2026-07-02T00:00:00Z', alerted: true },
    }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [
        { outTxId: 'tx-out', description: 'Payment ↔ Payment', amountCents: 50000, currency: 'USD' },
        { outTxId: 'tx-out-2', description: 'Other ↔ Other', amountCents: 20000, currency: 'USD' },
      ],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => ({ json: async () => ({ ok: false, description: 'Bad Request' }) }))
      .mockImplementationOnce(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const failures = JSON.parse(secrets.get('transfer_link_failures')!);
    expect(failures['tx-out'].alerted).toBe(false);
    expect(failures['tx-out-2'].alerted).toBe(true);
  });

  it('does not fail a successful sync when telegram_config is corrupt', async () => {
    // The unguarded JSON.parse in sendStuckTransferAlert threw straight out of
    // the alert loop in runCompanionSync: remaining alerts went undelivered,
    // the rollback sweep was skipped entirely, and updateSyncHealth then
    // recorded a FAILURE for a sync that had actually succeeded.
    secrets.set('telegram_config', '{"botToken":"tok","chatId"'); // truncated
    secrets.set('transfer_link_failures', JSON.stringify({
      'tx-out': { count: 3, firstFailedAt: '2026-07-01T00:00:00Z', alerted: true },
    }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
      largeTransactionAlerts: [], balanceDriftAlerts: [], stuckTransferAlerts: [
        { outTxId: 'tx-out', description: 'Payment ↔ Payment', amountCents: 50000, currency: 'USD' },
        { outTxId: 'tx-out-2', description: 'Other ↔ Other', amountCents: 20000, currency: 'USD' },
      ],
    });

    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client = new (WealthfolioClient as any)();
    client.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    client.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    // The sync itself must still resolve, not reject.
    await expect(runCompanionSync()).resolves.toMatchObject({ imported: 0, skipped: 0 });

    // ...and health must record the success, not a phantom failure streak.
    const health = JSON.parse(secrets.get('sync_health')!);
    expect(health.lastSuccessAt).toBeTruthy();
    expect(health.firstFailedAt).toBeUndefined();

    // No token to send with, so nothing was sent and the ledger is untouched —
    // a non-attempt, not a delivery failure to roll back.
    expect(fetchMock).not.toHaveBeenCalled();
    const failures = JSON.parse(secrets.get('transfer_link_failures')!);
    expect(failures['tx-out'].alerted).toBe(true);
  });
});

describe('large-transaction alert delivery', () => {
  let secrets: Map<string, string>;

  /** Wires the mocked WealthfolioClient to a plain secrets map, the way every
   *  other delivery test in this file does. */
  async function client() {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = new (WealthfolioClient as any)();
    c.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    c.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — runCompanionSync calls
    // `new WealthfolioClient(apiUrl)`, and mockImplementation with an arrow
    // fn throws "is not a constructor" when invoked via `new`.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);
    return c;
  }

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    secrets = new Map();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    vi.mocked(runSyncCore).mockClear();
  });

  it('sends the rendered alert, with a `*`-laden bank descriptor escaped, on the real request body', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], balanceDriftAlerts: [],
      largeTransactionAlerts: [{
        txId: 'tx-1', description: 'SQ *BLUE BOTTLE_COFFEE', amountCents: 124000,
        currency: 'USD', accountName: 'Spend',
      }],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, sentBody] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/bottok/sendMessage');
    const payload = JSON.parse((sentBody as any).body);
    expect(payload.chat_id).toBe('1');
    expect(payload.parse_mode).toBe('Markdown');
    expect(payload.text).toBe('💸 *$1,240.00* USD — SQ \\*BLUE BOTTLE\\_COFFEE · Spend');
  });

  it('carries a 🔎 Why? button when the alert knows its row (1.61), and none on an older queued one', async () => {
    const older = { txId: 'tx-0', description: 'Roof repair', amountCents: 250099, currency: 'USD', accountName: 'Spend' };
    secrets.set('pending_large_tx_alerts', JSON.stringify([older]));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], balanceDriftAlerts: [],
      largeTransactionAlerts: [{
        txId: 'tx-1', description: 'DELTA AIR LINES', amountCents: 124000, currency: 'USD', accountName: 'Spend',
        activityId: '0f8fad5b-d9cb-469f-a165-708677289501',
      }],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const bodies = fetchMock.mock.calls.map((c: any[]) => JSON.parse(c[1].body));
    expect(bodies[0]).not.toHaveProperty('reply_markup');
    expect(bodies[1].reply_markup).toEqual({
      inline_keyboard: [[{ text: '🔎 Why?', callback_data: 'cz:wy:t0f8fad5b-d9cb-469f-a165-708677289501' }]],
    });
  });

  it('queues an undelivered alert with its activity id, so the retry still has the button', async () => {
    const alert = {
      txId: 'tx-1', description: 'DELTA AIR LINES', amountCents: 124000, currency: 'USD', accountName: 'Spend', activityId: 'act-1',
    };
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], balanceDriftAlerts: [],
      largeTransactionAlerts: [alert],
    });
    await client();
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: false, description: 'Too Many Requests' }) })));

    await runCompanionSync();

    expect(JSON.parse(secrets.get('pending_large_tx_alerts')!)).toEqual([alert]);
  });

  it('keeps an undelivered alert queued and re-sends it on the next sync', async () => {
    // A large transaction is announced because its row was CREATED this run, and
    // a create happens once per SimpleFin tx id — so a dropped send could never
    // be re-derived. The outbox is the only thing standing between a Telegram
    // 429 and a permanently lost notification.
    const alert = {
      txId: 'tx-1', description: 'DELTA AIR LINES', amountCents: 124000,
      currency: 'USD', accountName: 'Spend',
    };
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], balanceDriftAlerts: [],
      largeTransactionAlerts: [alert],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: false, description: 'Too Many Requests' }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(JSON.parse(secrets.get('pending_large_tx_alerts')!)).toEqual([alert]);

    // Next sync reports nothing new, but the queued alert must still go out.
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [], balanceDriftAlerts: [],
    });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => ({ json: async () => ({ ok: true }) }));

    await runCompanionSync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).toBe('💸 *$1,240.00* USD — DELTA AIR LINES · Spend');
    expect(JSON.parse(secrets.get('pending_large_tx_alerts')!)).toEqual([]);
  });

  it('does not queue a delivered alert', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], balanceDriftAlerts: [],
      largeTransactionAlerts: [{
        txId: 'tx-1', description: 'DELTA AIR LINES', amountCents: 124000,
        currency: 'USD', accountName: 'Spend',
      }],
    });
    await client();
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: true }) })));

    await runCompanionSync();

    expect(secrets.get('pending_large_tx_alerts')).toBeUndefined();
  });

  it('queues nothing when Telegram is disabled — an opted-out user must not accumulate a backlog', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: false }));
    secrets.set('pending_large_tx_alerts', JSON.stringify([{
      txId: 'old', description: 'Older alert', amountCents: 500000, currency: 'USD', accountName: 'Spend',
    }]));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], balanceDriftAlerts: [],
      largeTransactionAlerts: [{
        txId: 'tx-1', description: 'DELTA AIR LINES', amountCents: 124000,
        currency: 'USD', accountName: 'Spend',
      }],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get('pending_large_tx_alerts')!)).toEqual([]);
  });

  it('does not send the same transaction twice when it is both queued and re-reported', async () => {
    const alert = {
      txId: 'tx-1', description: 'DELTA AIR LINES', amountCents: 124000,
      currency: 'USD', accountName: 'Spend',
    };
    secrets.set('pending_large_tx_alerts', JSON.stringify([alert]));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], balanceDriftAlerts: [],
      largeTransactionAlerts: [alert],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('balance-drift alert delivery', () => {
  let secrets: Map<string, string>;

  async function client() {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = new (WealthfolioClient as any)();
    c.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    c.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — see the note in the
    // sync-health tests above.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);
    return c;
  }

  // AGED, so these tests keep exercising the alarm formatter and the
  // `alerted` rollback; the young/soft path is pinned separately below.
  const driftAlert = {
    sfinAccountId: 'sfin-1', accountName: 'Spend', driftAmount: 1300,
    currency: 'USD', bankBalance: 3475.23, phase: 'aged' as const,
  };

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    secrets = new Map();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    // Daily report OFF: with it on, the report's list carries the drift.
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', dailyReportEnabled: false }));
    // runSyncCore has already persisted alerted:true for this episode when it
    // queued the alert; the companion's job is to undo that if delivery fails.
    secrets.set('drift_alerts', JSON.stringify({
      'sfin-1': { driftAmount: 1300, firstDetectedAt: '2026-07-01T00:00:00Z', alerted: true, alertedAged: true },
    }));
    vi.mocked(runSyncCore).mockClear();
  });

  it('sends nothing while the daily report is on, and leaves the episode marked', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [driftAlert, { ...driftAlert, phase: 'young' as const }],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get('drift_alerts')!)['sfin-1']).toMatchObject({ alerted: true, alertedAged: true });
  });

  it('sends it after all when the database is missing, since no daily report can carry it', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [driftAlert],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(existsSync).mockReturnValue(false);
    try {
      await runCompanionSync();
    } finally {
      vi.mocked(existsSync).mockReturnValue(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetchMock.mock.calls[0][1] as any).body).text).toContain('Balance drift');
  });

  it('sends the rendered drift alert on the real request body', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [driftAlert],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(payload.parse_mode).toBe('Markdown');
    expect(payload.text).toBe(
      '⚠️ *Balance drift* — Spend\n'
      + "Wealthfolio is *$1,300.00* below the bank's *$3,475.23* USD\n"
      + 'Run "Reconcile balances" in the addon to line them up.',
    );
    // Delivered, so the episode stays marked and no second ping goes out.
    expect(JSON.parse(secrets.get('drift_alerts')!)['sfin-1'].alerted).toBe(true);
  });

  it('sends a YOUNG drift as the soft feed-lag notice, not the alarm', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], importedTransactions: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [{ ...driftAlert, phase: 'young' as const }],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).toContain('⏳ *Waiting on the bank feed* — Spend');
    expect(text).not.toContain('Balance drift');
  });

  it('escapes a `_`-bearing account name so the send cannot 400', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [{ ...driftAlert, accountName: 'Joint_Spend *Main*' }],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).toContain('⚠️ *Balance drift* — Joint\\_Spend \\*Main\\*');
  });

  it('rolls the episode back to un-alerted when the send fails, so the next sync retries', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [driftAlert],
    });
    await client();
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: false, description: 'Bad Request' }) })));

    await runCompanionSync();

    const stored = JSON.parse(secrets.get('drift_alerts')!)['sfin-1'];
    // An aged escalation rolls back ONLY its own flag: the young notice was
    // already delivered, and re-arming it too would re-send the soft message
    // alongside the retried alarm.
    expect(stored.alertedAged).toBe(false);
    expect(stored.alerted).toBe(true);
    // The episode itself must survive intact — rolling back the delivery flag
    // is not the same as declaring the account healthy again.
    expect(stored.driftAmount).toBe(1300);
    expect(stored.firstDetectedAt).toBe('2026-07-01T00:00:00Z');
  });

  it('rolls back only the account whose send failed', async () => {
    secrets.set('drift_alerts', JSON.stringify({
      'sfin-1': { driftAmount: 1300, firstDetectedAt: '2026-07-01T00:00:00Z', alerted: true, alertedAged: true },
      'sfin-2': { driftAmount: 500, firstDetectedAt: '2026-07-02T00:00:00Z', alerted: true },
    }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [
        driftAlert,
        { sfinAccountId: 'sfin-2', accountName: 'Savings', driftAmount: 500, currency: 'USD', bankBalance: 610.65, phase: 'young' as const },
      ],
    });
    await client();
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(async () => ({ json: async () => ({ ok: false, description: 'Bad Request' }) }))
      .mockImplementationOnce(async () => ({ json: async () => ({ ok: true }) })));

    await runCompanionSync();

    const stored = JSON.parse(secrets.get('drift_alerts')!);
    expect(stored['sfin-1'].alertedAged).toBe(false);
    expect(stored['sfin-2'].alerted).toBe(true);
  });

  it('leaves the ledger alone when Telegram is not configured — a non-attempt, not a failure', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: false }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      imported: 0, skipped: 0, errors: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [], stuckTransferAlerts: [], largeTransactionAlerts: [],
      balanceDriftAlerts: [driftAlert],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get('drift_alerts')!)['sfin-1'].alerted).toBe(true);
  });
});

describe('duplicate-prune notice delivery', () => {
  let secrets: Map<string, string>;

  async function client() {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const c = new (WealthfolioClient as any)();
    c.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
    c.setAddonSecret = vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); });
    // NOTE: must be a `function` (not an arrow fn) — see the note in the
    // sync-health tests above.
    vi.mocked(WealthfolioClient).mockImplementation(function () { return c; } as any);
    return c;
  }

  /** The two rows the sweep removed from the user's live savings account. */
  const pruned = [
    { sfinAccountId: 'sfin-1', accountName: 'Savings', txId: 'TRN-3917f117',
      description: 'PNC BANK 1234 Transfer', date: '2026-07-27', amountCents: 130000,
      currency: 'USD', wfId: 'act-2' },
    { sfinAccountId: 'sfin-1', accountName: 'Savings', txId: 'TRN-ce426394',
      description: 'Monthly Interest Paid', date: '2026-06-30', amountCents: 250,
      currency: 'USD', wfId: 'act-4' },
  ];

  const emptyResult = () => ({
    imported: 0, skipped: 0, errors: [], stuckTransferAlerts: [],
    largeTransactionAlerts: [], balanceDriftAlerts: [], prunedDuplicates: [], unmappedAccounts: [], refusedCreates: [],
  });

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    secrets = new Map();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    vi.mocked(runSyncCore).mockClear();
  });

  it('sends ONE message itemising every row the sweep deleted', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({ ...emptyResult(), prunedDuplicates: pruned });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(payload.parse_mode).toBe('Markdown');
    expect(payload.text).toBe(
      '🗑️ *Duplicate activities removed* — 2 rows\n'
      + 'Each of these was stored twice, so the extra copy was deleted during reconcile:\n'
      + '• *$1,300.00* USD · Jul 27 · PNC BANK 1234 Transfer · Savings\n'
      + '• *$2.50* USD · Jun 30 · Monthly Interest Paid · Savings\n'
      + 'Nothing to do — your balances should line up again.',
    );
  });

  it('escapes a `*`-bearing bank description so the send cannot 400', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      ...emptyResult(),
      prunedDuplicates: [{ ...pruned[0], description: 'AMAZON *MKTPLACE_US' }],
    });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).toContain('AMAZON \\*MKTPLACE\\_US');
  });

  it('sends nothing when nothing was pruned', async () => {
    vi.mocked(runSyncCore).mockResolvedValueOnce(emptyResult());
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing when Telegram is disabled', async () => {
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: false }));
    vi.mocked(runSyncCore).mockResolvedValueOnce({ ...emptyResult(), prunedDuplicates: pruned });
    await client();
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await runCompanionSync();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('sendDailyTelegramReport', () => {
  it('publishes the available category list and filters the digest to the configured selection', async () => {
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({
      botToken: 'tok', chatId: '1', enabled: true, dailyReportCategories: ['Groceries'], digestRows: 'all',
    }));
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendDailyTelegramReport(client);

    expect(client.setAddonSecret).toHaveBeenCalledWith(
      'simplefin-sync', 'available_report_categories', JSON.stringify(['Dining', 'Groceries']),
    );
    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('Groceries');
    expect(text).not.toContain('Dining');
  });

  it('sends nothing — no Telegram, no push — when dailyReportEnabled is false, but still archives it', async () => {
    // The switch means "don't send me this". The Reports tab's history is
    // passive, so the edition is still kept there.
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, dailyReportEnabled: false, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
      sendNotification: vi.fn(async () => ({ delivered: 1, removed: 0, failed: 0 })),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendDailyTelegramReport(client);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(client.sendNotification).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get('reports_daily')!).archive).toHaveLength(1);
  });

  it('archives the edition for the Reports tab and pushes it, with no Telegram configured at all', async () => {
    // The Reports tab replaces Telegram's history: a user who never set up a
    // chat still gets every daily report kept, and pushed to their devices.
    const secrets = new Map<string, string>();
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
      sendNotification: vi.fn(async () => ({ delivered: 2, removed: 0, failed: 0 })),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendDailyTelegramReport(client);

    const store = JSON.parse(secrets.get('reports_daily')!);
    expect(store.archive).toHaveLength(1);
    expect(store.archive[0]).toMatchObject({ kind: 'daily' });
    expect(store.archive[0].text.length).toBeGreaterThan(0);
    expect(client.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      url: '/addons/simplefin-sync?tab=reports&report=daily',
      tag: 'simplefin-daily',
    }));
    // And no chat: Telegram itself is never called.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never records ledger findings from a live preview', async () => {
    // Recomposed every sync; recording first-seen times there would age a
    // "say once" finding out before the 8am report ever carried it.
    const secrets = new Map<string, string>();
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;
    await publishLiveReports(client, new Date(2026, 8, 23, 9, 0));
    expect(client.setAddonSecret.mock.calls.map((c: string[]) => c[1])).not.toContain('ledger_check_seen');
  });

  it('publishes a live edition of each report, and leaves an unchanged one alone', async () => {
    const secrets = new Map<string, string>();
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;
    const now = new Date(2026, 8, 23, 9, 0);
    await publishLiveReports(client, now);
    for (const kind of ['daily', 'weekly', 'monthly']) {
      const store = JSON.parse(secrets.get(`reports_${kind}`)!);
      expect(store.live.kind).toBe(kind);
      expect(store.archive).toEqual([]);
    }
    const writes = client.setAddonSecret.mock.calls.filter((c: string[]) => c[1].startsWith('reports_')).length;
    await publishLiveReports(client, now);
    expect(client.setAddonSecret.mock.calls.filter((c: string[]) => c[1].startsWith('reports_')).length).toBe(writes);
  });

  it('appends a sync-health success footer when a sync_health record exists', async () => {
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', JSON.stringify({ lastSuccessAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }));
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendDailyTelegramReport(client);

    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('✅ synced 2h ago');
  });

  it('appends a failing-since footer during an active sync failure streak', async () => {
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', JSON.stringify({
      lastSuccessAt: null,
      firstFailedAt: new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString(),
      lastError: 'SimpleFin: token revoked',
      alerted: true,
    }));
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendDailyTelegramReport(client);

    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('⚠️ failing since');
    expect(text).toContain('SimpleFin: token revoked');
  });

  it('omits the footer entirely when there is no sync_health record yet', async () => {
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendDailyTelegramReport(client);

    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).not.toContain('synced');
    expect(text).not.toContain('failing since');
  });

  it('still sends the digest, minus the footer, when sync_health is corrupt', async () => {
    // `sync_health` supplies a decorative one-line footer. An unguarded
    // JSON.parse there threw synchronously and destroyed the ENTIRE daily
    // digest over a value the digest does not depend on.
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', '{"lastSuccessAt":"2026-07-2'); // truncated
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;

    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendDailyTelegramReport(client)).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('Daily Spending Check');
    expect(text).toContain('Groceries');
    expect(text).not.toContain('synced');
    expect(text).not.toContain('failing since');
  });

  it('sends nothing to Telegram and does not throw when telegram_config itself is corrupt', async () => {
    const secrets = new Map<string, string>([['telegram_config', 'not json at all']]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
      sendNotification: vi.fn(async () => null),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendDailyTelegramReport(client)).resolves.toBeUndefined();
    // No chat to send to: Telegram is never called. (The Reports tab may still
    // archive the edition — that is not a send.)
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('turns glyphs back on when the style secret asks for them', async () => {
    // The default is clean, but the toggle has to actually reach the builders —
    // and it is read per report rather than cached, so editing it in the addon
    // takes effect without restarting the container.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      secrets.set('report_glyph_style', JSON.stringify({ mode: 'glyphs', overrides: { Groceries: '🥕' } }));
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendDailyTelegramReport(client);
      const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
      expect(text).toContain('☀️ *Daily Spending Check*');
      // The override wins over the keyword default for that one category.
      expect(text).toContain('🥕 Groceries');
      expect(text).toContain('🍽️ Dining');
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces an unmapped account in the daily report', async () => {
    // The failure that started all of this: an account mapped to nothing syncs
    // nothing and says nothing. It was already detected and already stored —
    // but only `/status` ever looked, and nobody runs `/status` unless they
    // already suspect something.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      secrets.set('unmapped_accounts', JSON.stringify([
        { sfinAccountId: 'sf-9', accountName: 'Robinhood Gold' },
      ]));
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendDailyTelegramReport(client);
      const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
      expect(text).toContain('Needs attention');
      expect(text).toContain('Robinhood Gold');
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds no self-check block to a healthy daily report', () => new Promise<void>((done) => {
    // Silence on success is the contract. A reassurance printed every single
    // day stops being read long before the day it is wrong.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', JSON.stringify({
      lastSuccessAt: new Date(2026, 6, 14, 8, 0, 0).toISOString(),
    }));
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    sendDailyTelegramReport(client).then(() => {
      const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
      expect(text).not.toContain('Needs attention');
      expect(text).toContain('✅ synced');
      vi.useRealTimers();
      done();
    });
  }));

  it('adds Wealthfolio\'s forecast to the headline, and drops it when switched off', async () => {
    // The mocked reader returns the same spend for any window, so the three
    // prior months produce history and the forecast branch is the historical
    // one — the app's own formula, not this month's pace.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    // A budget far under the mocked spend: since 1.57.0 the forecast speaks
    // only to warn of an overshoot, so the month has to be heading over for
    // the clause to appear at all.
    vi.mocked(getNativeWealthfolioBudgets).mockReturnValue({ Groceries: 1 });
    try {
      const send = async (projection: string | null) => {
        const secrets = new Map<string, string>();
        secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
        if (projection) secrets.set('month_projection', projection);
        const client = {
          getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
          setAddonSecret: vi.fn(async () => {}),
        } as any;
        const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
        vi.stubGlobal('fetch', fetchMock);
        await sendDailyTelegramReport(client);
        return JSON.parse((fetchMock.mock.calls[0][1] as any).body).text as string;
      };
      expect(await send(null)).toMatch(/on pace (for|to go) \$[\d,]+/);
      // The old "Month-end projection: Hidden" setting is gone (1.57): the
      // clause only speaks to warn now, so a stored 'off' is ignored.
      expect(await send('off')).toMatch(/on pace (for|to go) \$[\d,]+/);
    } finally {
      vi.useRealTimers();
      // Back to the module mock's own default, which later tests rely on.
      vi.mocked(getNativeWealthfolioBudgets).mockReturnValue({ Groceries: 800, Dining: 500 });
    }
  });

  it('carries the over-budget spent setting from the addon into the digest', async () => {
    // Mocked Dining is 550 of 500, so the month is over and the setting has
    // something to act on.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      secrets.set('over_budget_spent', 'all');
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendDailyTelegramReport(client);
      const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
      expect(text).toContain('over* · $550 spent');
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries the weekly-capping opt-out from the addon into the digest', async () => {
    // The setting lives in the addon's UI but is applied by the companion, so
    // the only thing that proves it works is the key crossing that boundary.
    // Read per report, like the glyph style, so a change takes effect without
    // restarting the container.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      secrets.set('cap_weekly_to_pool', 'off');
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendDailyTelegramReport(client);
      const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
      // Dining is 550/500, so the pool is short of the envelopes and the
      // uncapped figures need their caveat.
      // Named exactly: 'left overall' alone also appears in the CAPPED
      // subtitle, so a loose match here would pass either way.
      expect(text).toContain('only $550 left overall');
      expect(text).not.toContain('reduced to fit what is left overall');
    } finally {
      vi.useRealTimers();
    }
  });

  it('titles the digest as daily and headlines what is left this week', async () => {
    // Mocked month spend/budgets: Groceries 200/800, Dining 550/500; mocked
    // week spend: Groceries 50, Dining 100. Tuesday 2026-07-14, so the week
    // began Monday the 13th and July has 31 days:
    //   daysFromWeekStartToMonthEnd = 31 - 13 + 1 = 19
    //   Groceries: spentBeforeWeek 150 -> budgetAtWeekStart 650
    //              envelope = 650 * 7 / 19 = 239.47, left = 189.47
    //   Dining:    over budget for the month by 50
    //
    // That $189.47 is then CAPPED by the month's pool: Dining being $50 over
    // means the two envelopes together promise more than the month can afford,
    // so Groceries' weekly figure is scaled down and the subtitle says so.
    // Pool = (800-200) + (500-550) = 550 against 600 of envelope, so ~92%.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendDailyTelegramReport(client);

      const [, sentBody] = fetchMock.mock.calls[0];
      const text = JSON.parse((sentBody as any).body).text;
      expect(text).toContain('*Daily Spending Check*');
      expect(text).toContain('left to spend this week');
      expect(text).not.toContain('Weekly Spending Update');
      // Reduced from 189.47 by the pool cap, not equal to it.
      const shown = /Groceries  \*\$([\d,.]+)\*/.exec(text);
      expect(shown).not.toBeNull();
      const left = parseFloat(shown![1].replace(/,/g, ''));
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(189.47);
      expect(text).toContain('reduced to fit what is left overall');
      expect(text).toContain('Dining  🚨 *$50 over* for the month');
      // One month-context line at the end, 18 days left counting today.
      expect(text).toContain('$550 left this month · 18 days to go');
      expect(text).not.toContain('/wk pace');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the week window from the week start, clamped to the 1st of the month', async () => {
    // Wednesday 2026-07-01: the most recent Monday is 2026-06-29, in the
    // previous month. A monthly budget cannot be spent before the month began,
    // so the window must start on the 1st.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 1, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: true }) })));

      await sendDailyTelegramReport(client);

      expect(vi.mocked(getNativeWealthfolioSpendingBetween)).toHaveBeenCalledWith(
        expect.any(String), '2026-07-01', '2026-08-01',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for the week-scoped spend from the week start through the end of the month', async () => {
    // The upper bound matches the month reader's rather than stopping at today,
    // so `monthSpent - weekSpent` is exactly "spent earlier this month" even if
    // an activity is dated later in the month.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: true }) })));

      await sendDailyTelegramReport(client);

      expect(vi.mocked(getNativeWealthfolioSpendingBetween)).toHaveBeenCalledWith(
        expect.any(String), '2026-07-13', '2026-08-01',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes the category checklist from the MONTH maps, not the week-scoped ones', async () => {
    // A week-scoped list would make categories vanish from the addon's Report
    // Categories checklist mid-month simply because nothing was spent on them
    // this week.
    vi.mocked(getNativeWealthfolioSpendingBetween).mockReturnValueOnce({ Groceries: 50 });
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: true }) })));

    await sendDailyTelegramReport(client);

    expect(client.setAddonSecret).toHaveBeenCalledWith(
      'simplefin-sync', 'available_report_categories', JSON.stringify(['Dining', 'Groceries']),
    );
  });

  it('keeps the sync-health footer as its own block, separated from the summary line', async () => {
    const secrets = new Map<string, string>();
    secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
    secrets.set('sync_health', JSON.stringify({ lastSuccessAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }));
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendDailyTelegramReport(client);

    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    // Blank line between the digest's last line and the health footer, and the
    // footer is the final line — never run on to the money summary. The
    // projection clause, when present, is part of that headline line.
    expect(text).toMatch(/ to go( · about \$[\d,]+\/day)?( · on pace [^\n]*)?\n\n✅ synced 2h ago$/);
  });

  it('retries a transient send failure and reports success once it lands', async () => {
    // Reproduces 2026-08-13: a bare `fetch failed` (a network-level exception,
    // not a Telegram API rejection) lost the entire day's report with no
    // retry. An instant `sleep` stand-in skips the real backoff delay.
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValue({ json: async () => ({ ok: true }) });
    vi.stubGlobal('fetch', fetchMock);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await expect(sendDailyTelegramReport(client, async () => {})).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('Daily Telegram spending check sent successfully.');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('gives up after exhausting retries and logs the final failure', async () => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    const fetchMock = vi.fn().mockRejectedValue(new Error('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sleepCalls: number[] = [];

    try {
      await expect(
        sendDailyTelegramReport(client, async (ms: number) => { sleepCalls.push(ms); }),
      ).resolves.toBeUndefined();
      // Initial attempt plus one retry per configured delay.
      expect(fetchMock).toHaveBeenCalledTimes(sleepCalls.length + 1);
      expect(sleepCalls.length).toBeGreaterThan(0);
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain(`Failed to send daily Telegram report after ${sleepCalls.length + 1} attempt(s): fetch failed`);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('readBudgetSnapshot', () => {
  it('zips spend/budget/week maps into a snapshot covering every category from either map', () => {
    vi.mocked(getNativeWealthfolioSpending).mockReturnValueOnce({ Groceries: 200, OnlyInSpend: 300 });
    vi.mocked(getNativeWealthfolioBudgets).mockReturnValueOnce({ Groceries: 800, OnlyInBudget: 100 });
    vi.mocked(getNativeWealthfolioSpendingBetween).mockReturnValueOnce({ Groceries: 50 });

    const { categories } = readBudgetSnapshot('/mnt/wealthfolio.db', new Date(2026, 6, 14, 9, 0, 0));

    expect(categories).toEqual([
      { name: 'Groceries', budget: 800, monthSpent: 200, weekSpent: 50 },
      { name: 'OnlyInBudget', budget: 100, monthSpent: 0, weekSpent: 0 },
      { name: 'OnlyInSpend', budget: 0, monthSpent: 300, weekSpent: 0 },
    ]);
  });

  it('computes the period the same way the daily digest does, for a known fixture date', () => {
    // Tuesday 2026-07-14: week began Monday the 13th, July has 31 days.
    //   daysFromWeekStartToMonthEnd = 31 - 13 + 1 = 19
    //   daysLeftInMonthInclusive (counting today) = 31 - 14 + 1 = 18
    const { period } = readBudgetSnapshot('/mnt/wealthfolio.db', new Date(2026, 6, 14, 9, 0, 0));

    expect(period).toEqual({ daysFromWeekStartToMonthEnd: 19, daysLeftInMonthInclusive: 18, dayOfMonth: 14 });
  });

  it('asks for the week-scoped spend using the same nextMonthStart upper bound as the digest', () => {
    readBudgetSnapshot('/mnt/wealthfolio.db', new Date(2026, 6, 14, 9, 0, 0));

    expect(vi.mocked(getNativeWealthfolioSpendingBetween)).toHaveBeenCalledWith(
      '/mnt/wealthfolio.db', '2026-07-13', '2026-08-01',
    );
  });

  it('does not filter by any category selection — every category from spend or budget is present', () => {
    vi.mocked(getNativeWealthfolioSpending).mockReturnValueOnce({ Groceries: 200 });
    vi.mocked(getNativeWealthfolioBudgets).mockReturnValueOnce({ Dining: 500 });

    const { categories } = readBudgetSnapshot('/mnt/wealthfolio.db', new Date(2026, 6, 14, 9, 0, 0));

    expect(categories.map((c) => c.name)).toEqual(['Dining', 'Groceries']);
  });
});

describe('composeDailyDigestMessage', () => {
  it('returns the same message text sendDailyTelegramReport sends', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 14, 9, 0, 0));
    try {
      const secrets = new Map<string, string>();
      secrets.set('telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' }));
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
      } as any;

      const message = await composeDailyDigestMessage(client);

      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);
      await sendDailyTelegramReport(client);
      const sentText = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;

      expect(message).toBe(sentText);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns null when telegram is not configured', async () => {
    const client = {
      getAddonSecret: vi.fn(async () => null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;

    await expect(composeDailyDigestMessage(client)).resolves.toBeNull();
  });

  it('returns null when the database is missing', async () => {
    vi.mocked(existsSync).mockReturnValueOnce(false);
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;

    await expect(composeDailyDigestMessage(client)).resolves.toBeNull();
  });
});

describe('runCompanionSyncExclusive', () => {
  it('returns the same promise identity to a second caller while the first sync is pending', async () => {
    const deferred = createDeferred<SyncResult>();
    const runner = vi.fn(() => deferred.promise);

    const first = runCompanionSyncExclusive(runner);
    const second = runCompanionSyncExclusive(runner);

    expect(first.started).toBe(true);
    expect(second.started).toBe(false);
    expect(second.result).toBe(first.result);
    expect(runner).toHaveBeenCalledTimes(1);

    // Drain the in-flight slot: it is module-level state shared across every
    // test in this file, and an unsettled promise here would make the NEXT
    // test's call see a stale "still running" sync instead of starting fresh.
    deferred.resolve(FAKE_SYNC_RESULT);
    await first.result;
  });

  it('starts a fresh sync once the in-flight one resolves', async () => {
    const deferred = createDeferred<SyncResult>();
    const runner = vi.fn(() => deferred.promise);

    const first = runCompanionSyncExclusive(runner);
    deferred.resolve(FAKE_SYNC_RESULT);
    await first.result;

    const secondRunner = vi.fn(async () => FAKE_SYNC_RESULT);
    const third = runCompanionSyncExclusive(secondRunner);

    expect(third.started).toBe(true);
    expect(secondRunner).toHaveBeenCalledTimes(1);
  });

  it('clears the in-flight slot even when the sync rejects, so the next call can start', async () => {
    const deferred = createDeferred<SyncResult>();
    const runner = vi.fn(() => deferred.promise);

    const first = runCompanionSyncExclusive(runner);
    deferred.reject(new Error('sync failed'));
    await expect(first.result).rejects.toThrow('sync failed');

    const secondRunner = vi.fn(async () => FAKE_SYNC_RESULT);
    const second = runCompanionSyncExclusive(secondRunner);

    expect(second.started).toBe(true);
    expect(secondRunner).toHaveBeenCalledTimes(1);
  });
});

describe('buildTelegramCommandHandler', () => {
  const ISO_2H_AGO = () => new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

  /** The store every handler test reads through: a Map behind the two secret
   *  methods, exactly as the report tests above fake it. */
  const clientFor = (entries: Array<[string, string]> = []) => {
    const secrets = new Map<string, string>(entries);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;
    return { client, secrets };
  };

  /** Collects what the handler replies. Mirrors the listener's guarantee that a
   *  reply callback never rejects, so a test can never mask a handler bug as a
   *  transport failure. */
  const collector = () => {
    const sent: string[] = [];
    return { sent, reply: async (text: string) => { sent.push(text); } };
  };

  const run = async (client: any, command: string, args = '') => {
    const { sent, reply } = collector();
    await buildTelegramCommandHandler(client)({ command, args }, reply);
    return sent;
  };

  /** `/sync` deliberately returns BEFORE its summary is sent (the poll loop must
   *  keep running), so its tests wait on the reply rather than on the handler. */
  const waitFor = async (what: string, predicate: () => boolean): Promise<void> => {
    for (let i = 0; i < 500; i += 1) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`timed out waiting for ${what}`);
  };

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
  });

  describe('listener deps: the open question', () => {
    it('says it is not waiting when plain text arrives with nothing open', async () => {
      const { client } = clientFor();
      const deps = buildTelegramListenerDeps(client);
      const { sent, reply } = collector();
      await deps.onText!('hello', reply, { privateChat: true });
      expect(sent).toEqual(["I'm not waiting for an answer right now — /help lists what I can do."]);
    });

    it('offers cz:ak: taps to the ask sessions before the categorize menu', async () => {
      const { client } = clientFor();
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: 'cz:ak:abc:0:x', chatId: 1, messageId: 2 }, ui);
      expect(ui.answer).toHaveBeenCalledWith('That question has moved on.');
    });

    it('/cancel quietly cancels an open question, or says nothing is open', async () => {
      const { client } = clientFor();
      const deps = buildTelegramListenerDeps(client);
      const { sent, reply } = collector();
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: reply };
      await deps.onMenuCallback!({ data: 'cz:ak:go:pool-set', chatId: 1, messageId: 2 }, ui);
      await deps.onCommand({ command: 'cancel', args: '' }, reply);
      expect(sent[sent.length - 1]).toBe('Cancelled.');
      await deps.onCommand({ command: 'cancel', args: '' }, reply);
      expect(sent[sent.length - 1]).toBe("I'm not waiting for an answer right now — /help lists what I can do.");
      expect(sent.join('\n')).not.toContain('Unknown');
    });

    it('a command cancels an open question with one line before its own reply', async () => {
      const { client } = clientFor();
      const deps = buildTelegramListenerDeps(client);
      const { sent, reply } = collector();
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: reply };
      await deps.onMenuCallback!({ data: 'cz:ak:go:pool-set', chatId: 1, messageId: 2 }, ui);
      await deps.onCommand({ command: 'help', args: '' }, reply);
      expect(sent).toHaveLength(3);
      expect(sent[0]).toContain('How much is the pool?');
      expect(sent[1]).toBe('Cancelled your earlier question.');
      expect(sent[2]).toContain('/report');

      const after = collector();
      await deps.onText!('500', after.reply, { privateChat: true });
      expect(after.sent).toEqual(["I'm not waiting for an answer right now — /help lists what I can do."]);
    });
  });

  it('answers /help with the registered command menu', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'help');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBe(formatHelpReply());
  });

  it('answers an unknown command with the menu and names what it did not understand', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'wat', 'now');
    expect(sent[0]).toBe(formatHelpReply('wat'));
  });

  it('answers /report with the daily digest plus a freshness footer', async () => {
    const { client } = clientFor([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ['last_sync_at', ISO_2H_AGO()],
    ]);

    const sent = await run(client, 'report');

    expect(sent).toHaveLength(1);
    // The digest itself — same text composeDailyDigestMessage builds.
    expect(sent[0]).toContain('Groceries');
    // …and the footer, last, so a cached report cannot read as a live one.
    expect(sent[0]).toMatch(/Data as of last sync, 2h ago — \/sync to pull new charges\.$/);
  });

  it('says when the data is from once, keeping the health footer only for a failure', async () => {
    // "✅ synced 2h ago" and then "Data as of last sync, 2h ago" said one
    // fact twice. A failing sync is different news, so it still shows.
    const healthy = clientFor([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true })],
      ['last_sync_at', ISO_2H_AGO()],
      ['sync_health', JSON.stringify({ lastSuccessAt: ISO_2H_AGO() })],
    ]);
    const [ok] = await run(healthy.client, 'report');
    expect(ok).not.toContain('✅ synced');
    expect(ok).toContain('Data as of last sync');

    const failing = clientFor([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true })],
      ['last_sync_at', ISO_2H_AGO()],
      ['sync_health', JSON.stringify({ firstFailedAt: ISO_2H_AGO(), lastError: 'HTTP 403' })],
    ]);
    const [bad] = await run(failing.client, 'report');
    expect(bad).toContain('failing since');
  });

  it('tells /report why there is nothing to send when the digest cannot be built', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'report');
    expect(sent[0]).toBe("Telegram reports are not configured — check budgets and the addon's Settings → Notifications.");
  });

  it('answers /report with the never-synced footer when no sync has run', async () => {
    const { client } = clientFor([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const sent = await run(client, 'report');
    expect(sent[0]).toMatch(/No sync has run yet — \/sync to pull transactions\.$/);
  });

  it('answers /report even when the scheduled daily digest is switched off, while 8am stays silent', async () => {
    // Unchecking "Daily" on the Notifications tab turns off the 8am SEND. It is
    // not an answer to "give me a report now": /report is an on-demand command,
    // gated on Telegram being configured and the database being readable.
    const { client } = clientFor([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, dailyReportEnabled: false, digestRows: 'all' })],
      ['last_sync_at', ISO_2H_AGO()],
    ]);

    const sent = await run(client, 'report');

    expect(sent[0]).toContain('Groceries');
    expect(sent[0]).toMatch(/Data as of last sync, 2h ago — \/sync to pull new charges\.$/);

    // …and the schedule still honours the unchecked box, unchanged.
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendDailyTelegramReport(client);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not claim /report has never synced when the last-sync read itself failed', async () => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => {
        if (k === 'last_sync_at') throw new Error('401 unauthorized');
        return secrets.get(k) ?? null;
      }),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;

    const sent = await run(client, 'report');

    // "No sync has run yet" is a confident claim about a signal that could not
    // be read at all — the digest above it is real, its freshness is unknown.
    expect(sent[0]).not.toContain('No sync has run yet');
    expect(sent[0]).toContain('Could not read the last sync time');
  });

  it('answers bare /left with one line per budgeted category', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'left');
    // Mocked fixtures: Groceries 200/800, Dining 550/500.
    expect(sent[0]).toContain('Groceries');
    expect(sent[0]).toContain('Dining');
  });

  it('answers /left <query> with just the category that matched', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'left', 'groc');
    expect(sent[0]).toContain('Groceries');
    expect(sent[0]).not.toContain('Dining');
  });

  it('answers /left <category> <amount> the way /afford does (1.57)', async () => {
    const { client } = clientFor();
    const left = await run(client, 'left', 'groceries 20');
    const afford = await run(client, 'afford', '20 groceries');
    expect(left[0]).toContain('This week:');
    expect(left[0]).toBe(afford[0]);
  });

  it('answers an unparseable /afford with the one usage line', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'afford', 'shopping');
    expect(sent[0]).toBe('Usage: /afford 20 shopping');
  });

  it('starts the questions when /afford is sent bare', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'afford', '');
    expect(sent[0]).toContain('*Can I afford it? · 1 of 2*');
  });

  it("the afford questions end on the one-liner's exact answer", async () => {
    const { client } = clientFor();
    const oneLiner = await run(client, 'afford', '20 groceries');
    expect(oneLiner[0]).toContain('This week:');
    expect(oneLiner[0]).toContain('This month:');
    const asks = buildAskSessions(client, buildCategorizeController(client));
    const { sent, reply } = collector();
    await asks.start('afford', reply);
    await asks.onText('20', reply);
    await asks.onText('groceries', reply);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toBe(oneLiner[0]);
  });

  it('tells a group chat to reply to the first question only', async () => {
    const { client } = clientFor([['telegram_config', JSON.stringify({ botToken: 't', chatId: '-100123' })]]);
    const asks = buildAskSessions(client, buildCategorizeController(client));
    const { sent, reply } = collector();
    await asks.start('afford', reply);
    await asks.onText('20', reply);
    expect(sent[0]).toContain('In a group, reply to this message to answer.');
    expect(sent[1]).not.toContain('reply to this message');
  });

  it('adds no group note in a private chat', async () => {
    const { client } = clientFor([['telegram_config', JSON.stringify({ botToken: 't', chatId: '12345' })]]);
    const asks = buildAskSessions(client, buildCategorizeController(client));
    const { sent, reply } = collector();
    await asks.start('afford', reply);
    expect(sent[0]).not.toContain('reply to this message');
  });

  it('keeps unbudgeted categories out of the afford quick picks', async () => {
    vi.mocked(getNativeWealthfolioSpending).mockReturnValueOnce({ Groceries: 200, Dining: 550, Hobbies: 90 });
    vi.mocked(getNativeWealthfolioBudgets).mockReturnValueOnce({ Groceries: 800, Dining: 500 });
    const { client } = clientFor();
    const asks = buildAskSessions(client, buildCategorizeController(client));
    const keyboards: any[] = [];
    const reply = async (_t: string, kb?: any) => { if (kb) keyboards.push(kb); };
    await asks.start('afford', reply);
    await asks.onText('20', reply);
    const picks = keyboards[keyboards.length - 1].inline_keyboard.flat().filter((b: any) => b.callback_data.includes(':q')).map((b: any) => b.text);
    expect([...picks].sort()).toEqual(['Dining', 'Groceries']);
  });

  it('answers /afford <amount> <category> with the before → after pair', async () => {
    const { client } = clientFor();
    const sent = await run(client, 'afford', '20 groceries');
    expect(sent[0]).toContain('This week:');
    expect(sent[0]).toContain('This month:');
  });

  it('assembles /status from sync_health, the balance snapshot and the published counts', async () => {
    const { client } = clientFor([
      ['sync_health', JSON.stringify({ lastSuccessAt: ISO_2H_AGO() })],
      ['account_balances', JSON.stringify({
        'sfin-1': { balance: 3475.23, currency: 'USD', date: 1_760_000_000, drift: 13, measured: true },
        'sfin-2': { balance: 100, currency: 'USD', date: 1_760_000_000, drift: null, measured: true },
        'sfin-3': { balance: 40, currency: 'USD', date: 1_760_000_000, drift: null },
      })],
      ['account_names', JSON.stringify({ 'sfin-1': 'Spend (4937)', 'sfin-2': 'Save', 'sfin-3': 'Old' })],
      ['uncategorized_status', JSON.stringify({ count: 3, asOf: ISO_2H_AGO(), rows: [] })],
      ['amazon_mail_status', JSON.stringify({ unparsed: 2, asOf: ISO_2H_AGO() })],
    ]);

    const sent = await run(client, 'status');

    expect(sent[0]).toContain(`*SimpleFin Sync* — companion v${SIMPLEFIN_SYNC_VERSION}`);
    expect(sent[0]).toContain('Last sync: 2h ago');
    expect(sent[0]).toContain('Spend (4937): $3,475 · $13 off');
    expect(sent[0]).toContain('Save: $100 · in sync');
    // `measured` absent — an older build's snapshot proves nothing about drift.
    expect(sent[0]).toContain('Old: $40 · not checked');
    expect(sent[0]).toContain('Needs a category: 3');
    expect(sent[0]).toContain('2 Amazon email(s) unread');
  });

  it('still answers /status when every single secret read fails', async () => {
    const client = {
      getAddonSecret: vi.fn(async () => { throw new Error('wealthfolio unreachable'); }),
      setAddonSecret: vi.fn(async () => {}),
    } as any;

    const sent = await run(client, 'status');

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`companion v${SIMPLEFIN_SYNC_VERSION}`);
    // Was `Last sync: never` — a confident negative derived from a read that
    // threw. The command still ANSWERS (this test's actual subject), it just no
    // longer claims a fact it could not check. See the two tests below.
    expect(sent[0]).toContain('Last sync: unknown — the sync record could not be read.');
    // A missing signal is omitted, never rendered as a confident zero.
    expect(sent[0]).not.toContain('Needs a category');
    expect(sent[0]).not.toContain('Amazon');
  });

  it('counts the accounts SimpleFin reported no numeric balance for instead of claiming $0 — or hiding them', async () => {
    const { client } = clientFor([
      ['account_balances', JSON.stringify({
        'sfin-1': { balance: null, currency: 'USD', date: 1_760_000_000, drift: null, measured: false },
        'sfin-2': { balance: 100, currency: 'USD', date: 1_760_000_000, drift: null, measured: true },
      })],
      ['account_names', JSON.stringify({ 'sfin-1': 'No Balance', 'sfin-2': 'Save' })],
    ]);

    const sent = await run(client, 'status');

    expect(sent[0]).not.toContain('No Balance: $0');
    expect(sent[0]).toContain('Save: $100 · in sync');
    // A quietly SHORT account list is worse than one that admits the gap.
    expect(sent[0]).toContain('1 account(s) have no balance yet');
  });

  it('says the sync record could not be read instead of claiming the companion has never synced', async () => {
    const secrets = new Map<string, string>([
      ['account_balances', JSON.stringify({
        'sfin-2': { balance: 100, currency: 'USD', date: 1_760_000_000, drift: null, measured: true },
      })],
      ['account_names', JSON.stringify({ 'sfin-2': 'Save' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => {
        if (k === 'sync_health') throw new Error('401 unauthorized');
        return secrets.get(k) ?? null;
      }),
      setAddonSecret: vi.fn(async () => {}),
    } as any;

    const sent = await run(client, 'status');

    // A transient 401 is not evidence that no sync ever ran.
    expect(sent[0]).not.toContain('Last sync: never');
    expect(sent[0]).toContain('Last sync: unknown — the sync record could not be read.');
    // Everything else still answers.
    expect(sent[0]).toContain('Save: $100 · in sync');
  });

  it('says the balance snapshot could not be read instead of showing an unexplained empty list', async () => {
    const secrets = new Map<string, string>([
      ['sync_health', JSON.stringify({ lastSuccessAt: ISO_2H_AGO() })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => {
        if (k === 'account_balances') throw new Error('401 unauthorized');
        return secrets.get(k) ?? null;
      }),
      setAddonSecret: vi.fn(async () => {}),
    } as any;

    const sent = await run(client, 'status');

    expect(sent[0]).toContain('Last sync: 2h ago');
    // Zero account lines AND `0 accounts have no balance` explained nothing.
    expect(sent[0]).toContain('Account balances could not be read');
    expect(sent[0]).not.toContain('have no balance yet');
  });

  it('acknowledges /sync immediately, returns without waiting, and reports the run when it lands', async () => {
    const secrets = new Map<string, string>([
      ['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin'],
    ]);
    const client: any = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    const { sent, reply } = collector();
    await buildTelegramCommandHandler(client)({ command: 'sync', args: '' }, reply);

    // Returned already: the listener's poll loop is free again, so a /status sent
    // during a sync is still answered instead of queueing behind it.
    expect(sent).toEqual(['Syncing…']);

    // The mocked runSyncCore's usual result: 2 imported, 1 skipped.
    await waitFor('the sync summary', () => sent.length >= 2);
    expect(sent[1]).toBe('Synced: 2 imported, 1 skipped.');
  });

  it('tells a second /sync that one is already running, returns, then reports the shared result', async () => {
    const deferred = createDeferred<SyncResult>();
    const occupying = runCompanionSyncExclusive(() => deferred.promise);
    expect(occupying.started).toBe(true);

    const { client } = clientFor();
    const { sent, reply } = collector();
    // Awaited to completion — and it completes while the sync is still pending.
    await buildTelegramCommandHandler(client)({ command: 'sync', args: '' }, reply);
    expect(sent).toEqual(['Already syncing — hang on.']);

    deferred.resolve({ ...FAKE_SYNC_RESULT, imported: 4, skipped: 9 });
    await occupying.result;

    await waitFor('the shared run summary', () => sent.length >= 2);
    expect(sent[1]).toBe('Synced: 4 imported, 9 skipped.');
  });

  it('reports a failed shared run through the reply, leaving no rejection unhandled', async () => {
    const deferred = createDeferred<SyncResult>();
    const occupying = runCompanionSyncExclusive(() => deferred.promise);

    const { client } = clientFor();
    const { sent, reply } = collector();
    await buildTelegramCommandHandler(client)({ command: 'sync', args: '' }, reply);

    deferred.reject(new Error('SimpleFin: token revoked'));
    await expect(occupying.result).rejects.toThrow('token revoked');

    expect(sent[0]).toBe('Already syncing — hang on.');
    await waitFor('the error summary', () => sent.length >= 2);
    expect(sent[1]).toContain('Sync finished with errors: SimpleFin: token revoked');
  });

  it('runs /sync as a manual action, and answers a run the SimpleFin budget refused with just its one line (1.64, C3, C6)', async () => {
    vi.mocked(runSyncCore).mockClear();
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      ...FAKE_SYNC_RESULT, download: { kind: 'skipped', line: "SimpleFin's daily limit is used up — next sync at 3:10 PM." },
    });
    const secrets = new Map<string, string>([['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin']]);
    const client: any = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
    const { sent, reply } = collector();
    await buildTelegramCommandHandler(client)({ command: 'sync', args: '' }, reply);
    await waitFor('the sync summary', () => sent.length >= 2);
    expect(vi.mocked(runSyncCore).mock.calls[0][2]).toMatchObject({ force: true, manual: true });
    expect(sent[1]).toBe("SimpleFin's daily limit is used up — next sync at 3:10 PM.");
  });

  it('/status shows the day\'s SimpleFin count quietly, and no line when the record cannot be read (1.64, C4)', async () => {
    const recent = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const { client } = clientFor([['simplefin_requests', JSON.stringify([recent(5), recent(90), recent(26 * 60)])]]);
    expect((await run(client, 'status'))[0]).toContain('SimpleFin: 2 of 20 today');
    client.getAddonSecret.mockImplementation(async (_a: string, k: string) => {
      if (k === 'simplefin_requests') throw new Error('401');
      return null;
    });
    expect((await run(client, 'status'))[0]).not.toContain('SimpleFin:');
  });

  it('runs /sync FORCED, so a command typed minutes after the cron tick is not refused by the interval guard', async () => {
    // The addon's Sync Now offers a "Sync anyway" button when the interval guard
    // skips a run. A chat command has no second click, so an explicitly
    // requested sync must force — otherwise /sync answers
    // "0 imported, 0 skipped" plus "minimum sync interval not yet elapsed".
    process.env.MIN_SYNC_INTERVAL_HOURS = '1';
    vi.mocked(runSyncCore).mockClear();

    const secrets = new Map<string, string>([
      ['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin'],
    ]);
    const client: any = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    try {
      const { sent, reply } = collector();
      await buildTelegramCommandHandler(client)({ command: 'sync', args: '' }, reply);
      await waitFor('the sync summary', () => sent.length >= 2);

      expect(vi.mocked(runSyncCore).mock.calls[0][2]).toMatchObject({ force: true });
    } finally {
      delete process.env.MIN_SYNC_INTERVAL_HOURS;
    }
  });

  describe('/subscriptions (1.60)', () => {
    const cube = JSON.stringify({
      version: 1, asOf: '2026-10-12T06:00:00.000Z', months: ['2026-10'], categories: [], accounts: [],
      spend: [[]], uncategorized: [[]], income: [[]], budgets: [[]], merchants: [[]], feesInterest: [0],
      netWorth: [null], liquid: [null], pool: null,
      subscriptions: [{
        name: 'SPOTIFY', monthlyCents: 1199, count: 5, lastDate: '2026-09-15', lastCents: 1199, prevCents: 1199,
        creep: false, kind: 'subscription', recent: [{ date: '2026-09-15', cents: 1199 }],
      }],
    });

    it('replies with the list and one button per row', async () => {
      const { client } = clientFor([['report_cube', cube]]);
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'subscriptions', args: '' }, async (t, k) => { sent.push([t, k]); });
      expect(sent[0][0]).toContain('💳 *Subscriptions* · $11.99/mo');
      expect(sent[0][1].inline_keyboard.flat().map((b: any) => b.callback_data)).toContain(`cz:sb:d:${findingHandle('SPOTIFY')}`);
    });

    it("says so when Wealthfolio can't be reached", async () => {
      const client = { getAddonSecret: vi.fn(async () => { throw new Error('ECONNREFUSED'); }), setAddonSecret: vi.fn() } as any;
      const { sent, reply } = collector();
      await buildTelegramCommandHandler(client)({ command: 'subscriptions', args: '' }, reply);
      expect(sent).toEqual(["Couldn't reach Wealthfolio — try again."]);
    });

    it('cz:sb: taps reach the subscriptions menu, not the transaction menu', async () => {
      const { client } = clientFor([['report_cube', cube]]);
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: 'cz:sb:o', chatId: 1, messageId: 2 }, ui);
      expect((ui.send.mock.calls[0] as unknown as [string])[0]).toContain('💳 *Subscriptions*');
    });
    it('cz:ai: taps reach the Amazon items menu, not the transaction menu (#96)', async () => {
      const { client } = clientFor([]);
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: 'cz:ai:o:999', chatId: 1, messageId: 2 }, ui);
      expect(ui.answer).toHaveBeenCalledWith(AMAZON_ITEMS_EXPIRED);
    });
  });

  describe('/changes', () => {
    const AT = new Date(2026, 9, 12, 8, 0, 0);
    const venmo = () => stampChange(categoryFiledChange({
      actor: 'you', account: { name: 'Checking' }, activityId: 'a1', description: 'VENMO *J SMITH', amountCents: -650,
      before: null, after: { categoryId: 'cat-din', categoryName: 'Dining' },
    }), 'companion', new Date(2026, 9, 12, 7, 30, 0));
    const withLog = () => clientFor([[
      'change_log.companion.2026-10',
      JSON.stringify({ v: 1, writer: 'companion', month: '2026-10', entries: [venmo()], gaps: [] }),
    ]]);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(AT);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('replies with the change log and a button per line', async () => {
      const { client } = withLog();
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'changes', args: '' }, async (t, k) => { sent.push([t, k]); });
      expect(sent[0][0]).toBe('*Changes — last 7 days*\n\n_Oct 12_\n1. 07:30 · Filed VENMO \\*J SMITH under Dining · -$6.50 · Checking');
      expect(sent[0][1].inline_keyboard[0][0].callback_data).toMatch(/^cz:cl:d[0-9a-f]{8}:l0$/);
    });

    it('searches with the words after the command', async () => {
      const { client } = withLog();
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'changes', args: 'zelle' }, async (t, k) => { sent.push([t, k]); });
      expect(sent[0][0]).toContain('Nothing in the last 90 days matches zelle.');
    });

    it("says so when Wealthfolio can't be reached", async () => {
      const client = { getAddonSecret: vi.fn(async () => { throw new Error('ECONNREFUSED'); }), setAddonSecret: vi.fn() } as any;
      const { sent, reply } = collector();
      await buildTelegramCommandHandler(client)({ command: 'changes', args: '' }, reply);
      expect(sent).toEqual(["Couldn't reach Wealthfolio — try again."]);
    });

    it('cz:cl: taps reach the changes menu, not the transaction menu', async () => {
      const { client } = withLog();
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: 'cz:cl:l0', chatId: 1, messageId: 2 }, ui);
      expect((ui.edit.mock.calls[0] as unknown as [string])[0]).toContain('*Changes — last 7 days*');
    });
  });

  describe('/why', () => {
    const kroger = {
      activityId: 'act-1', date: '2026-10-04', absCents: 5420, activityType: 'WITHDRAWAL',
      accountName: 'PNC Checking', accountType: 'CASH', notes: 'KROGER #415 · TRN-1',
    };

    it('searches all of history with the words after the command, each match a button', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-13T12:00:00Z'));
      onTestFinished(() => { vi.useRealTimers(); });
      vi.mocked(getNativeTxSearchRows).mockReturnValueOnce([kroger]);
      const { client } = clientFor();
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'why', args: 'Kroger 54.20' }, async (t, k) => { sent.push([t, k]); });
      expect(sent[0][0]).toBe('🔎 *Why is this here?* $54.20 kroger\n\nTap one to see its story.');
      expect(sent[0][1].inline_keyboard[0][0]).toEqual({
        text: 'Oct 4 · KROGER #415 · -$54.20 · PNC Checking', callback_data: 'cz:wy:tact-1:s0:$54.20 kroger',
      });
    });

    it('asks which transaction when sent bare', async () => {
      const { client } = clientFor();
      const { sent, reply } = collector();
      await buildTelegramCommandHandler(client)({ command: 'why', args: '' }, reply);
      expect(sent[0]).toBe('*Why is this here?*\nWhich transaction? Send a few words or an amount.');
    });

    it('cz:wy: taps reach the why menu, not the transaction menu', async () => {
      vi.mocked(getNativeTxSearchRows).mockReturnValueOnce([kroger]);
      const { client } = clientFor();
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: 'cz:wy:s0:kroger', chatId: 1, messageId: 2 }, ui);
      expect((ui.edit.mock.calls[0] as unknown as [string])[0]).toBe('🔎 *Why is this here?* kroger\n\nTap one to see its story.');
    });

    it.each(['2026-10-09T00:00:00+00:00', '2026-10-09T23:30:00-04:00'])('Remove on a story dated %s skips it and deletes it over REST', async (rowDate) => {
      const { client, secrets } = clientFor([['account_mapping', JSON.stringify({ 'sfin-1': 'wf-1' })]]);
      const dup = {
        id: 'dup-1', accountId: 'wf-1', accountName: 'PNC Checking', activityType: 'DEPOSIT', date: rowDate, amount: '600',
        currency: 'USD', comment: 'MOBILE DEPOSIT · TRN-600', sourceGroupId: null, metadata: null,
      };
      client.getAccounts = vi.fn(async () => [{ id: 'wf-1', accountType: 'CASH' }]);
      client.searchActivities = vi.fn(async (b: { activityIdFilter?: string[] }) => [dup].filter((r) => b.activityIdFilter?.includes(r.id)));
      client.saveMany = vi.fn(async () => ({ created: [], updated: [], errors: [] }));
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: 'cz:wy:ddup-1', chatId: 1, messageId: 2 }, ui);
      const confirm = (ui.edit.mock.calls[0] as unknown as [string, { inline_keyboard: { callback_data: string }[][] }])[1];
      const removeData = confirm.inline_keyboard.flat().map((b) => b.callback_data).find((d) => d.startsWith('cz:wy:D'))!;
      ui.edit.mockClear();
      await deps.onMenuCallback!({ data: removeData, chatId: 1, messageId: 2 }, ui);
      expect(JSON.parse(secrets.get('skipped_transactions')!)).toEqual([expect.objectContaining({ account: 'sfin-1', txId: 'TRN-600' })]);
      expect(client.saveMany).toHaveBeenCalledWith(expect.objectContaining({ deleteIds: ['dup-1'] }));
      expect((ui.edit.mock.calls[0] as unknown as [string])[0]).toBe(`🔎 ${escapeMarkdown("Removed. The bank feed won't import it again — Undo in the change log puts it back.")}`);
    });
  });

  describe('/audit', () => {
    const NAME = "Joe's *Visa*_[1]";
    const offAccount = (): Array<[string, string]> => [
      ['account_mapping', JSON.stringify({ 'sfin-1': 'wf-1', 'sfin-2': 'wf-2' })],
      ['account_balances', JSON.stringify({
        'sfin-1': { balance: 3475.23, currency: 'USD', date: 1_760_000_000, drift: 13, measured: true },
        'sfin-2': { balance: 100, currency: 'USD', date: 1_760_000_000, drift: null, measured: true },
      })],
      ['account_names', JSON.stringify({ 'sfin-1': NAME, 'sfin-2': 'Save' })],
    ];
    const ui = () => ({ edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) });

    it('replies with the menu, Health counted from the database', async () => {
      const { client } = clientFor();
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'audit', args: '' }, async (t, k) => { sent.push([t, k]); });
      expect(sent[0][0].startsWith('🔎 *Audit*\n')).toBe(true);
      expect(sent[0][1].inline_keyboard.flat().map((b: any) => b.callback_data)).toEqual(['cz:au:b', 'cz:au:h', 'cz:au:i']);
      expect(sent[0][1].inline_keyboard[2][0].text).toBe('Health (0)');
    });

    it("says so when Wealthfolio can't be reached", async () => {
      const client = { getAddonSecret: vi.fn(async () => { throw new Error('ECONNREFUSED'); }), setAddonSecret: vi.fn() } as any;
      const { sent, reply } = collector();
      await buildTelegramCommandHandler(client)({ command: 'audit', args: '' }, reply);
      expect(sent).toEqual(["Couldn't reach Wealthfolio — try again."]);
    });

    it('cz:au: taps reach the audit menu, not the transaction menu', async () => {
      const { client } = clientFor();
      const deps = buildTelegramListenerDeps(client);
      const u = ui();
      await deps.onMenuCallback!({ data: 'cz:au:i', chatId: 1, messageId: 2 }, u);
      expect((u.edit.mock.calls[0] as unknown as [string])[0]).toBe('🔎 *Health*\nNothing the add-on checks for: no incomplete transfers, late starting balances or $CASH rows.');
    });

    it('/status puts a 🔎 under each account that is off: the bank name escaped in the text, raw on the button', async () => {
      const { client } = clientFor(offAccount());
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'status', args: '' }, async (t, k) => { sent.push([t, k]); });
      expect(sent[0][0]).toContain(`${escapeMarkdown(NAME)}: $3,475 · $13 off`);
      expect(sent[0][0]).not.toContain(NAME);
      expect(sent[0][1]).toEqual({ inline_keyboard: [[{ text: `🔎 ${NAME}`, callback_data: `cz:au:s${findingHandle('wf-1')}` }]] });
    });

    it('/status with nothing off replies as it always did, without a keyboard', async () => {
      const { client } = clientFor(offAccount().filter(([k]) => k !== 'account_balances').concat([['account_balances', JSON.stringify({
        'sfin-1': { balance: 1, currency: 'USD', date: 1_760_000_000, drift: null, measured: true },
      })]]));
      const calls: unknown[][] = [];
      await buildTelegramCommandHandler(client)({ command: 'status', args: '' }, async (...args: unknown[]) => { calls.push(args); });
      expect(calls[0]).toHaveLength(1);
    });

    it('the 🔎 opens why that account is off as a new message, a failed read saying so', async () => {
      const { client } = clientFor(offAccount());
      const deps = buildTelegramListenerDeps(client);
      const u = ui();
      await deps.onMenuCallback!({ data: `cz:au:s${findingHandle('wf-1')}`, chatId: 1, messageId: 2 }, u);
      expect(u.edit).not.toHaveBeenCalled();
      const [text] = u.send.mock.calls[0] as unknown as [string];
      expect(text.startsWith(`🔎 *Balance*\n${escapeMarkdown(NAME)}\nBank: $3,475.23`)).toBe(true);
      // This fake client has no valuations: Wealthfolio's figure is unknown, and the reply says why.
      expect(text).toContain("⚠️ Couldn't read Wealthfolio's balances, so cash accounts aren't compared.");
    });

    it('Link on the Health list re-reads both rows over REST and links them through the sync’s linker', async () => {
      const { getNativeAuditLedger } = await import('./sqlite-audit.js');
      const leg = (over: Record<string, unknown>) => ({
        accountId: 'wf-1', date: '2026-10-04', currency: 'USD', rawType: 'TRANSFER_OUT', type: 'TRANSFER_OUT', status: 'POSTED', absCents: 60000,
        group: '', assetId: '', external: false, phantomCash: false, notes: 'TRANSFER TO SAVE · TRN-1', ...over,
      });
      const ledger = {
        accounts: [{ id: 'wf-1', name: 'Checking', type: 'CASH', archived: false }, { id: 'wf-2', name: 'Save', type: 'CASH', archived: false }],
        rows: [leg({ id: 'out-1' }), leg({ id: 'in-1', accountId: 'wf-2', rawType: 'DEPOSIT', type: 'DEPOSIT', date: '2026-10-05', notes: 'FROM CHECKING · TRN-2' })],
      };
      // The list's read and the tap's read see the pair; the read after the link sees it gone.
      vi.mocked(getNativeAuditLedger).mockReturnValueOnce(ledger as any).mockReturnValueOnce(ledger as any);
      const { client } = clientFor([['account_mapping', JSON.stringify({ 'sfin-1': 'wf-1', 'sfin-2': 'wf-2' })]]);
      const stored = [
        { id: 'out-1', accountId: 'wf-1', activityType: 'TRANSFER_OUT', date: '2026-10-04T00:00:00+00:00', amount: '600', currency: 'USD', comment: 'TRANSFER TO SAVE · TRN-1', sourceGroupId: null, metadata: null },
        { id: 'in-1', accountId: 'wf-2', activityType: 'DEPOSIT', date: '2026-10-05T00:00:00+00:00', amount: '600', currency: 'USD', comment: 'FROM CHECKING · TRN-2', sourceGroupId: null, metadata: null },
      ];
      client.getAccounts = vi.fn(async () => [{ id: 'wf-1', accountType: 'CASH' }, { id: 'wf-2', accountType: 'CASH' }]);
      client.searchActivities = vi.fn(async (b: { activityIdFilter?: string[] }) => stored.filter((r) => b.activityIdFilter?.includes(r.id)));
      client.saveMany = vi.fn(async (req: { creates?: Array<Record<string, unknown>> }) => ({
        created: (req.creates ?? []).map((w, i) => ({ id: `new-${i}`, accountId: w.accountId, comment: w.comment, sourceGroupId: w.sourceGroupId })),
        updated: [], errors: [],
      }));
      const deps = buildTelegramListenerDeps(client);
      const u = ui();
      await deps.onMenuCallback!({ data: 'cz:au:i', chatId: 1, messageId: 2 }, u);
      const [, kb] = u.edit.mock.calls[0] as unknown as [string, { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }];
      const link = kb.inline_keyboard.flat().find((b) => b.text === 'Link 1')!.callback_data;
      await deps.onMenuCallback!({ data: link, chatId: 1, messageId: 2 }, u);
      expect(client.searchActivities).toHaveBeenCalledWith({ page: 0, pageSize: 1, activityIdFilter: ['out-1'] });
      expect(client.saveMany.mock.calls[0][0]).toMatchObject({ deleteIds: ['out-1', 'in-1'] });
      expect((client.saveMany.mock.calls[1][0] as { creates: Array<Record<string, unknown>> }).creates.map((w) => w.activityType)).toEqual(['TRANSFER_OUT', 'TRANSFER_IN']);
      expect((u.edit.mock.calls[1] as unknown as [string])[0].startsWith('🔎 *Health*\nLinked.\n')).toBe(true);
      // The re-rendered list no longer offers the linked pair.
      const [after, afterKb] = u.edit.mock.calls[1] as unknown as [string, { inline_keyboard: Array<Array<{ text: string }>> }];
      expect(after).not.toContain('Likely the other half');
      expect(afterKb.inline_keyboard.flat().some((b) => b.text.startsWith('Link'))).toBe(false);
    });
  });

  describe("Telegram's fixes and the companion's own sync", () => {
    const ui = () => ({ edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) });
    /** A sync holding the companion's slot until `end()`. */
    const occupy = () => {
      const deferred = createDeferred<SyncResult>();
      const sync = runCompanionSyncExclusive(() => deferred.promise);
      return { end: async () => { deferred.resolve(FAKE_SYNC_RESULT); await sync.result; } };
    };
    const dup = {
      id: 'dup-1', accountId: 'wf-1', accountName: 'PNC Checking', activityType: 'DEPOSIT', date: '2026-10-09T00:00:00+00:00', amount: '600',
      currency: 'USD', comment: 'MOBILE DEPOSIT · TRN-600', sourceGroupId: null, metadata: null,
    };
    /** A client whose one row can be removed, and the Remove button its confirm screen carries. */
    const removable = async (saveMany = vi.fn(async (_req: unknown) => ({ created: [], updated: [], errors: [] }))) => {
      const { client, secrets } = clientFor([['account_mapping', JSON.stringify({ 'sfin-1': 'wf-1' })]]);
      client.getAccounts = vi.fn(async () => [{ id: 'wf-1', accountType: 'CASH' }]);
      client.searchActivities = vi.fn(async (b: { activityIdFilter?: string[] }) => [dup].filter((r) => b.activityIdFilter?.includes(r.id)));
      client.saveMany = saveMany;
      const deps = buildTelegramListenerDeps(client);
      const u = ui();
      await deps.onMenuCallback!({ data: 'cz:wy:ddup-1', chatId: 1, messageId: 2 }, u);
      const confirm = (u.edit.mock.calls[0] as unknown as [string, { inline_keyboard: { callback_data: string }[][] }])[1];
      const removeData = confirm.inline_keyboard.flat().map((b) => b.callback_data).find((d) => d.startsWith('cz:wy:D'))!;
      u.edit.mockClear();
      return { client, secrets, deps, u, removeData };
    };

    it('Remove for good refuses while the companion syncs, and writes nothing', async () => {
      const r = await removable();
      const sync = occupy();
      try {
        await r.deps.onMenuCallback!({ data: r.removeData, chatId: 1, messageId: 2 }, r.u);
        expect((r.u.edit.mock.calls[0] as unknown as [string])[0]).toContain(`⚠️ ${escapeMarkdown(FIX_SYNC_RUNNING)}`);
        expect(r.client.saveMany).not.toHaveBeenCalled();
        expect(r.secrets.has('skipped_transactions')).toBe(false);
      } finally {
        await sync.end();
      }
    });

    it('Link refuses while the companion syncs, and writes nothing', async () => {
      const { getNativeAuditLedger } = await import('./sqlite-audit.js');
      const leg = (over: Record<string, unknown>) => ({
        accountId: 'wf-1', date: '2026-10-04', currency: 'USD', rawType: 'TRANSFER_OUT', type: 'TRANSFER_OUT', status: 'POSTED', absCents: 60000,
        group: '', assetId: '', external: false, phantomCash: false, notes: 'TRANSFER TO SAVE · TRN-1', ...over,
      });
      const ledger = {
        accounts: [{ id: 'wf-1', name: 'Checking', type: 'CASH', archived: false }, { id: 'wf-2', name: 'Save', type: 'CASH', archived: false }],
        rows: [leg({ id: 'out-1' }), leg({ id: 'in-1', accountId: 'wf-2', rawType: 'DEPOSIT', type: 'DEPOSIT', date: '2026-10-05', notes: 'FROM CHECKING · TRN-2' })],
      };
      vi.mocked(getNativeAuditLedger).mockReturnValueOnce(ledger as any).mockReturnValueOnce(ledger as any).mockReturnValueOnce(ledger as any);
      const { client } = clientFor([['account_mapping', JSON.stringify({ 'sfin-1': 'wf-1', 'sfin-2': 'wf-2' })]]);
      client.getAccounts = vi.fn(async () => [{ id: 'wf-1', accountType: 'CASH' }, { id: 'wf-2', accountType: 'CASH' }]);
      client.searchActivities = vi.fn(async () => []);
      client.saveMany = vi.fn(async () => ({ created: [], updated: [], errors: [] }));
      const deps = buildTelegramListenerDeps(client);
      const u = ui();
      await deps.onMenuCallback!({ data: 'cz:au:i', chatId: 1, messageId: 2 }, u);
      const [, kb] = u.edit.mock.calls[0] as unknown as [string, { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }];
      const link = kb.inline_keyboard.flat().find((b) => b.text === 'Link 1')!.callback_data;
      const sync = occupy();
      try {
        await deps.onMenuCallback!({ data: link, chatId: 1, messageId: 2 }, u);
        expect(u.answer).toHaveBeenCalledWith(FIX_SYNC_RUNNING);
        expect((u.edit.mock.calls[1] as unknown as [string])[0].startsWith(`🔎 *Health*\n${escapeMarkdown(FIX_SYNC_RUNNING)}\n`)).toBe(true);
        expect(client.searchActivities).not.toHaveBeenCalled();
        expect(client.saveMany).not.toHaveBeenCalled();
      } finally {
        await sync.end();
      }
    });

    it('"Not a transfer" refuses while the companion syncs and writes nothing, then writes once it ends (1.65 C)', async () => {
      const { client, secrets } = clientFor();
      const fix = { txKey: 'sfin-1\u0000TRN-9', label: 'WIRE TRANSFER TO ACME LLC' };
      const sync = occupy();
      try {
        expect(await markNotTransferExclusive(client, fix, new Date(2026, 9, 19, 9, 0, 0))).toEqual({ refused: FIX_SYNC_RUNNING });
        expect(client.setAddonSecret).not.toHaveBeenCalled();
        expect(secrets.size).toBe(0);
      } finally {
        await sync.end();
      }
      expect(await markNotTransferExclusive(client, fix, new Date(2026, 9, 19, 9, 0, 0))).toBeUndefined();
      expect(client.setAddonSecret).toHaveBeenCalledTimes(1);
    });

    it('/changes Undo and Redo of a payback refuse while the companion syncs, and write nothing (PB-I m5)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 9, 12, 8, 0, 0));
      onTestFinished(() => { vi.useRealTimers(); });
      const filed = stampChange(paybackFiledChange({
        account: { sfinId: 'sfin-1', wfId: 'wf-1', name: 'Checking' }, txKeys: ['sfin-1\u0000TRN-7'], activityId: 'act-7',
        description: 'VENMO CASHOUT', amountCents: 1400, date: '2026-10-09', subtypeBefore: null, categoryId: 'cat-fun', categoryName: 'Entertainment',
      }), 'companion', new Date(2026, 9, 12, 7, 30, 0));
      const { client, secrets } = clientFor([[
        'change_log.companion.2026-10',
        JSON.stringify({ v: 1, writer: 'companion', month: '2026-10', entries: [filed], gaps: [] }),
      ]]);
      client.saveMany = vi.fn(async () => ({ created: [], updated: [], errors: [] }));
      const deps = buildTelegramListenerDeps(client);
      const back = { kind: 'list', page: 0, background: false } as const;
      const sync = occupy();
      try {
        for (const action of ['u', 'r'] as const) {
          const u = ui();
          await deps.onMenuCallback!({ data: changesData({ kind: 'act', action, entry: findingHandle(filed.id), back }), chatId: 1, messageId: 2 }, u);
          expect((u.edit.mock.calls[0] as unknown as [string])[0]).toContain(`⚠️ ${escapeMarkdown(FIX_SYNC_RUNNING)}`);
        }
        expect(client.saveMany).not.toHaveBeenCalled();
        expect(secrets.has('sync_overrides')).toBe(false);
      } finally {
        await sync.end();
      }
    });

    it("/changes Undo of a removal refuses while the companion syncs; another entry's Undo is not held up", async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 9, 12, 8, 0, 0));
      onTestFinished(() => { vi.useRealTimers(); });
      const removal = stampChange(transactionRemovedChange({
        account: { sfinId: 'sfin-1', wfId: 'wf-1', name: 'PNC Checking' }, txKeys: ['sfin-1\u0000TRN-600'], addedKeys: ['sfin-1\u0000TRN-600'],
        activityId: 'dup-1', description: 'MOBILE DEPOSIT', amountCents: 60000, date: '2026-10-09',
        payload: { accountId: 'wf-1', activityType: 'DEPOSIT', activityDate: '2026-10-09', symbol: { symbol: '$CASH-USD' }, amount: 600, currency: 'USD', comment: dup.comment },
      }), 'companion', new Date(2026, 9, 12, 7, 30, 0));
      const filed = stampChange(categoryFiledChange({
        actor: 'you', account: { name: 'Checking' }, activityId: 'a1', description: 'VENMO *J SMITH', amountCents: -650,
        before: null, after: { categoryId: 'cat-din', categoryName: 'Dining' },
      }), 'companion', new Date(2026, 9, 12, 7, 0, 0));
      const { client } = clientFor([[
        'change_log.companion.2026-10',
        JSON.stringify({ v: 1, writer: 'companion', month: '2026-10', entries: [removal, filed], gaps: [] }),
      ]]);
      client.saveMany = vi.fn(async () => ({ created: [], updated: [], errors: [] }));
      const deps = buildTelegramListenerDeps(client);
      const back = { kind: 'list', page: 0, background: false } as const;
      const sync = occupy();
      try {
        const u = ui();
        await deps.onMenuCallback!({ data: changesData({ kind: 'act', action: 'u', entry: findingHandle(removal.id), back }), chatId: 1, messageId: 2 }, u);
        expect((u.edit.mock.calls[0] as unknown as [string])[0]).toContain(`⚠️ ${escapeMarkdown(FIX_SYNC_RUNNING)}`);
        expect(client.saveMany).not.toHaveBeenCalled();
        const v = ui();
        await deps.onMenuCallback!({ data: changesData({ kind: 'act', action: 'u', entry: findingHandle(filed.id), back }), chatId: 1, messageId: 2 }, v);
        expect((v.edit.mock.calls[0] as unknown as [string])[0]).not.toContain(escapeMarkdown(FIX_SYNC_RUNNING));
      } finally {
        await sync.end();
      }
    });

    it('a sync waits for a running Remove, then starts', async () => {
      const deleting = createDeferred<void>();
      const r = await removable(vi.fn(async (req: any) => {
        if (req.deleteIds?.length) await deleting.promise;
        return { created: [], updated: [], errors: [] };
      }));
      const tap = r.deps.onMenuCallback!({ data: r.removeData, chatId: 1, messageId: 2 }, r.u);
      await waitFor('the delete to start', () => r.client.saveMany.mock.calls.length > 0);
      const runner = vi.fn(async () => FAKE_SYNC_RESULT);
      const sync = runCompanionSyncExclusive(runner);
      expect(sync.started).toBe(true);
      await new Promise((res) => setTimeout(res, 10));
      expect(runner).not.toHaveBeenCalled();
      deleting.resolve();
      await tap;
      await sync.result;
      expect(runner).toHaveBeenCalledTimes(1);
      expect((r.u.edit.mock.calls[0] as unknown as [string])[0]).toBe(`🔎 ${escapeMarkdown("Removed. The bank feed won't import it again — Undo in the change log puts it back.")}`);
    });
  });

  describe('/forecast (project 5)', () => {
    const AT = new Date('2026-10-14T18:00:00.000Z');
    const FORECAST = JSON.stringify({
      v: 1, at: AT.toISOString(), ok: true, cashCents: 248107, lowCents: 124000, lowDate: '2026-11-13',
      days: 30, basedOnMonths: 3, dailySpendCents: 4210,
      accounts: [{ name: "Joe's *Checking*", cents: 248107, asOf: '2026-10-14' }],
      bills: [{ name: 'SQ *COFFEE_CLUB', date: '2026-10-20', cents: 450 }],
    });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-14T19:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('replies with the forecast, bank text escaped and kept out of every entity, and no buttons', async () => {
      const { client } = clientFor([['cash_forecast', FORECAST]]);
      const calls: unknown[][] = [];
      await buildTelegramCommandHandler(client)({ command: 'forecast', args: '' }, async (...args: unknown[]) => { calls.push(args); });
      expect(calls[0]).toHaveLength(1);
      const text = calls[0][0] as string;
      expect(text.startsWith('Next 30 days: $1,240 left at the low point (Nov 13) if nothing comes in.\n\nCash today: $2,481.07\n')).toBe(true);
      expect(text).toContain("\nJoe's \\*Checking\\* · $2,481.07\n");
      expect(text).toContain('\n*Bills it counts*\nOct 20 · SQ \\*COFFEE\\_CLUB · $4.50\n');
      expect(text).toContain('(your last 3 months).');
    });

    it('stays within the 4096-character limit with twenty long-named bills and accounts', async () => {
      const long = JSON.stringify({
        ...JSON.parse(FORECAST),
        accounts: Array.from({ length: 6 }, (_, i) => ({ name: `Joe's *Very_Long* Account Name ${i} `.repeat(3), cents: 100000 + i, asOf: '2026-10-14' })),
        bills: Array.from({ length: 20 }, (_, i) => ({ name: `SQ *LONG_BILL_NAME_${i} `.repeat(4), date: '2026-10-20', cents: 450 + i })),
      });
      const { client } = clientFor([['cash_forecast', long]]);
      const [text] = await run(client, 'forecast');
      expect(text.length).toBeLessThanOrEqual(4096);
      expect(text).toContain('*Bills it counts*');
    });

    it('says the forecast arrives with the next sync before the first publish', async () => {
      const { client } = clientFor();
      expect(await run(client, 'forecast')).toEqual(["The forecast arrives with the companion's next sync."]);
    });

    it("says so when Wealthfolio can't be reached", async () => {
      const client = { getAddonSecret: vi.fn(async () => { throw new Error('ECONNREFUSED'); }), setAddonSecret: vi.fn() } as any;
      expect(await run(client, 'forecast')).toEqual(["Couldn't reach Wealthfolio — try again."]);
    });
  });

  describe('/budgets', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-14T15:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** One read's worth of the database: Spending on, $1,260 of groceries over Jul-Sep, history from January. */
    const spendingOnce = () => {
      vi.mocked(getNativeAuditSettings).mockReturnValueOnce({
        timezone: 'America/New_York', excludedCategoryIds: [], categoryParents: {}, spendingOn: true, spendingAccountIds: ['wf-1'],
      });
      vi.mocked(getNativeBudgetSpend).mockReturnValueOnce([{ month: '2026-09', category: 'Groceries', accountId: 'wf-1', amount: 1260 }]);
      vi.mocked(getNativeSpendingHistoryStart).mockReturnValueOnce('2026-01-01');
      vi.mocked(getNativeSpendingCategories).mockReturnValueOnce([{ id: 'cat-gro', name: 'Groceries', parentId: null, parentName: null }]);
    };
    const budgetClient = () => {
      const { client, secrets } = clientFor();
      client.getBudgetTargets = vi.fn(async () => ({ enabled: true, targets: [] }));
      client.setDefaultBudgetTarget = vi.fn(async (categoryId: string, amountCents: number) => ({
        id: `bt-${categoryId}`, periodKey: 'default', targetType: 'category', taxonomyId: 'spending_categories', categoryId, amountCents,
      }));
      return { client, secrets };
    };

    it('replies with the suggestions, every one picked', async () => {
      spendingOnce();
      const { client } = budgetClient();
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'budgets', args: '' }, async (t, k) => { sent.push([t, k]); });
      expect(sent[0][0].startsWith('*Suggested budgets*\n')).toBe(true);
      expect(sent[0][0]).toContain('\nGroceries $420\n');
      expect(sent[0][1].inline_keyboard.flat().map((b: any) => b.text)).toEqual(['✓ Groceries $420', 'Apply all (1)']);
    });

    it("says so when Wealthfolio's Spending tracker is off", async () => {
      const { client } = budgetClient();
      const { sent, reply } = collector();
      await buildTelegramCommandHandler(client)({ command: 'budgets', args: '' }, reply);
      expect(sent).toEqual(["Wealthfolio's Spending tracker is off, so it has no budgets — turn it on in Wealthfolio first."]);
    });

    it('cz:bg: taps reach the budgets menu, not the transaction menu: Apply sets the budget and logs it for Undo', async () => {
      spendingOnce();
      spendingOnce();
      const { client, secrets } = budgetClient();
      const sent: Array<[string, any]> = [];
      await buildTelegramCommandHandler(client)({ command: 'budgets', args: '' }, async (t, k) => { sent.push([t, k]); });
      const applyAll = sent[0][1].inline_keyboard.flat().find((b: any) => b.text === 'Apply all (1)').callback_data;
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: applyAll, chatId: 1, messageId: 2 }, ui);
      expect(client.setDefaultBudgetTarget).toHaveBeenCalledWith('cat-gro', 42000);
      expect((ui.edit.mock.calls[0] as unknown as [string])[0]).toBe('Setting 1 budget…');
      expect((ui.edit.mock.calls.at(-1) as unknown as [string])[0]).toBe('*Budgets*\n✓ Groceries: $420 a month\n\nUndo any of these from /changes.');
      const bucket = JSON.parse(secrets.get('change_log.companion.2026-10')!);
      expect(bucket.entries).toEqual([expect.objectContaining({
        kind: 'budget-set', actor: 'you', summary: 'Set a $420.00 monthly budget for Groceries', after: expect.objectContaining({ targetId: 'bt-cat-gro' }),
      })]);
    });
  });

  describe('subscription questions (1.60)', () => {
    const SUB_CUBE = JSON.stringify({
      version: 1, asOf: '2026-10-12T06:00:00.000Z', months: ['2026-10'], categories: [], accounts: [],
      spend: [[]], uncategorized: [[]], income: [[]], budgets: [[]], merchants: [[]], feesInterest: [0],
      netWorth: [null], liquid: [null], pool: null,
      subscriptions: [{
        name: 'SPOTIFY', monthlyCents: 1199, count: 5, lastDate: '2026-09-15', lastCents: 1199, prevCents: 1199,
        creep: false, kind: 'subscription', recent: [{ date: '2026-09-15', cents: 1199 }],
      }],
    });
    const atMorning = async (fn: () => Promise<void>) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 9, 12, 9, 0, 0));
      try { await fn(); } finally { vi.useRealTimers(); }
    };

    it('adds a subscription through the questions, then offers the list', async () => {
      const { client, secrets } = clientFor([['report_cube', SUB_CUBE]]);
      await atMorning(async () => {
        const asks = buildAskSessions(client, buildCategorizeController(client));
        const sent: Array<[string, any]> = [];
        const send = async (t: string, k?: any) => { sent.push([t, k]); };
        await asks.start('sub-add', send);
        for (const answer of ['Hulu', '9.99', 'Monthly', 'Oct 20', '3d']) await asks.onText(answer, send);
        const save = sent[sent.length - 1][1].inline_keyboard.flat().find((b: any) => b.text === '✅ Save').callback_data;
        await asks.onCallback({ data: save }, { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send });
        const doc = JSON.parse(secrets.get('subscription_prefs')!);
        expect(doc.manual).toEqual([{ id: expect.stringMatching(/^[0-9a-z]{8}$/), name: 'Hulu', cents: 999, cadence: 'monthly', nextDate: '2026-10-20' }]);
        expect(doc.remind).toEqual({ [`m:${doc.manual[0].id}`]: 3 });
        expect(sent[sent.length - 1]).toEqual([
          '✍️ Added Hulu — $9.99 a month, next charge Oct 20.',
          { inline_keyboard: [[{ text: '💳 Subscriptions', callback_data: 'cz:sb:o' }]] },
        ]);
      });
    });

    it('renames from the detail button; the reply carries an Undo that puts the old name back', async () => {
      const { client, secrets } = clientFor([['report_cube', SUB_CUBE]]);
      await atMorning(async () => {
        const deps = buildTelegramListenerDeps(client);
        const sent: Array<[string, any]> = [];
        const reply = async (t: string, k?: any) => { sent.push([t, k]); };
        const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: reply };
        await deps.onMenuCallback!({ data: `cz:ak:go:sub-rename:${findingHandle('SPOTIFY')}`, chatId: 1, messageId: 2 }, ui);
        expect(sent[0][0]).toBe('*Rename*\nNew name for SPOTIFY?');
        await deps.onText!('Spotify Premium', reply, { privateChat: true });
        expect(JSON.parse(secrets.get('subscription_prefs')!)).toMatchObject({ names: { SPOTIFY: 'Spotify Premium' }, prevNames: { SPOTIFY: null } });
        const [text, kb] = sent[sent.length - 1];
        expect(text).toBe('✏️ Renamed SPOTIFY to Spotify Premium.');
        const undo = kb.inline_keyboard.flat().find((b: any) => b.text === '↩ Undo').callback_data;
        expect(undo).toBe(`cz:sb:un:${findingHandle('SPOTIFY')}`);
        await deps.onMenuCallback!({ data: undo, chatId: 1, messageId: 3 }, ui);
        expect(JSON.parse(secrets.get('subscription_prefs')!).names).toEqual({});
      });
    });

    it('a rename button whose entry has gone says so instead of asking', async () => {
      const { client } = clientFor([['report_cube', SUB_CUBE]]);
      const deps = buildTelegramListenerDeps(client);
      const sent: string[] = [];
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: async (t: string) => { sent.push(t); } };
      await deps.onMenuCallback!({ data: 'cz:ak:go:sub-rename:deadbeef', chatId: 1, messageId: 2 }, ui);
      expect(sent).toEqual(['That one is gone now — send /subscriptions for the current list.']);
    });

    it('a corrupt document stops the add before the first question', async () => {
      const { client } = clientFor([['subscription_prefs', '{"v":1,"hidden":']]);
      const asks = buildAskSessions(client, buildCategorizeController(client));
      const { sent, reply } = collector();
      await asks.start('sub-add', reply);
      expect(sent).toEqual(["Couldn't read your subscription settings — nothing was changed."]);
    });

    it('a document that turns corrupt while the questions run is answered, not overwritten', async () => {
      const { client, secrets } = clientFor([['report_cube', SUB_CUBE]]);
      await atMorning(async () => {
        const asks = buildAskSessions(client, buildCategorizeController(client));
        const sent: Array<[string, any]> = [];
        const send = async (t: string, k?: any) => { sent.push([t, k]); };
        await asks.start('sub-add', send);
        for (const answer of ['Hulu', '9.99', 'Monthly', 'Oct 20', 'No']) await asks.onText(answer, send);
        secrets.set('subscription_prefs', '{"v":1,"hidden":');
        const save = sent[sent.length - 1][1].inline_keyboard.flat().find((b: any) => b.text === '✅ Save').callback_data;
        await asks.onCallback({ data: save }, { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send });
        expect(sent[sent.length - 1][0]).toBe("Couldn't read your subscription settings — nothing was changed.");
        expect(secrets.get('subscription_prefs')).toBe('{"v":1,"hidden":');
      });
    });

    it('an edit the parser would reject says nothing was saved instead of a generic failure', async () => {
      const { client, secrets } = clientFor([['report_cube', SUB_CUBE]]);
      await atMorning(async () => {
        const asks = buildAskSessions(client, buildCategorizeController(client));
        const sent: Array<[string, any]> = [];
        const send = async (t: string, k?: any) => { sent.push([t, k]); };
        await asks.start('sub-add', send);
        for (const answer of ['Hulu', '9.99', 'Monthly', 'Oct 20', 'No']) await asks.onText(answer, send);
        const mod = await import('../../shared/subscription-prefs.js');
        const spy = vi.spyOn(mod, 'editSubscriptionPrefs').mockRejectedValueOnce(new mod.SubscriptionPrefsInvalidError());
        try {
          const save = sent[sent.length - 1][1].inline_keyboard.flat().find((b: any) => b.text === '✅ Save').callback_data;
          await asks.onCallback({ data: save }, { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send });
        } finally { spy.mockRestore(); }
        expect(sent[sent.length - 1][0]).toBe("Couldn't save that — nothing was changed.");
        expect(secrets.has('subscription_prefs')).toBe(false);
      });
    });
  });
});

describe('buildTelegramListenerDeps', () => {
  const configured = JSON.stringify({ botToken: 'tok', chatId: '4242', enabled: true });

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    delete process.env.WEALTHFOLIO_API_KEY;
  });

  const clientWith = (impl: (key: string) => Promise<string | null>) => ({
    login: vi.fn(async () => {}),
    getAddonSecret: vi.fn(async (_a: string, k: string) => impl(k)),
    setAddonSecret: vi.fn(async () => {}),
  } as any);

  it('reads the config and authenticates once, reusing the session while it is fresh', async () => {
    const client = clientWith(async (k) => (k === 'telegram_config' ? configured : null));
    const deps = buildTelegramListenerDeps(client);

    await expect(deps.readConfig()).resolves.toEqual({ botToken: 'tok', chatId: '4242', botName: undefined });
    await deps.readConfig();

    // One login for two cycles: the loop wakes every ~50s and a login per wake
    // would be ~1,700 pointless authentications a day.
    expect(client.login).toHaveBeenCalledTimes(1);
  });

  it('reports an unreadable telegram_config as an auth/connectivity failure, never as "not configured"', async () => {
    // Returning null here is what the listener treats as "no Telegram
    // configuration yet": it logs that ONCE and idles forever, which is exactly
    // the healthy-looking silent bot this must not become.
    const client = clientWith(async () => { throw new Error('getAddonSecret failed: 401'); });
    const deps = buildTelegramListenerDeps(client);

    await expect(deps.readConfig()).rejects.toThrow(/could not read telegram_config/);
    await expect(deps.readConfig()).rejects.toThrow(/not a missing configuration/);
  });

  it('re-authenticates on the very next cycle after a failed read, rather than waiting out the session window', async () => {
    const client = clientWith(async () => { throw new Error('getAddonSecret failed: 401'); });
    const deps = buildTelegramListenerDeps(client);

    await expect(deps.readConfig()).rejects.toThrow();
    await expect(deps.readConfig()).rejects.toThrow();

    // An expired token is the likeliest cause, so the session is discarded and
    // retried immediately — not cached as fresh for another 30 minutes.
    expect(client.login).toHaveBeenCalledTimes(2);
  });

  it('names the missing credential and keeps retrying when there is nothing to log in with', async () => {
    // Startup validation already proved one of the three credentials was set, so
    // this state means WEALTHFOLIO_PASSWORD_FILE is unreadable right now — and
    // `resolvePassword` re-reads it from disk every call, so it can come back.
    delete process.env.WEALTHFOLIO_PASSWORD;
    const client = clientWith(async () => configured);
    const deps = buildTelegramListenerDeps(client);

    await expect(deps.readConfig()).rejects.toThrow(/no Wealthfolio password/i);
    await expect(deps.readConfig()).rejects.toThrow(/no Wealthfolio password/i);
    expect(client.getAddonSecret).not.toHaveBeenCalled();
  });

  it('still reports a genuinely absent configuration as null, so the listener idles quietly', async () => {
    const client = clientWith(async () => null);
    const deps = buildTelegramListenerDeps(client);

    await expect(deps.readConfig()).resolves.toBeNull();
  });

  it('treats a disabled Telegram config as unconfigured', async () => {
    const client = clientWith(async () => JSON.stringify({ botToken: 't', chatId: '1', enabled: false }));
    const deps = buildTelegramListenerDeps(client);

    await expect(deps.readConfig()).resolves.toBeNull();
  });

  it('reads and writes the stored update offset, treating junk as absent', async () => {
    const client = clientWith(async () => 'not a number');
    const deps = buildTelegramListenerDeps(client);
    await expect(deps.readOffset()).resolves.toBeNull();

    const numeric = clientWith(async () => '77');
    const numericDeps = buildTelegramListenerDeps(numeric);
    await expect(numericDeps.readOffset()).resolves.toBe(77);

    await numericDeps.writeOffset(78);
    expect(numeric.setAddonSecret).toHaveBeenCalledWith('simplefin-sync', 'telegram_update_offset', '78');
  });

  it('uses a sleep that cannot reject', async () => {
    const deps = buildTelegramListenerDeps(clientWith(async () => null));
    await expect(deps.sleep(1)).resolves.toBeUndefined();
  });
});

describe('undoTelegramDismissal', () => {
  it('removes only the tapped id, merging against a fresh re-read', async () => {
    // The mirror of the 1.10.1 test above: an undo is an id-REMOVAL delta, and
    // it must not take a dismissal the other writer made in between down with
    // it. A whole-object write of the stale snapshot minus one id would.
    const secrets = new Map<string, string>([
      ['uncategorized_dismissals', JSON.stringify({
        'act-1': RECENT_DISMISSAL, 'act-2': RECENT_DISMISSAL,
      })],
    ]);
    let ledgerReads = 0;
    const client: any = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => {
        if (k !== 'uncategorized_dismissals') return secrets.get(k) ?? null;
        ledgerReads += 1;
        const current = secrets.get(k)!;
        if (ledgerReads === 1) {
          secrets.set(k, JSON.stringify({ ...JSON.parse(current), 'act-addon': new Date().toISOString() }));
          return current;
        }
        return secrets.get(k)!;
      }),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };

    await undoTelegramDismissal(client, 'act-1');

    const written = JSON.parse(secrets.get('uncategorized_dismissals')!);
    expect(Object.keys(written).sort()).toEqual(['act-2', 'act-addon']);
  });

  it('writes nothing when the id was never dismissed', async () => {
    // A doubled tap, or Undo on a row the addon already restored. Idempotent,
    // and silent: there is nothing to confirm.
    const secrets = new Map<string, string>([
      ['uncategorized_dismissals', JSON.stringify({ 'act-1': RECENT_DISMISSAL })],
    ]);
    const client: any = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    };
    await undoTelegramDismissal(client, 'act-nope');
    expect(client.setAddonSecret).not.toHaveBeenCalled();
  });
});

describe('/dismissed', () => {
  const rows = [
    { activityId: 'a1', notes: 'Frame It Easy · TRN-1', amountCents: 8889, date: '2026-08-24', accountName: 'Robinhood' },
    { activityId: 'a2', notes: 'The Post · TRN-2', amountCents: 10574, date: '2026-08-22', accountName: 'Robinhood' },
  ];

  it('lists only rows the ledger holds, newest dismissal first, each with an Undo button', async () => {
    // The button-swap undo lives on the notice that was tapped; a notice that
    // has scrolled away has no way back. This is that way back.
    vi.mocked(getNativeUncategorizedSpending).mockReturnValueOnce(rows as any);
    const secrets = new Map<string, string>([
      ['uncategorized_dismissals', JSON.stringify({
        a1: '2026-08-24T10:00:00.000Z', a2: '2026-08-25T10:00:00.000Z',
      })],
    ]);
    const client: any = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    };
    const sent: Array<{ text: string; keyboard?: any }> = [];
    await buildTelegramCommandHandler(client)(
      { command: 'dismissed', args: '' },
      async (text: string, keyboard?: any) => { sent.push({ text, keyboard }); },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('*2 dismissed*');
    expect(sent[0].text).toContain('· Aug 24 —');
    const buttons = sent[0].keyboard.inline_keyboard.flat();
    // a2 was dismissed later, so it comes first — the most likely slip.
    expect(buttons.map((b: any) => b.callback_data)).toEqual(['u:a2', 'u:a1']);
    expect(buttons[0].text).toContain('↩ Undo: The Post');
    for (const b of buttons) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
  });

  it('says so plainly when nothing is dismissed', async () => {
    vi.mocked(getNativeUncategorizedSpending).mockReturnValueOnce(rows as any);
    const client: any = {
      getAddonSecret: vi.fn(async () => null),
      setAddonSecret: vi.fn(async () => {}),
    };
    const sent: Array<{ text: string; keyboard?: any }> = [];
    await buildTelegramCommandHandler(client)(
      { command: 'dismissed', args: '' },
      async (text: string, keyboard?: any) => { sent.push({ text, keyboard }); },
    );
    expect(sent[0].text).toContain('Nothing dismissed');
    expect(sent[0].keyboard).toBeUndefined();
  });

  it('formats an empty list without a keyboard and a full one with the row cap', () => {
    expect(formatDismissedReply([]).keyboard).toBeUndefined();
    const many = Array.from({ length: 12 }, (_, i) => ({
      activityId: `id-${i}`, description: `Row ${i}`, amountCents: 100, date: '2026-08-20', accountName: 'X',
    }));
    const out = formatDismissedReply(many);
    expect(out.text).toContain('*12 dismissed*');
    expect(out.text).toContain('more');
    expect(out.keyboard!.inline_keyboard.length).toBeLessThan(12);
  });
});

describe('applyTelegramDismissal', () => {
  const clientOver = (secrets: Map<string, string>) => ({
    getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
    setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
  } as any);

  it('merges onto a re-read ledger, so a dismissal written between the read and the write survives', async () => {
    // The 1.10.1 bug: a whole-object write from a snapshot read moments earlier
    // silently erased a dismissal the OTHER host made in between, and the row
    // reappeared as needing a category. Reading once and calling
    // `mergeDismissals(base, base, next)` would pass a test that only checks
    // "existing entries survive" — the merge has to be against a FRESH read to
    // mean anything, which is what this asserts.
    const secrets = new Map<string, string>([
      ['uncategorized_dismissals', JSON.stringify({ 'act-earlier': RECENT_DISMISSAL })],
    ]);
    let ledgerReads = 0;
    const client: any = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => {
        if (k !== 'uncategorized_dismissals') return secrets.get(k) ?? null;
        ledgerReads += 1;
        const current = secrets.get(k)!;
        if (ledgerReads === 1) {
          // The addon dismisses something of its own right after this read.
          secrets.set(k, JSON.stringify({ ...JSON.parse(current), 'act-addon': new Date().toISOString() }));
          return current;
        }
        return secrets.get(k)!;
      }),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };

    await applyTelegramDismissal(client, 'act-tapped');

    const written = JSON.parse(secrets.get('uncategorized_dismissals')!);
    expect(Object.keys(written).sort()).toEqual(['act-addon', 'act-earlier', 'act-tapped']);
    expect(written['act-earlier']).toBe(RECENT_DISMISSAL);
  });

  it('writes nothing at all when the id is already dismissed', async () => {
    const secrets = new Map<string, string>([
      ['uncategorized_dismissals', JSON.stringify({ 'act-1': RECENT_DISMISSAL })],
    ]);
    const client = clientOver(secrets);

    await applyTelegramDismissal(client, 'act-1');

    expect(client.setAddonSecret).not.toHaveBeenCalled();
  });

  it('records a tap even when no ledger exists yet', async () => {
    const secrets = new Map<string, string>();
    const client = clientOver(secrets);

    await applyTelegramDismissal(client, 'act-first');

    expect(JSON.parse(secrets.get('uncategorized_dismissals')!)).toHaveProperty('act-first');
  });
});

describe('sendWeeklyTelegramReport', () => {
  it('sends the total-remaining summary across all included categories', async () => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendWeeklyTelegramReport(client);

    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    // totalSpent = 750, totalBudget = 1300, remaining = 550
    expect(text).toContain('*$550 left* this month');
    expect(text).toContain('_spent $750 of $1,300 · 58%_');
  });

  it('sends nothing — no Telegram, no push — when weeklyReportEnabled is false', async () => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, weeklyReportEnabled: false })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
      sendNotification: vi.fn(async () => ({ delivered: 1, removed: 0, failed: 0 })),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendWeeklyTelegramReport(client);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(client.sendNotification).not.toHaveBeenCalled();
  });

  describe('biggest spends this week', () => {
    function weeklyClient(config: Record<string, unknown> = {}) {
      const secrets = new Map<string, string>([
        ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, ...config })],
      ]);
      return {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
      } as any;
    }

    beforeEach(() => vi.mocked(getNativeWealthfolioTopSpending).mockClear());
    afterEach(() => vi.useRealTimers());

    it('appends the week\'s biggest spends to the outgoing message body', async () => {
      const client = weeklyClient();
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendWeeklyTelegramReport(client);

      const [, sentBody] = fetchMock.mock.calls[0];
      const text = JSON.parse((sentBody as any).body).text;
      expect(text).toContain('*$550 left* this month');
      expect(text).toContain('*Biggest this week*');
      // The `*`-laden card descriptor arrives escaped, and outside every entity.
      expect(text).toContain('$412 · WHOLE FOODS MKT · Dining');
      expect(text).toContain('$96 · SQ \\*BLUE BOTTLE · Dining');
      expect(text).toContain('$63 · COSTCO GAS · PUMP 4 · Groceries');
      // Whatever Telegram would actually parse is balanced: only the report's own
      // three bold pairs survive unescaped.
      const unescaped = text.replace(/\\[_*`[]/g, '');
      expect((unescaped.match(/\*/g) ?? [])).toHaveLength(6);
    });

    it('reads the week from Monday WITHOUT clamping to the 1st of the month', async () => {
      // Saturday 2026-08-01 — the report's own schedule lands on a day that is
      // both a Saturday and the 1st. The daily digest clamps its week to the 1st
      // because a monthly budget cannot be spent before the month began; doing
      // that here would leave a heading that says "this week" over a single day
      // of data.
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 7, 1, 9, 0, 0));
      vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: true }) })));

      await sendWeeklyTelegramReport(weeklyClient());

      expect(vi.mocked(getNativeWealthfolioTopSpending)).toHaveBeenCalledWith(
        expect.any(String), '2026-07-27', '2026-08-03', 5,
      );
    });

    it('asks for the whole Monday-to-Sunday week, half-open', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 6, 11, 9, 0, 0)); // Saturday 2026-07-11
      vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: true }) })));

      await sendWeeklyTelegramReport(weeklyClient());

      expect(vi.mocked(getNativeWealthfolioTopSpending)).toHaveBeenCalledWith(
        expect.any(String), '2026-07-06', '2026-07-13', 5,
      );
    });

    it('omits the section when nothing was spent this week', async () => {
      vi.mocked(getNativeWealthfolioTopSpending).mockReturnValueOnce([]);
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendWeeklyTelegramReport(weeklyClient());

      const [, sentBody] = fetchMock.mock.calls[0];
      const text = JSON.parse((sentBody as any).body).text;
      expect(text).toContain('*$550 left* this month');
      expect(text).not.toContain('Biggest');
      expect(text).toBe(text.trimEnd());
    });

    it('lists five biggest spends in a Full report and three in a Brief one', async () => {
      // One "Report detail" switch replaced the count field (1.57).
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendWeeklyTelegramReport(weeklyClient({ reportDetail: 'full' }));
      expect(vi.mocked(getNativeWealthfolioTopSpending)).toHaveBeenLastCalledWith(
        expect.any(String), expect.any(String), expect.any(String), 5,
      );
      await sendWeeklyTelegramReport(weeklyClient({ reportDetail: 'brief' }));
      expect(vi.mocked(getNativeWealthfolioTopSpending)).toHaveBeenLastCalledWith(
        expect.any(String), expect.any(String), expect.any(String), 3,
      );
      // An older config with neither key is Full, as it always was.
      await sendWeeklyTelegramReport(weeklyClient({ weeklyTopSpendCount: 0 }));
      expect(vi.mocked(getNativeWealthfolioTopSpending)).toHaveBeenLastCalledWith(
        expect.any(String), expect.any(String), expect.any(String), 5,
      );
    });

    it('logs a rejected send at once, without spending the retry budget', async () => {
      // `sendTelegramMessage` reports an API-level failure — a 400 from
      // unbalanced Markdown being the one this section could plausibly cause —
      // by RESOLVING `{ ok: false }`, not throwing. Malformed Markdown fails
      // identically on every attempt, so it is reported immediately: retrying
      // it only delays the error reaching whoever has to fix it.
      const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: false, description: "can't parse entities" }) }));
      vi.stubGlobal('fetch', fetchMock);
      try {
        await expect(sendWeeklyTelegramReport(weeklyClient(), async () => {})).resolves.toBeUndefined();
        expect(logs.mock.calls.flat().join('\n')).toContain('Failed to send weekly Telegram report');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        logs.mockRestore();
      }
    });

    it('retries after a transient failure and reports success once it lands', async () => {
      const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
      // A real connectivity failure REJECTS — modelling it as a resolved
      // `ok: false` made the fixture indistinguishable from Telegram rejecting
      // the message, which is the opposite case and must not be retried.
      const fetchMock = vi.fn()
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockResolvedValue({ json: async () => ({ ok: true }) });
      vi.stubGlobal('fetch', fetchMock);
      try {
        await expect(sendWeeklyTelegramReport(weeklyClient(), async () => {})).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(logs.mock.calls.flat().join('\n')).toContain('Weekly Telegram total-remaining summary sent successfully.');
      } finally {
        logs.mockRestore();
      }
    });
  });
});

describe('previousYearMonth', () => {
  it('names the calendar month before the given date', () => {
    expect(previousYearMonth(new Date(2026, 6, 1, 9, 0, 0))).toEqual({
      yearMonth: '2026-06', monthName: 'June',
    });
  });

  it('rolls back to December of the PREVIOUS year on 1 January', () => {
    // The case that silently produces an empty report if it is got wrong: naive
    // arithmetic asks for `2027-00`, which matches no `activity_date` and no
    // `period_key`, so the wrap-up would render as "nothing to report" once a
    // year with nothing to indicate anything had gone wrong.
    expect(previousYearMonth(new Date(2027, 0, 1, 9, 0, 0))).toEqual({
      yearMonth: '2026-12', monthName: 'December',
    });
  });

  it('zero-pads the month', () => {
    expect(previousYearMonth(new Date(2026, 9, 1)).yearMonth).toBe('2026-09');
    expect(previousYearMonth(new Date(2026, 1, 1)).yearMonth).toBe('2026-01');
  });

  it('is unaffected by the day of the month it is asked on', () => {
    // The cron fires on the 1st, but nothing should depend on that — a manual run
    // mid-month must still describe the month that ended.
    for (const day of [1, 15, 28, 31]) {
      expect(previousYearMonth(new Date(2026, 6, day)).yearMonth).toBe('2026-06');
    }
  });
});

describe('sendMonthlyTelegramReport', () => {
  it('reads the PREVIOUS month from both native readers, rolling the year back on 1 January', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 0, 1, 9, 0, 0));
    try {
      const secrets = new Map<string, string>([
        ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ]);
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendMonthlyTelegramReport(client);

      expect(vi.mocked(getNativeWealthfolioSpending)).toHaveBeenCalledWith(expect.any(String), '2026-12');
      expect(vi.mocked(getNativeWealthfolioBudgets)).toHaveBeenCalledWith(expect.any(String), '2026-12');
      const [, sentBody] = fetchMock.mock.calls[0];
      const text = JSON.parse((sentBody as any).body).text;
      expect(text).toContain('*December wrap-up*');
      expect(text).not.toContain('January');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a per-category budgeted-vs-spent wrap-up with a total verdict', async () => {
    // Mocked month figures: Groceries 200 of 800, Dining 550 of 500.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 1, 9, 0, 0));
    try {
      const secrets = new Map<string, string>([
        ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ]);
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendMonthlyTelegramReport(client);

      const [, sentBody] = fetchMock.mock.calls[0];
      const text = JSON.parse((sentBody as any).body).text;
      expect(text).toBe(
        '*July wrap-up*\n'
        + '\n'
        + '🚨 Dining  $550 of $500 · *$50 over*\n'
        + 'Groceries  *$200* of $800\n'
        + '\n'
        + '💰 Finished *$550 under budget* · spent $750 of $1,300',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('states the direction when the month finished OVER budget overall', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 1, 9, 0, 0));
    try {
      vi.mocked(getNativeWealthfolioSpending).mockReturnValueOnce({ Groceries: 1100, Dining: 3794 });
      vi.mocked(getNativeWealthfolioBudgets).mockReturnValueOnce({ Groceries: 900, Dining: 2500 });
      const secrets = new Map<string, string>([
        ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ]);
      const client = {
        getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);

      await sendMonthlyTelegramReport(client);

      const [, sentBody] = fetchMock.mock.calls[0];
      const text = JSON.parse((sentBody as any).body).text;
      // spent 4894 of 3400 → $1,494 OVER. The exact figure that once shipped as
      // "$1,494 left" when a shared formatter absorbed the sign.
      expect(text).toContain('🚨 Finished *$1,494 over budget* · spent $4,894 of $3,400');
      expect(text).not.toContain('under budget');
      expect(text).not.toContain('left');
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes the available category list and filters to monthlyReportCategories', async () => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({
        botToken: 'tok', chatId: '1', enabled: true, monthlyReportCategories: ['Groceries'],
      })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendMonthlyTelegramReport(client);

    expect(client.setAddonSecret).toHaveBeenCalledWith(
      'simplefin-sync', 'available_report_categories', JSON.stringify(['Dining', 'Groceries']),
    );
    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('Groceries');
    expect(text).not.toContain('Dining');
  });

  it('escapes a `_`-bearing category name so Telegram cannot reject the whole send', async () => {
    vi.mocked(getNativeWealthfolioSpending).mockReturnValueOnce({ Food_Drink: 550 });
    vi.mocked(getNativeWealthfolioBudgets).mockReturnValueOnce({ Food_Drink: 500 });
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendMonthlyTelegramReport(client);

    const [, sentBody] = fetchMock.mock.calls[0];
    const text = JSON.parse((sentBody as any).body).text;
    expect(text).toContain('Food\\_Drink');
    // Outside every entity: an escape inside one is ignored by legacy Markdown,
    // leaving a live opener and a 400 on the WHOLE message.
    expect(text).not.toContain('*Food\\_Drink*');
    expect(text.replace(/\\[_*`[]/g, '').match(/_/g)).toBeNull();
  });

  it('sends nothing — no Telegram, no push — when monthlyReportEnabled is false', async () => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, monthlyReportEnabled: false })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
      sendNotification: vi.fn(async () => ({ delivered: 1, removed: 0, failed: 0 })),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendMonthlyTelegramReport(client);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(client.sendNotification).not.toHaveBeenCalled();
  });

  it('opts an existing config without the field IN', async () => {
    // Only an explicit `false` suppresses it, matching its two siblings: a user
    // whose telegram_config predates this report should get it.
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendMonthlyTelegramReport(client);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing to Telegram and does not throw when telegram_config is corrupt', async () => {
    const secrets = new Map<string, string>([['telegram_config', 'not json at all']]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
      sendNotification: vi.fn(async () => null),
    } as any;
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendMonthlyTelegramReport(client)).resolves.toBeUndefined();
    // No chat to send to: Telegram is never called. (The Reports tab may still
    // archive the edition — that is not a send.)
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs a rejected send instead of discarding the result, after retrying', async () => {
    // `sendTelegramMessage` reports an API-level failure by RESOLVING
    // `{ ok: false }` — a 400 from malformed Markdown, a bad token, a rate limit.
    // Discarding it would lose the wrap-up silently, and it is only produced once
    // a month. An instant `sleep` stand-in skips the real retry delay.
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    const fetchMock = vi.fn(async () => ({
      json: async () => ({ ok: false, description: "can't parse entities" }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await expect(sendMonthlyTelegramReport(client, async () => {})).resolves.toBeUndefined();
      const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('Failed to send monthly Telegram report');
      expect(logged).toContain("can't parse entities");
      // Permanent: reported on the first attempt rather than after the budget.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('the month in review (project 5)', () => {
  const CUBE = JSON.stringify({
    version: 1, asOf: '2026-10-01T13:00:00.000Z', months: ['2026-08', '2026-09', '2026-10'], categories: ['Food_Drink', 'Groceries'],
    accounts: [{ sfinId: 'sfin-chk', name: 'PNC Checking', type: 'CASH' }],
    spend: [[[20000], [40000]], [[12000], [52000]], [[0], [0]]], uncategorized: [[0], [0], [0]], income: [[0], [100000], [0]],
    budgets: [[0, 0], [0, 0], [0, 0]], merchants: [[], [{ name: 'SQ *COFFEE_CLUB', cents: 41200, count: 4 }], []],
    feesInterest: [0, 0, 0], netWorth: [1000000, 1124000, null], liquid: [null, null, null], pool: null,
  });
  /** The wrap-up from the mocked readers: Groceries 200 of 800, Dining 550 of 500. */
  const WRAP_UP = '*September wrap-up*\n'
    + '\n'
    + '🚨 Dining  $550 of $500 · *$50 over*\n'
    + 'Groceries  *$200* of $800\n'
    + '\n'
    + '💰 Finished *$550 under budget* · spent $750 of $1,300';
  const clientWith = (tg: Record<string, unknown>) => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', ...tg })],
      ['report_cube', CUBE],
    ]);
    return {
      secrets,
      client: {
        getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
        setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
      } as any,
    };
  };
  const sentText = async (client: any): Promise<string> => {
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendMonthlyTelegramReport(client);
    return JSON.parse((fetchMock.mock.calls[0] as any)[1].body).text;
  };

  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 1, 9, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('Full adds the review after the verdict, bank text escaped — and the archive keeps it', async () => {
    const { client, secrets } = clientWith({});
    const text = await sentText(client);
    expect(text).toBe(`${WRAP_UP}\n\n*Month in review*\n`
      + 'Biggest changes: Groceries +$120 · Food\\_Drink -$80\n'
      + 'Top merchants: SQ \\*COFFEE\\_CLUB $412\n'
      + 'Net worth: +$1,240 over the month\n'
      + 'Savings rate: 36%');
    expect(JSON.parse(secrets.get('reports_monthly')!).archive[0].text).toBe(text);
  });

  it('the live "so far" edition of the current month carries no review, even in Full', async () => {
    const { client, secrets } = clientWith({});
    await publishLiveReports(client, new Date(2026, 9, 1, 9, 0));
    const live = JSON.parse(secrets.get('reports_monthly')!).live.text as string;
    expect(live).toContain('October so far');
    expect(live).not.toContain('Month in review');
  });

  it('the live edition judges "the month is over" by the caller’s clock, not the process clock', async () => {
    // The process clock says Nov 2 (September is long over); the caller says
    // Sep 20, so "September so far" is a month in progress and gets no review.
    vi.setSystemTime(new Date(2026, 10, 2, 9, 0));
    const { client, secrets } = clientWith({});
    await publishLiveReports(client, new Date(2026, 8, 20, 9, 0));
    const live = JSON.parse(secrets.get('reports_monthly')!).live.text as string;
    expect(live).toContain('September so far');
    expect(live).not.toContain('Month in review');
  });

  it('a completed month, composed with an explicit now, gets its review whatever the process clock says', async () => {
    vi.setSystemTime(new Date(2026, 8, 20, 9, 0));
    const { client } = clientWith({});
    const text = await composeMonthlyWrapUpMessage(client, '2026-09', 'September', { reportDetail: 'full' }, new Date(2026, 9, 1, 9, 0));
    expect(text).toContain('*Month in review*');
  });

  it('Brief is the wrap-up exactly as it always was, byte for byte', async () => {
    const { client } = clientWith({ reportDetail: 'brief' });
    expect(await sentText(client)).toBe(WRAP_UP);
  });
});

describe('sendUnmappedAccountsNotice', () => {
  const ROBINHOOD = { sfinAccountId: 'sfin-rh', accountName: 'Robinhood Gold Card', orgName: 'Robinhood' };
  const ANNOUNCED_KEY = 'announced_unmapped_accounts';

  /** A client over a mutable secret map, so a test can assert what the ledger
   *  looks like AFTER the call the way the real secret would persist it. */
  const clientOver = (secrets: Map<string, string>) => ({
    getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
    setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
  }) as any;

  // Daily report OFF: with it on, the report's problem line names the account.
  const configured = () => new Map<string, string>([
    ['telegram_config', JSON.stringify({ botToken: 'T', chatId: '9', enabled: true, dailyReportEnabled: false })],
  ]);

  it('leaves a new account to the daily report while it is on, so turning it off still announces it', async () => {
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'T', chatId: '9', enabled: true })],
    ]);

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY) ?? '[]')).toEqual([]);
  });

  it('announces it itself when the database is missing and no daily report can run', async () => {
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'T', chatId: '9', enabled: true })],
    ]);
    vi.mocked(existsSync).mockReturnValue(false);
    try {
      await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);
    } finally {
      vi.mocked(existsSync).mockReturnValue(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('announces a newly-seen unmapped account and records it', async () => {
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).toContain('Robinhood Gold Card');
    expect(text).toContain('Robinhood');
    expect(text).toContain('Settings → Accounts');
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY)!)).toEqual(['sfin-rh']);
  });

  it('stays silent on every later sync for an account it already announced', async () => {
    // The whole point of the ledger: this runs every 6 hours, and an account
    // can sit unmapped indefinitely.
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();
    secrets.set(ANNOUNCED_KEY, JSON.stringify(['sfin-rh']));

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does NOT record the account when Telegram rejects the send', async () => {
    // `sendTelegramMessage` reports an API-level failure by RESOLVING
    // `{ ok: false }`. Recording on an unconfirmed send would silence this
    // account forever on the strength of a message that never arrived.
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: false, description: 'Bad Request' }) }));
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(secrets.get(ANNOUNCED_KEY)).toBeUndefined();
  });

  it('leaves the account unannounced when Telegram is not configured', async () => {
    // The addon's own banner still reports it, so this is not a failure — but
    // the id must stay unrecorded so configuring Telegram later still notifies.
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const secrets = new Map<string, string>();

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(secrets.get(ANNOUNCED_KEY)).toBeUndefined();
  });

  it('leaves the ledger ALONE for a run that never read the feed', async () => {
    // `null` is an interval skip or a missing-config pre-flight return — it
    // proves nothing about what is mapped. Treating it as "nothing unmapped"
    // cleared the ledger on every restart landing inside the sync interval,
    // which re-announced the same account indefinitely.
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();
    secrets.set(ANNOUNCED_KEY, JSON.stringify(['sfin-rh']));

    await sendUnmappedAccountsNotice(clientOver(secrets), null);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY)!)).toEqual(['sfin-rh']);
  });

  it('drops a now-mapped account from the ledger even when another stays unmapped', async () => {
    // The prune used to run only on the send path, so with one account still
    // unmapped (no fresh ids → early return) a mapped account's id stayed
    // recorded forever, silently suppressing its re-announcement if it ever
    // came back unmapped.
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();
    secrets.set(ANNOUNCED_KEY, JSON.stringify(['sfin-rh', 'sfin-mapped-since']));

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY)!)).toEqual(['sfin-rh']);
  });

  it('prunes the ledger even when Telegram is switched off', async () => {
    // Bookkeeping, not an announcement — it must not depend on Telegram.
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'T', chatId: '9', enabled: false })],
      [ANNOUNCED_KEY, JSON.stringify(['sfin-rh', 'sfin-gone'])],
    ]);
    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY)!)).toEqual(['sfin-rh']);
  });

  it('survives a ledger secret that is not an array', async () => {
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();
    secrets.set(ANNOUNCED_KEY, '{"not":"an array"}');

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD]);

    // Treated as "nothing announced yet" rather than throwing into the outer
    // catch, which would leave the notice permanently dead.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY)!)).toEqual(['sfin-rh']);
  });

  it('clears the ledger once nothing is unmapped, so a re-link announces again', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();
    secrets.set(ANNOUNCED_KEY, JSON.stringify(['sfin-rh']));

    await sendUnmappedAccountsNotice(clientOver(secrets), []);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY)!)).toEqual([]);
  });

  it('announces only the accounts that are new since the last notice', async () => {
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const secrets = configured();
    secrets.set(ANNOUNCED_KEY, JSON.stringify(['sfin-rh']));
    const second = { sfinAccountId: 'sfin-2', accountName: 'Ally Savings' };

    await sendUnmappedAccountsNotice(clientOver(secrets), [ROBINHOOD, second]);

    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).toContain('Ally Savings');
    expect(text).not.toContain('Robinhood Gold Card');
    // Both are retained: the ledger tracks what is CURRENTLY unmapped, so it
    // cannot grow without bound as accounts come and go at the bridge.
    expect(JSON.parse(secrets.get(ANNOUNCED_KEY)!).sort()).toEqual(['sfin-2', 'sfin-rh']);
  });

  it('never throws — a notice failure must not fail a sync that already succeeded', async () => {
    const client = {
      getAddonSecret: vi.fn(async () => { throw new Error('secrets unreachable'); }),
      setAddonSecret: vi.fn(async () => {}),
    } as any;
    await expect(sendUnmappedAccountsNotice(client, [ROBINHOOD])).resolves.toBeUndefined();
  });
});

describe('sendImportNotice', () => {
  const uncatRow = (activityId: string, desc: string) => ({
    activityId, wfAccountId: 'wf-a', notes: `${desc} \u00b7 TRN-${activityId}`,
    amountCents: 4516, date: '2026-07-09', accountName: 'Spend (4937)',
  });
  const importedTx = {
    txId: 'tx-a', sfAccountId: 'sfin-1', description: 'TRADER JOE S #628',
    amountCents: 6774, currency: 'USD', accountName: 'Spend (4937)',
    activityType: 'WITHDRAWAL', pending: false, inTransit: false,
  };

  it('lists the imports and sweeps uncategorized minus whatever the ledger already holds', async () => {
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([
      uncatRow('act-1', 'VENMO PAYMENT'),
      uncatRow('act-old', 'DISMISSED EARLIER'),
      uncatRow('act-9', 'DISMISSED BY BUTTON'),
    ]);
    const fetchMock = vi.fn((_url: any, _init?: any) => Promise.resolve({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    // 'act-9' is a button press the LISTENER recorded, seconds after the tap and
    // long before this notice ran — this path no longer polls for it.
    const secrets = new Map<string, string>([
      ['uncategorized_dismissals', JSON.stringify({
        // Relative to now, never a literal date. Dismissals are pruned past
        // 60 days, so the hardcoded '2026-07-20' this used to be turned the
        // test into a time bomb that went off on 2026-09-18 — the entry aged
        // out, the row came back, and the suite failed with no code change.
        'act-old': RECENT_DISMISSAL,
        'act-9': new Date().toISOString(),
      })],
    ]);
    const client: any = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };

    await sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
      imported: 1, importedTransactions: [importedTx],
    } as any);

    const sendCall = fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes('sendMessage'));
    expect(sendCall).toBeTruthy();
    const body = JSON.parse((sendCall![1] as any).body);
    expect(body.text).toContain('1 new transaction');
    expect(body.text).toContain('TRADER JOE S');
    expect(body.text).toContain('VENMO PAYMENT');
    // Dismissed rows are out — including the one dismissed by a button press.
    expect(body.text).not.toContain('DISMISSED EARLIER');
    expect(body.text).not.toContain('DISMISSED BY BUTTON');
    // One dismiss button per SHOWN needs-category row, plus the appended
    // `Categorize these` row that opens the menu (see buildDismissKeyboard).
    expect(body.reply_markup.inline_keyboard).toHaveLength(2);
    expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe('d:act-1');
    expect(body.reply_markup.inline_keyboard[1]).toEqual([
      { text: 'Categorize these', callback_data: CATEGORIZE_ENTRY_CALLBACK },
    ]);
    // The listener is the bot's ONLY getUpdates consumer now: a second one here
    // would take 409s and make the bot look like it ignores every command.
    expect(fetchMock.mock.calls.filter((c: any[]) => String(c[0]).includes('getUpdates'))).toHaveLength(0);
    expect(client.getAddonSecret).not.toHaveBeenCalledWith('simplefin-sync', 'telegram_update_offset');
    expect(client.setAddonSecret).not.toHaveBeenCalledWith('simplefin-sync', 'telegram_update_offset', expect.anything());
  });

  it('offers 🔎 Why? for this sync’s imports when it knows the run (1.61), as the last row', async () => {
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([uncatRow('act-1', 'VENMO PAYMENT')]);
    const fetchMock = vi.fn((_url: any, _init?: any) => Promise.resolve({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const client: any = { getAddonSecret: vi.fn(async () => null), setAddonSecret: vi.fn(async () => {}) };

    await sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
      imported: 1, importedTransactions: [importedTx],
    } as any, undefined, 'c1a2b3c4d');

    const body = JSON.parse((fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes('sendMessage'))![1] as any).body);
    expect(body.reply_markup.inline_keyboard.at(-1)).toEqual([
      { text: '🔎 Why?', callback_data: `cz:wy:r${whyRunHandle('c1a2b3c4d')}` },
    ]);
    expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe('d:act-1');
  });

  it('does not erase a dismissal the addon wrote after this run\'s first read', async () => {
    // The addon writes this same secret, and there is no compare-and-swap. This
    // run reads the ledger, prunes it, and writes it back, so a dismissal the
    // addon makes in between must still survive that write — it has to merge
    // onto whatever is persisted right now, not overwrite with the stale first
    // read. The pruning of a 61-day-old entry is this run's own change (a no-op
    // run writes nothing, and would prove nothing about the merge).
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([
      uncatRow('act-1', 'VENMO PAYMENT'),
    ]);
    const ancient = new Date(Date.now() - 61 * 86400_000).toISOString();
    const secrets = new Map<string, string>([
      ['uncategorized_dismissals', JSON.stringify({ 'act-ancient': ancient })],
    ]);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: async () => ({ ok: true }) })));
    let ledgerReads = 0;
    const client: any = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => {
        if (k === 'uncategorized_dismissals') {
          ledgerReads += 1;
          // After the FIRST read, the addon writes its own dismissal straight
          // into the secret store — the race this merge exists for.
          if (ledgerReads === 1) {
            const now = JSON.parse(secrets.get(k)!);
            secrets.set(k, JSON.stringify({ ...now, 'act-addon': new Date().toISOString() }));
            return JSON.stringify(now);
          }
        }
        return secrets.get(k) ?? null;
      }),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };

    await sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
      imported: 1, importedTransactions: [importedTx],
    } as any);

    const written = JSON.parse(secrets.get('uncategorized_dismissals')!);
    expect(written).toHaveProperty('act-addon');
    // This run's own delta still applied: the aged-out entry is gone.
    expect(written).not.toHaveProperty('act-ancient');
  });

  it('logs Telegram\'s own description when the send is rejected, and still resolves', async () => {
    // `sendTelegramMessage` never throws for an API-level rejection — a bad
    // chat id, a blocked bot, and rate limiting all come back as a resolved
    // `{ ok: false }` — so this is the one failure mode the caller's own
    // exception catch can never see.
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true, json: async () => ({ ok: false, description: 'Forbidden: bot was blocked by the user' }),
    })));
    const client: any = {
      getAddonSecret: vi.fn(async () => null),
      setAddonSecret: vi.fn(async () => {}),
    };
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
        imported: 2, importedTransactions: [importedTx],
      } as any)).resolves.toBeUndefined();
      const allLogs = logs.mock.calls.flat().join('\n');
      expect(allLogs).toMatch(/2.*not announced/i);
      expect(allLogs).toContain('Forbidden: bot was blocked by the user');
    } finally {
      logs.mockRestore();
    }
  });

  it('logs nothing when the send succeeds', async () => {
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: async () => ({ ok: true }) })));
    const client: any = {
      getAddonSecret: vi.fn(async () => null),
      setAddonSecret: vi.fn(async () => {}),
    };
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
        imported: 1, importedTransactions: [importedTx],
      } as any);
      const allLogs = logs.mock.calls.flat().join('\n');
      expect(allLogs).not.toMatch(/not announced|not delivered/i);
    } finally {
      logs.mockRestore();
    }
  });

  /** Shaped like `getNativeCategorizedSpending`'s rows: the note still carries the
   *  ` · <txId>` bookkeeping the read-back matches on. */
  const catRow = (activityId: string, desc: string, txId: string, categoryName: string) => ({
    activityId,
    notes: `${desc} · ${txId}`,
    amountCents: 6774,
    date: '2026-07-09',
    accountName: 'Spend (4937)',
    activityType: 'WITHDRAWAL',
    assignments: [{ taxonomyId: 'spending_categories', categoryId: 'cat-g', categoryName }],
  });

  /** Sends one notice for `importedTx` and hands back the parsed sendMessage body. */
  const noticeBody = async (): Promise<any> => {
    const fetchMock = vi.fn((_url: any, _init?: any) => Promise.resolve({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const client: any = {
      getAddonSecret: vi.fn(async () => null),
      setAddonSecret: vi.fn(async () => {}),
    };
    await sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
      imported: 1, importedTransactions: [importedTx],
    } as any);
    const call = fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes('sendMessage'));
    return JSON.parse((call![1] as any).body);
  };

  describe('where the import was filed', () => {
    beforeEach(() => {
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
      vi.mocked(getNativeCategorizedSpending).mockReset();
      vi.mocked(getNativeCategorizedSpending).mockReturnValue([]);
    });

    afterEach(() => {
      // Left as every other describe in this file expects to find it: nothing
      // else in here has ever had a reason to stub the categorized mirror, and a
      // row leaking out of this block would put a `Recategorize` button on
      // notices those tests assert have no keyboard at all.
      vi.mocked(getNativeCategorizedSpending).mockReset();
      vi.mocked(getNativeCategorizedSpending).mockReturnValue([]);
    });

    it('names the category each imported row landed in and offers a Recategorize button', async () => {
      vi.mocked(getNativeCategorizedSpending).mockReturnValue([
        catRow('act-1', 'TRADER JOE S #628', 'tx-a', 'Groceries'),
      ] as any);
      const body = await noticeBody();
      expect(body.text).toContain('TRADER JOE S #628 — Spend (4937) → filed under Groceries');
      // Nothing is uncategorized here, so there are no dismiss rows and no
      // `Categorize these` — the Recategorize row stands on its own condition.
      expect(body.reply_markup.inline_keyboard).toEqual([
        [{ text: 'Recategorize', callback_data: 'cz:recat' }],
      ]);
    });

    it('matches the read-back by txId, never by description', async () => {
      // Two $4.23 Amazon charges in a week is normal. Matching on the description
      // would attribute one transaction's category to another — the row below has
      // the SAME description as the import and a DIFFERENT txId, so the notice
      // must say nothing about where the import was filed.
      vi.mocked(getNativeCategorizedSpending).mockReturnValue([
        catRow('act-2', 'TRADER JOE S #628', 'tx-other', 'Shopping'),
      ] as any);
      const body = await noticeBody();
      expect(body.text).not.toContain('filed under');
      expect(body).not.toHaveProperty('reply_markup');
    });

    it('picks the row with the matching txId out of same-description siblings', async () => {
      vi.mocked(getNativeCategorizedSpending).mockReturnValue([
        catRow('act-2', 'TRADER JOE S #628', 'tx-other', 'Shopping'),
        catRow('act-1', 'TRADER JOE S #628', 'tx-a', 'Groceries'),
      ] as any);
      const body = await noticeBody();
      expect(body.text).toContain('filed under Groceries');
      expect(body.text).not.toContain('Shopping');
    });

    it('reports the SPENDING category when a row carries more than one taxonomy', async () => {
      // The name the reader recognises: it is what their budgets and every /left
      // figure are about, and it is what the recategorize menu will show as the
      // row's current category — the two must not disagree.
      vi.mocked(getNativeCategorizedSpending).mockReturnValue([{
        ...catRow('act-1', 'TRADER JOE S #628', 'tx-a', 'Groceries'),
        assignments: [
          { taxonomyId: 'income_categories', categoryId: 'inc-1', categoryName: 'Reimbursement' },
          { taxonomyId: 'spending_categories', categoryId: 'cat-g', categoryName: 'Groceries' },
        ],
      }] as any);
      const body = await noticeBody();
      expect(body.text).toContain('filed under Groceries');
      expect(body.text).not.toContain('Reimbursement');
    });

    it('sends the notice anyway when the read-back cannot be done', async () => {
      // A locked database costs the ` → filed under` suffix and the button. It
      // must never cost the notice, which is the only record of what imported.
      vi.mocked(getNativeCategorizedSpending).mockImplementationOnce(() => { throw new Error('database is locked'); });
      const body = await noticeBody();
      expect(body.text).toContain('1 new transaction');
      expect(body.text).toContain('TRADER JOE S #628 — Spend (4937)');
      expect(body.text).not.toContain('filed under');
      expect(body).not.toHaveProperty('reply_markup');
    });

    it('adds the Recategorize row after the frozen dismiss and Categorize these rows', async () => {
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([uncatRow('act-9', 'VENMO PAYMENT')] as any);
      vi.mocked(getNativeCategorizedSpending).mockReturnValue([
        catRow('act-1', 'TRADER JOE S #628', 'tx-a', 'Groceries'),
      ] as any);
      const body = await noticeBody();
      expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe('d:act-9');
      expect(body.reply_markup.inline_keyboard[1]).toEqual([
        { text: 'Categorize these', callback_data: CATEGORIZE_ENTRY_CALLBACK },
      ]);
      expect(body.reply_markup.inline_keyboard[2]).toEqual([
        { text: 'Recategorize', callback_data: 'cz:recat' },
      ]);
      // Frozen copy, still exactly as it was.
      expect(body.reply_markup.inline_keyboard[0][0].text).toBe('Dismiss: VENMO PAYMENT $45.16');
    });
  });

  it('sends no keyboard when nothing is uncategorized', async () => {
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([]);
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: async () => ({ ok: true, result: [] }) }));
    vi.stubGlobal('fetch', fetchMock);
    const client: any = {
      getAddonSecret: vi.fn(async () => null),
      setAddonSecret: vi.fn(async () => {}),
    };
    await sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
      imported: 1, importedTransactions: [importedTx],
    } as any);
    const body = JSON.parse((fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes('sendMessage'))![1] as any).body);
    expect(body).not.toHaveProperty('reply_markup');
    expect(body.text).not.toContain('Needs a category');
  });
});

describe('category catalog publishing', () => {
  it('publishes the catalog on a SYNC, not only when a report runs', async () => {
    // Live symptom (2026-08-07): after deploying 1.7.0 the addon showed 9
    // budget-or-spent categories with identical fallback icons and no
    // subcategories — the legacy list. The catalog was only written by the daily,
    // weekly and monthly report paths, so it did not exist until 8am, and the
    // addon's fallback carries no icon or parent.
    const secrets = new Map<string, string>();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    const client: any = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);

    await runCompanionSync();

    const written = secrets.get('report_category_catalog');
    expect(written).toBeTruthy();
    const parsed = JSON.parse(written!);
    // Carries what the fallback cannot: the icon, and a category with neither a
    // budget nor spending.
    expect(parsed.find((c: any) => c.name === 'Transportation').icon).toBe('Car');
    expect(parsed.map((c: any) => c.name)).toContain('Personal Care');
  });
});

describe('Amazon mail status publishing', () => {
  // Amazon changed its email format on 2026-08-07 and the companion silently
  // mis-filed order confirmations for two days — `ingestAmazonMail` already
  // counted `unparsed`, but the only place it went was a log line nobody
  // reads. This publishes it as an addon secret every run, so the warning
  // reaches the UI instead.
  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    vi.mocked(runSyncCore).mockClear();
    vi.mocked(ingestAmazonMail).mockClear();
  });

  const configuredSecrets = () => {
    const secrets = new Map<string, string>();
    secrets.set('simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin');
    secrets.set('amazon_config', JSON.stringify({
      enabled: true, host: 'imap.gmail.com', user: 'r@g.com', password: 'app-pass',
    }));
    return secrets;
  };

  const clientFor = async (secrets: Map<string, string>) => {
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client: any = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    };
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
    return client;
  };

  it('publishes the unparsed count after a scan that found unrecognised mail', async () => {
    const secrets = configuredSecrets();
    await clientFor(secrets);
    vi.mocked(ingestAmazonMail).mockResolvedValueOnce({
      scanned: 5, added: 1, unparsed: 2, ignored: 1, pruned: 0, newLabels: [], unparsedSenders: {}, cancelled: 0, samples: [],
    });

    await runCompanionSync();

    const published = JSON.parse(secrets.get(AMAZON_MAIL_STATUS_SECRET_KEY)!);
    expect(published.unparsed).toBe(2);
    expect(published.asOf).toBeTruthy();
  });

  it('publishes unparsed: 0 after a clean scan, so a parser fix clears the warning', async () => {
    const secrets = configuredSecrets();
    await clientFor(secrets);
    vi.mocked(ingestAmazonMail).mockResolvedValueOnce({
      scanned: 3, added: 3, unparsed: 0, ignored: 0, pruned: 0, newLabels: [], unparsedSenders: {}, cancelled: 0, samples: [],
    });

    await runCompanionSync();

    const published = JSON.parse(secrets.get(AMAZON_MAIL_STATUS_SECRET_KEY)!);
    expect(published.unparsed).toBe(0);
  });

  it('publishes the unreadable emails as samples, replacing the previous set', async () => {
    const secrets = configuredSecrets();
    secrets.set(AMAZON_MAIL_SAMPLES_SECRET_KEY, JSON.stringify({
      asOf: '2026-10-01T00:00:00.000Z', samples: [{ at: 'old', subject: 'stale', plain: '', html: '' }],
    }));
    await clientFor(secrets);
    const sample = {
      at: '2026-10-05T17:11:52.000Z', from: 'shipment-tracking@amazon.com',
      subject: 'Shipped 4 items: Electronics', plain: 'Order #', html: '4 items: 1 Electronics',
    };
    vi.mocked(ingestAmazonMail).mockResolvedValueOnce({
      scanned: 1, added: 0, unparsed: 1, ignored: 0, cancelled: 0, pruned: 0,
      newLabels: [], unparsedSenders: {}, samples: [sample],
    });

    await runCompanionSync();

    expect(JSON.parse(secrets.get(AMAZON_MAIL_SAMPLES_SECRET_KEY)!).samples).toEqual([sample]);
  });

  it('keeps the last samples when the mailbox check fails', async () => {
    const secrets = configuredSecrets();
    const standing = JSON.stringify({
      asOf: '2026-10-01T00:00:00.000Z', samples: [{ at: 'x', subject: 'kept', plain: '', html: '' }],
    });
    secrets.set(AMAZON_MAIL_SAMPLES_SECRET_KEY, standing);
    await clientFor(secrets);
    vi.mocked(ingestAmazonMail).mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await runCompanionSync();

    expect(secrets.get(AMAZON_MAIL_SAMPLES_SECRET_KEY)).toBe(standing);
  });

  it('publishes a failed check as an error, keeping any standing warning', async () => {
    // A connection error is not "0 problems" — it must never overwrite a real,
    // standing warning with a false all-clear. Since 1.57.0 it IS published,
    // as an error: a wrong app password used to be visible only in the logs
    // while the addon's card went on saying "On".
    const secrets = configuredSecrets();
    secrets.set(AMAZON_MAIL_STATUS_SECRET_KEY, JSON.stringify({
      unparsed: 3, asOf: '2026-10-01T00:00:00.000Z', lastMailAt: '2026-09-30T00:00:00.000Z',
    }));
    await clientFor(secrets);
    vi.mocked(ingestAmazonMail).mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await runCompanionSync();

    const status = JSON.parse(secrets.get(AMAZON_MAIL_STATUS_SECRET_KEY)!);
    expect(status.unparsed).toBe(3);
    expect(status.lastMailAt).toBe('2026-09-30T00:00:00.000Z');
    expect(status.error).toContain('ECONNREFUSED');
  });

  it('remembers when mail last arrived, so an empty mailbox can be told from a quiet month', async () => {
    const secrets = configuredSecrets();
    await clientFor(secrets);
    vi.mocked(ingestAmazonMail).mockResolvedValueOnce({
      scanned: 2, added: 1, unparsed: 0, ignored: 0, pruned: 0, newLabels: [], unparsedSenders: {}, cancelled: 0, samples: [],
    });
    await runCompanionSync();
    const first = JSON.parse(secrets.get(AMAZON_MAIL_STATUS_SECRET_KEY)!);
    expect(first.lastMailAt).toBeTruthy();
    expect(first.error).toBeUndefined();

    vi.mocked(ingestAmazonMail).mockResolvedValueOnce({
      scanned: 0, added: 0, unparsed: 0, ignored: 0, pruned: 0, newLabels: [], unparsedSenders: {}, cancelled: 0, samples: [],
    });
    await runCompanionSync();
    expect(JSON.parse(secrets.get(AMAZON_MAIL_STATUS_SECRET_KEY)!).lastMailAt).toBe(first.lastMailAt);
  });

  it('does not fail the sync when the status write itself throws', async () => {
    const secrets = configuredSecrets();
    const { WealthfolioClient } = await import('./wealthfolio.js');
    const client: any = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => {
        if (k === AMAZON_MAIL_STATUS_SECRET_KEY) throw new Error('write failed');
        secrets.set(k, v);
      }),
    };
    vi.mocked(WealthfolioClient).mockImplementation(function () { return client; } as any);
    vi.mocked(ingestAmazonMail).mockResolvedValueOnce({
      scanned: 1, added: 0, unparsed: 1, ignored: 0, pruned: 0, newLabels: [], unparsedSenders: {}, cancelled: 0, samples: [],
    });

    const result = await runCompanionSync();

    expect(result.imported).toBe(2); // the mocked runSyncCore's usual result
    expect(secrets.has(AMAZON_MAIL_STATUS_SECRET_KEY)).toBe(false);
  });

  it('reads the same mailbox for Venmo, and keeps the Venmo emails it could not read', async () => {
    const secrets = configuredSecrets();
    await clientFor(secrets);
    vi.mocked(ingestVenmoMail).mockClear();
    vi.mocked(ingestVenmoMail).mockResolvedValueOnce({
      scanned: 2, added: 1, ignored: 0, unparsed: 1, pruned: 0,
      samples: [{ at: '2026-10-03T12:00:00Z', from: 'venmo@venmo.com', subject: 'You paid Jane Doe $25.00', plain: 'x', html: '' }],
    });

    await runCompanionSync();

    expect(vi.mocked(ingestVenmoMail)).toHaveBeenCalledTimes(1);
    const kept = JSON.parse(secrets.get(VENMO_MAIL_SAMPLES_SECRET_KEY)!);
    expect(kept.unparsed).toBe(1);
    expect(kept.samples.map((s: { subject: string }) => s.subject)).toEqual(['You paid Jane Doe $25.00']);
  });

  it('a Venmo failure leaves Amazon’s scan a completed one and the sync untouched', async () => {
    const secrets = configuredSecrets();
    await clientFor(secrets);
    vi.mocked(ingestVenmoMail).mockRejectedValueOnce(new Error('venmo parser exploded'));

    const result = await runCompanionSync();

    expect(result.imported).toBe(2);
    expect(JSON.parse(secrets.get(AMAZON_MAIL_STATUS_SECRET_KEY)!).error).toBeUndefined();
    expect(secrets.has(VENMO_MAIL_SAMPLES_SECRET_KEY)).toBe(false);
  });
});

describe('the /categorize wiring', () => {
  /** Two childless top-level categories and one parent with a child, so both the
   *  file-immediately and the drill-down paths are reachable. */
  const CATS = [
    { id: 'cat-food', name: 'Food & Dining', parentId: null, parentName: null },
    { id: 'cat-rest', name: 'Restaurants', parentId: 'cat-food', parentName: 'Food & Dining' },
    { id: 'cat-fun', name: 'Entertainment', parentId: null, parentName: null },
  ];

  /** Shaped like `getNativeUncategorizedSpending`'s rows: the note still carries
   *  its ` · <txId>` bookkeeping, and the amount is a magnitude. */
  const uncatRow = (activityId: string, description: string) => ({
    activityId,
    wfAccountId: 'wf-a',
    notes: `${description} · TRN-${activityId}`,
    amountCents: 1200,
    date: '2026-08-08',
    accountName: 'Citi Double Cash',
  });

  const LEDGER_KEY = 'uncategorized_dismissals';

  /** The whole client surface this feature touches: the two secret methods over a
   *  Map, plus the three spending writes. `ops` records every secret read/write in
   *  order, which is what proves a write had a FRESH read behind it. */
  const clientFor = (entries: Array<[string, string]> = []) => {
    const secrets = new Map<string, string>(entries);
    const ops: string[] = [];
    const client = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_a: string, k: string) => {
        ops.push(`get:${k}`);
        return secrets.get(k) ?? null;
      }),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => {
        ops.push(`set:${k}`);
        secrets.set(k, v);
      }),
      assignActivityCategory: vi.fn(async () => {}),
      unassignActivityCategory: vi.fn(async () => {}),
      createCategorizationRule: vi.fn(async () => {}),
    } as any;
    return { client, secrets, ops };
  };

  type Sent = [string, any];
  const collect = () => {
    const sent: Sent[] = [];
    return { sent, reply: async (text: string, keyboard?: any) => { sent.push([text, keyboard]); } };
  };
  const labels = (kb: any): string[] => kb.inline_keyboard.flat().map((b: any) => b.text);
  const dataFor = (kb: any, label: string): string => {
    const btn = kb.inline_keyboard.flat().find((b: any) => b.text.includes(label));
    if (!btn) throw new Error(`no button matching "${label}" among: ${labels(kb).join(' | ')}`);
    return btn.callback_data;
  };
  const fakeUi = () => ({
    edit: vi.fn(async (_t: string, _k?: any) => {}),
    answer: vi.fn(async (_t?: string) => {}),
    send: vi.fn(async (_t: string, _k?: any) => {}),
  });
  const lastOf = (fn: any): Sent => fn.mock.calls.at(-1) as Sent;

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    process.env.WEALTHFOLIO_DB_PATH = '/mnt/wealthfolio.db';
    vi.mocked(existsSync).mockReturnValue(true);
    // Cleared per test, this file's convention for a module mock whose CALLS are
    // asserted: nothing resets them between tests, and the two "the database is
    // missing, so nothing was read" assertions below are about this test's calls
    // rather than every earlier test's.
    vi.mocked(getNativeUncategorizedSpending).mockClear();
    vi.mocked(getNativeCategorizedSpending).mockClear();
    vi.mocked(getNativeCategorizedSpending).mockReturnValue([]);
    vi.mocked(getNativeSpendingCategories).mockClear();
    vi.mocked(getNativeUncategorizedSpending).mockReturnValue([
      uncatRow('act-1', 'BOOK STORES'),
      uncatRow('act-2', 'VENMO PAYMENT'),
    ] as any);
    vi.mocked(getNativeSpendingCategories).mockReturnValue(CATS as any);
  });

  afterEach(() => {
    // Left as every other describe in this file expects to find it.
    vi.mocked(existsSync).mockReturnValue(true);
    delete process.env.WEALTHFOLIO_DB_PATH;
  });

  it('answers /categorize with the list and a keyboard to tap', async () => {
    const { client } = clientFor();
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client)({ command: 'categorize', args: '' }, reply);
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe('2 transactions need a category:');
    expect(labels(sent[0][1])).toEqual([
      'Aug 8 · BOOK STORES · $12',
      'Aug 8 · VENMO PAYMENT · $12',
      'Done',
    ]);
  });

  it('leaves an already-dismissed row out of what /categorize lists', async () => {
    const { client } = clientFor([[LEDGER_KEY, JSON.stringify({ 'act-2': RECENT_DISMISSAL })]]);
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client)({ command: 'categorize', args: '' }, reply);
    expect(sent[0][0]).toBe('1 transaction needs a category:');
    expect(labels(sent[0][1])).toEqual(['Aug 8 · BOOK STORES · $12', 'Done']);
  });

  it('says so rather than claiming nothing needs a category when the database is missing', async () => {
    vi.mocked(existsSync).mockReturnValue(false);
    const { client } = clientFor();
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client)({ command: 'categorize', args: '' }, reply);
    expect(sent[0][0]).toBe(
      'The companion has no database access right now, so it can\'t tell what needs a category.',
    );
    expect(vi.mocked(getNativeUncategorizedSpending)).not.toHaveBeenCalled();
  });

  it('files a tapped transaction through the spending API and republishes the status tile', async () => {
    const { client, secrets } = clientFor();
    const controller = buildCategorizeController(client);
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client, controller)({ command: 'categorize', args: '' }, reply);

    const ui = fakeUi();
    const cb = (data: string) => controller.onCallback({ data, chatId: 4242, messageId: 7 }, ui);
    await cb(dataFor(sent[0][1], 'BOOK STORES'));
    // Entertainment has no children, so tapping it files immediately.
    await cb(dataFor(lastOf(ui.edit)[1], 'Entertainment'));

    expect(client.assignActivityCategory).toHaveBeenCalledWith('act-1', 'spending_categories', 'cat-fun');
    expect(lastOf(ui.edit)[0]).toBe('Filed BOOK STORES → Entertainment.');

    // The tile the addon renders is stale the moment a row is filed, so the
    // controller's `republish` has to have run — assert the secret it writes.
    const status = JSON.parse(secrets.get(UNCATEGORIZED_STATUS_SECRET_KEY)!);
    expect(status.count).toBe(2);
    expect(status.rows.map((r: any) => r.description)).toEqual(['BOOK STORES', 'VENMO PAYMENT']);
  });

  it('republishes each row’s guessed category from the year’s filings', async () => {
    vi.mocked(getNativePastFilings).mockReturnValueOnce([
      { description: 'BOOK STORES', categoryId: 'cat-fun', categoryName: 'Entertainment' },
      { description: 'BOOK STORES', categoryId: 'cat-fun', categoryName: 'Entertainment' },
    ]);
    const { client, secrets } = clientFor();
    await buildCategorizeDeps(client).republish();
    const status = JSON.parse(secrets.get(UNCATEGORIZED_STATUS_SECRET_KEY)!);
    expect(status.rows.map((r: any) => r.guess)).toEqual([{ categoryId: 'cat-fun', name: 'Entertainment' }, undefined]);
  });

  it('/categorize shows each row’s guess, read from the year’s filings', async () => {
    vi.mocked(getNativePastFilings).mockReturnValueOnce([
      { description: 'BOOK STORES', categoryId: 'cat-fun', categoryName: 'Entertainment' },
      { description: 'BOOK STORES', categoryId: 'cat-fun', categoryName: 'Entertainment' },
    ]);
    const { client } = clientFor();
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client)({ command: 'categorize', args: '' }, reply);
    expect(labels(sent[0][1]).slice(0, 2)).toEqual(['Aug 8 · BOOK STORES · $12 · probably Entertainment', 'Aug 8 · VENMO PAYMENT · $12']);
  });

  it('drills into subcategories and files the child id', async () => {
    const { client } = clientFor();
    const controller = buildCategorizeController(client);
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client, controller)({ command: 'categorize', args: '' }, reply);
    const ui = fakeUi();
    const cb = (data: string) => controller.onCallback({ data, chatId: 4242, messageId: 7 }, ui);
    await cb(dataFor(sent[0][1], 'BOOK STORES'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Food & Dining'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Restaurants'));
    expect(client.assignActivityCategory).toHaveBeenCalledWith('act-1', 'spending_categories', 'cat-rest');
  });

  it('undoes a filing through the taxonomy-scoped delete', async () => {
    const { client } = clientFor();
    const controller = buildCategorizeController(client);
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client, controller)({ command: 'categorize', args: '' }, reply);
    const ui = fakeUi();
    const cb = (data: string) => controller.onCallback({ data, chatId: 4242, messageId: 7 }, ui);
    // What the row is filed under AFTER the tap below files it. The module mock
    // has no notion of writes, so the post-filing state is stated up front; only
    // the Undo's verification reads it, and it declines rather than un-filing if
    // the category is not the one this menu set.
    vi.mocked(getNativeCategorizedSpending).mockReturnValue([{
      activityId: 'act-1',
      notes: 'BOOK STORES · TRN-act-1',
      amountCents: 1200,
      date: '2026-08-08',
      accountName: 'Citi Double Cash',
      activityType: 'WITHDRAWAL',
      assignments: [{ taxonomyId: 'spending_categories', categoryId: 'cat-fun', categoryName: 'Entertainment' }],
    }] as any);
    await cb(dataFor(sent[0][1], 'BOOK STORES'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Entertainment'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Undo'));
    expect(client.unassignActivityCategory).toHaveBeenCalledWith('act-1', 'spending_categories');
  });

  it('creates a rule from a filed row at priority 50 in the spending taxonomy', async () => {
    const { client } = clientFor();
    const controller = buildCategorizeController(client);
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client, controller)({ command: 'categorize', args: '' }, reply);
    const ui = fakeUi();
    const cb = (data: string) => controller.onCallback({ data, chatId: 4242, messageId: 7 }, ui);
    await cb(dataFor(sent[0][1], 'BOOK STORES'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Entertainment'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Make this a rule'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Create rule'));
    expect(client.createCategorizationRule).toHaveBeenCalledWith({
      name: 'Telegram: BOOK STORES',
      pattern: 'BOOK STORES',
      categoryId: 'cat-fun',
      taxonomyId: 'spending_categories',
      priority: 50,
    });
  });

  it('logs a filing and the rule made from it in the companion’s change log, with the rule’s id', async () => {
    const { client, secrets } = clientFor();
    client.createCategorizationRule.mockResolvedValue('rule-7');
    const controller = buildCategorizeController(client);
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client, controller)({ command: 'categorize', args: '' }, reply);
    const ui = fakeUi();
    const cb = (data: string) => controller.onCallback({ data, chatId: 4242, messageId: 7 }, ui);
    await cb(dataFor(sent[0][1], 'BOOK STORES'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Entertainment'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Make this a rule'));
    await cb(dataFor(lastOf(ui.edit)[1], 'Create rule'));
    const logged = () => [...secrets.entries()]
      .filter(([k, v]) => /^change_log\.companion\.\d{4}-\d{2}$/.test(k) && v)
      .flatMap(([, v]) => JSON.parse(v).entries);
    await vi.waitFor(() => expect(logged()).toHaveLength(2));
    expect(logged().map((e: any) => [e.kind, e.actor, e.writer, e.summary])).toEqual([
      ['category-filed', 'you', 'companion', 'Filed BOOK STORES under Entertainment'],
      ['category-rule-created', 'you', 'companion', 'Created a rule: descriptions containing "BOOK STORES" go to Entertainment'],
    ]);
    expect(logged()[1].subject.ruleId).toBe('rule-7');
  });

  describe('writeLedgerMerged', () => {
    it('re-reads the ledger immediately before writing, so a third party\'s dismissal survives', async () => {
      // THE 1.10.1 bug, in the shape this dep can reintroduce it: passing the
      // controller's `base` snapshot as `persisted` collapses the merge into a
      // whole-object write and erases whatever the other host recorded in
      // between. Two reads are the only thing that makes the merge mean anything.
      const { client, secrets } = clientFor([
        [LEDGER_KEY, JSON.stringify({ 'act-earlier': RECENT_DISMISSAL })],
      ]);
      const deps = buildCategorizeDeps(client);

      const base = await deps.readLedger();
      // …and now the addon (or the notice's own Dismiss button) writes its own
      // entry, after the controller read but before the menu's write.
      secrets.set(LEDGER_KEY, JSON.stringify({ ...base, 'act-thirdparty': RECENT_DISMISSAL }));

      await deps.writeLedgerMerged(base, { ...base, 'act-menu': RECENT_DISMISSAL });

      const written = JSON.parse(secrets.get(LEDGER_KEY)!);
      expect(Object.keys(written).sort()).toEqual(['act-earlier', 'act-menu', 'act-thirdparty']);
      expect(written['act-earlier']).toBe(RECENT_DISMISSAL);
    });

    it('LU-H I1: the Telegram category pickers (/categorize, /newrule) do not offer "Sync bookkeeping"', () => {
      const { client } = clientFor([]);
      vi.mocked(getNativeSpendingCategories).mockReturnValue([
        { id: 'c1', name: 'Groceries', parentId: null, parentName: null },
        { id: 'c2', name: 'Sync bookkeeping', parentId: null, parentName: null },
      ] as any);
      try {
        expect(buildCategorizeDeps(client).readCategories('/db').map((c) => c.name)).toEqual(['Groceries']);
      } finally {
        vi.mocked(getNativeSpendingCategories).mockReturnValue([]);
      }
    });

    it('replays a REMOVAL as a delta, leaving a third party\'s entry alone', async () => {
      const { client, secrets } = clientFor([
        [LEDGER_KEY, JSON.stringify({ 'act-menu': RECENT_DISMISSAL })],
      ]);
      const deps = buildCategorizeDeps(client);
      const base = await deps.readLedger();
      secrets.set(LEDGER_KEY, JSON.stringify({ ...base, 'act-thirdparty': RECENT_DISMISSAL }));

      const next = { ...base };
      delete (next as any)['act-menu'];
      await deps.writeLedgerMerged(base, next);

      expect(Object.keys(JSON.parse(secrets.get(LEDGER_KEY)!))).toEqual(['act-thirdparty']);
    });

    it('prunes entries too old to matter while it is there', async () => {
      const ancient = new Date(Date.now() - 61 * 86400_000).toISOString();
      const { client, secrets } = clientFor([[LEDGER_KEY, JSON.stringify({ 'act-ancient': ancient })]]);
      const deps = buildCategorizeDeps(client);
      const base = await deps.readLedger();
      await deps.writeLedgerMerged(base, { ...base, 'act-menu': new Date().toISOString() });
      expect(Object.keys(JSON.parse(secrets.get(LEDGER_KEY)!))).toEqual(['act-menu']);
    });

    it('survives a ledger secret that is not JSON, treating it as empty', async () => {
      const { client, secrets } = clientFor([[LEDGER_KEY, 'not json at all']]);
      const deps = buildCategorizeDeps(client);
      await expect(deps.readLedger()).resolves.toEqual({});
      await deps.writeLedgerMerged({}, { 'act-menu': RECENT_DISMISSAL });
      expect(JSON.parse(secrets.get(LEDGER_KEY)!)).toEqual({ 'act-menu': RECENT_DISMISSAL });
    });

    it('keeps a concurrent dismissal when the menu\'s Keep uncategorized button is tapped', async () => {
      // The same guarantee, end to end through the controller: the fresh read
      // sits immediately before the write, with nothing in between.
      const { client, secrets, ops } = clientFor();
      const controller = buildCategorizeController(client);
      const { sent, reply } = collect();
      await buildTelegramCommandHandler(client, controller)({ command: 'categorize', args: '' }, reply);
      const ui = fakeUi();
      const cb = (data: string) => controller.onCallback({ data, chatId: 4242, messageId: 7 }, ui);
      await cb(dataFor(sent[0][1], 'BOOK STORES'));

      // From here on, the FIRST ledger read is the controller's own; the addon
      // writes its dismissal straight afterwards, which only a second read can see.
      let reads = 0;
      client.getAddonSecret.mockImplementation(async (_a: string, k: string) => {
        if (k !== LEDGER_KEY) { ops.push(`get:${k}`); return secrets.get(k) ?? null; }
        ops.push(`get:${k}`);
        reads += 1;
        const current = secrets.get(k) ?? '{}';
        if (reads === 1) {
          secrets.set(k, JSON.stringify({ ...JSON.parse(current), 'act-addon': RECENT_DISMISSAL }));
          return current;
        }
        return secrets.get(k) ?? null;
      });

      const mark = ops.length;
      await cb(dataFor(lastOf(ui.edit)[1], 'Keep uncategorized'));

      const written = JSON.parse(secrets.get(LEDGER_KEY)!);
      expect(Object.keys(written).sort()).toEqual(['act-1', 'act-addon']);
      // Two reads, back to back, then the write: nothing else touches the ledger
      // between the read the merge is based on and the write itself.
      expect(ops.slice(mark, mark + 3)).toEqual([`get:${LEDGER_KEY}`, `get:${LEDGER_KEY}`, `set:${LEDGER_KEY}`]);
      expect(lastOf(ui.edit)[0]).toBe('BOOK STORES will stay uncategorized.');
    });
  });

  describe('/newrule', () => {
    const runNewRule = async (args: string, controller?: any) => {
      const { client } = clientFor();
      const { sent, reply } = collect();
      await buildTelegramCommandHandler(client, controller ?? buildCategorizeController(client))(
        { command: 'newrule', args }, reply,
      );
      return { sent, client };
    };

    it('answers one usage line for anything that does not parse', async () => {
      for (const args of ['just some text', '= groceries', 'trader joes =']) {
        const { sent } = await runNewRule(args);
        expect(sent).toEqual([['Usage: /newrule trader joes = groceries', undefined]]);
      }
    });

    it('starts the questions when sent bare', async () => {
      vi.mocked(getNativeSpendingCategories).mockReturnValue([
        { id: 'c1', name: 'Groceries', parentId: null, parentName: null },
      ] as any);
      vi.mocked(existsSync).mockReturnValue(true);
      const { sent } = await runNewRule('');
      expect(sent[0][0]).toContain('*New rule · 1 of 2*');
    });

    it('hands the answers to the rule preview', async () => {
      vi.mocked(getNativeSpendingCategories).mockReturnValue([
        { id: 'c1', name: 'Groceries', parentId: null, parentName: null },
      ] as any);
      vi.mocked(existsSync).mockReturnValue(true);
      const { client } = clientFor();
      const controller = { ...buildCategorizeController(client), openRulePreview: vi.fn(async () => {}) };
      const asks = buildAskSessions(client, controller as any);
      const { reply } = collect();
      await asks.start('newrule', reply);
      await asks.onText('trader joes', reply);
      await asks.onText('groceries', reply);
      expect(controller.openRulePreview).toHaveBeenCalledWith('trader joes', 'c1', reply);
    });

    it('answers bare /newrule without a database the same way the one-liner does', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      const { sent } = await runNewRule('');
      expect(sent[0][0]).toBe("The companion has no database access right now, so it can't look up your categories.");
    });

    it('asks which one when the category query is ambiguous', async () => {
      vi.mocked(getNativeSpendingCategories).mockReturnValue([
        { id: 'c1', name: 'Home', parentId: null, parentName: null },
        { id: 'c2', name: 'Home Improvement', parentId: null, parentName: null },
      ] as any);
      const { sent } = await runNewRule('lowes = hom');
      expect(sent[0][0]).toBe('Which one? Home, Home Improvement');
    });

    it('says nothing starts with the query, pointing at a list that includes subcategories', async () => {
      // NOT "/left lists them all": `/left` shows budgeted PARENTS, and this
      // command resolves the whole tree, so a mistyped subcategory can never
      // appear in the list the default pointer names.
      const { sent } = await runNewRule('trader joes = xyzzy');
      expect(sent[0][0]).toBe(
        'No category starts with "xyzzy". '
        + 'Subcategories count too — Wealthfolio\'s category settings list them all.',
      );
    });

    it('names the PARENT in the preview, so two same-named children cannot be confused', async () => {
      // `resolveCategoryQuery` matches on name over the FLAT tree, and
      // Wealthfolio's presets ship duplicate leaf names. The preview is the only
      // thing between a typo and a rule that sweeps rows into the wrong
      // category, so it has to say which `Restaurants` it means.
      const { sent } = await runNewRule('trader joes = restaur');
      expect(sent[0][0]).toBe(
        'Create this rule?\n'
        + 'Descriptions containing "trader joes" → Restaurants (Food & Dining)\n'
        + 'It will also file any other uncategorized transactions that match, now and on every future import. '
        + 'Already-categorized transactions are never touched.',
      );
      expect(labels(sent[0][1])).toEqual(['Create rule', 'Cancel']);
    });

    it('creates the rule when the preview is confirmed', async () => {
      const { client } = clientFor();
      const controller = buildCategorizeController(client);
      const { sent, reply } = collect();
      await buildTelegramCommandHandler(client, controller)({ command: 'newrule', args: 'trader joes = restaur' }, reply);
      const ui = fakeUi();
      await controller.onCallback(
        { data: dataFor(sent[0][1], 'Create rule'), chatId: 4242, messageId: 7 },
        ui,
      );
      expect(client.createCategorizationRule).toHaveBeenCalledWith({
        name: 'Telegram: trader joes',
        pattern: 'trader joes',
        categoryId: 'cat-rest',
        taxonomyId: 'spending_categories',
        priority: 50,
      });
      expect(lastOf(ui.edit)[0]).toBe(
        'Rule created — future matches will file automatically under Restaurants (Food & Dining).',
      );
    });

    describe('… in <account> (3)', () => {
      const ACCOUNTS = [
        { id: 'wf-chk', name: 'PNC Checking' }, { id: 'wf-sav', name: 'PNC Savings' },
        { id: 'wf-old', name: 'PNC Old', isArchived: true },
      ];
      const scoped = async (args: string, accounts: () => Promise<unknown[]>) => {
        const { client } = clientFor();
        client.getAccounts = vi.fn(accounts);
        const controller = buildCategorizeController(client);
        const { sent, reply } = collect();
        await buildTelegramCommandHandler(client, controller)({ command: 'newrule', args }, reply);
        return { client, controller, sent };
      };

      it('opens the preview for that account only, and creates the rule for it', async () => {
        const { client, controller, sent } = await scoped('trader joes = restaur in pnc checking', async () => ACCOUNTS);
        expect(sent[0][0].split('\n')[1]).toBe('Descriptions containing "trader joes" in PNC Checking → Restaurants (Food & Dining)');
        expect(labels(sent[0][1])).toEqual(['Create rule', 'All accounts', '✓ Only PNC Checking', 'Cancel']);
        await controller.onCallback({ data: dataFor(sent[0][1], 'Create rule'), chatId: 4242, messageId: 7 }, fakeUi());
        expect(client.createCategorizationRule).toHaveBeenCalledWith({
          name: 'Telegram: trader joes', pattern: 'trader joes', categoryId: 'cat-rest',
          taxonomyId: 'spending_categories', priority: 50, accountId: 'wf-chk',
        });
      });

      it('asks which account when the name fits several, never offering an archived one', async () => {
        const { sent, client } = await scoped('trader joes = restaur in pnc', async () => ACCOUNTS);
        expect(sent).toEqual([['Which account? PNC Checking, PNC Savings', undefined]]);
        expect(client.createCategorizationRule).not.toHaveBeenCalled();
      });

      it('names the accounts there are when none matches', async () => {
        const { sent } = await scoped('trader joes = restaur in chase', async () => ACCOUNTS);
        expect(sent[0][0]).toBe('No account matches "chase". Your accounts: PNC Checking, PNC Savings.');
      });

      it('says so when the accounts cannot be read', async () => {
        const { sent } = await scoped('trader joes = restaur in pnc', async () => { throw new Error('502'); });
        expect(sent[0][0]).toBe("Couldn't read your accounts just now — try again.");
      });

      // M1: a custom category whose name holds " in " is read whole first.
      const DINE = [...CATS, { id: 'cat-dio', name: 'Dine In Out', parentId: null, parentName: null }];

      it('`x = Dine In Out` with that category opens its preview for every account, reading no accounts', async () => {
        vi.mocked(getNativeSpendingCategories).mockReturnValue(DINE as any);
        const getAccounts = vi.fn(async () => [{ id: 'wf-out', name: 'Out' }]);
        const { sent } = await scoped('x = Dine In Out', getAccounts);
        expect(sent[0][0].split('\n')[1]).toBe('Descriptions containing "x" → Dine In Out');
        expect(getAccounts).not.toHaveBeenCalled();
      });

      it('`x = dine in pnc checking` is the category "dine" for the account "pnc checking"', async () => {
        vi.mocked(getNativeSpendingCategories).mockReturnValue(DINE as any);
        const { client, controller, sent } = await scoped('x = dine in pnc checking', async () => ACCOUNTS);
        expect(sent[0][0].split('\n')[1]).toBe('Descriptions containing "x" in PNC Checking → Dine In Out');
        await controller.onCallback({ data: dataFor(sent[0][1], 'Create rule'), chatId: 4242, messageId: 7 }, fakeUi());
        expect(client.createCategorizationRule).toHaveBeenCalledWith(expect.objectContaining({ categoryId: 'cat-dio', accountId: 'wf-chk' }));
      });
    });

    it('pins the rule priority at 50 — higher wins upstream, so a tapped rule yields', async () => {
      // Verified against upstream source, not inferred:
      // `crates/spending/src/categorization_rules/matcher.rs` picks
      // `rule.priority > current.priority`, with a unit test named
      // `higher_priority_wins`. HIGHER WINS. 50 therefore loses to a hand-tuned
      // rule (60) AND to the presets Wealthfolio ships (70–90) — the conservative
      // direction for something created by one tap. Upstream's ordering lives in
      // another repo and is not tested here; the NUMBER is, so it cannot drift
      // silently and quietly start outranking deliberate rules.
      const { client } = clientFor();
      const rules: Array<{ priority: number }> = [];
      client.createCategorizationRule.mockImplementation(async (r: any) => { rules.push(r); });
      const controller = buildCategorizeController(client);
      const { sent, reply } = collect();
      await buildTelegramCommandHandler(client, controller)({ command: 'newrule', args: 'trader joes = restaur' }, reply);
      await controller.onCallback(
        { data: dataFor(sent[0][1], 'Create rule'), chatId: 4242, messageId: 7 },
        fakeUi(),
      );
      expect(rules.map((r) => r.priority)).toEqual([50]);
    });

    it('says the same thing when the category read throws rather than answering []', async () => {
      // A locked or corrupt database is another way of not being able to look the
      // categories up. Unwrapped, it would surface as the listener's generic
      // "Something went wrong running that command", which names neither the
      // cause nor anything the reader can do about it.
      vi.mocked(getNativeSpendingCategories).mockImplementation(() => { throw new Error('database is locked'); });
      const { sent, client } = await runNewRule('trader joes = groceries');
      expect(sent[0][0]).toBe(
        'The companion has no database access right now, so it can\'t look up your categories.',
      );
      expect(client.createCategorizationRule).not.toHaveBeenCalled();
    });

    it('says the database is unreachable instead of "no category starts with"', async () => {
      // `getNativeSpendingCategories` answers [] for a path that is not there, so
      // every query would otherwise resolve to a confident "no such category".
      vi.mocked(existsSync).mockReturnValue(false);
      const { sent } = await runNewRule('trader joes = groceries');
      expect(sent[0][0]).toBe(
        'The companion has no database access right now, so it can\'t look up your categories.',
      );
      expect(vi.mocked(getNativeSpendingCategories)).not.toHaveBeenCalled();
    });
  });

  describe('a payback (1.62, W6)', () => {
    const deposit = {
      id: 'act-7', accountId: 'wf-a', accountName: 'Checking', activityType: 'DEPOSIT', date: '2026-10-09T00:00:00+00:00', amount: '14',
      currency: 'USD', comment: 'VENMO CASHOUT · TRN-act-7', subtype: null, sourceGroupId: null, metadata: null,
    };
    /** A client whose one deposit can be filed as a payback, opened on its payback grid. */
    const onPaybackGrid = async (installed: string, text = 'VENMO CASHOUT', stored: Partial<typeof deposit> = {}) => {
      vi.mocked(getNativeUncategorizedSpending).mockReturnValue([{
        ...uncatRow('act-7', text), amountCents: 1400, date: '2026-10-09', accountName: 'Checking', direction: 'in', incomeEligible: true, activityType: 'DEPOSIT', pending: false,
      }] as any);
      const { client, secrets } = clientFor([
        ['account_mapping', JSON.stringify({ 'sfin-1': 'wf-a' })], ['installed_addon_version', installed],
      ]);
      client.getAccounts = vi.fn(async () => [{ id: 'wf-a', accountType: 'CASH' }]);
      client.searchActivities = vi.fn(async (b: { activityIdFilter?: string[] }) => [{ ...deposit, ...stored, comment: `${text} · TRN-act-7` }].filter((r) => b.activityIdFilter?.includes(r.id)));
      client.saveMany = vi.fn(async () => ({ created: [], updated: [], errors: [] }));
      const controller = buildCategorizeController(client);
      const { sent, reply } = collect();
      await buildTelegramCommandHandler(client, controller)({ command: 'categorize', args: '' }, reply);
      const ui = fakeUi();
      const cb = (data: string) => controller.onCallback({ data, chatId: 4242, messageId: 7 }, ui);
      await cb(dataFor(sent[0][1], text));
      return { client, secrets, ui, cb };
    };

    it('files a deposit as a payback over REST: the override, the re-type at its stored instant, the category, the change log', async () => {
      const p = await onPaybackGrid('1.62.0');
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Entertainment'));
      expect(p.client.saveMany).toHaveBeenCalledWith({ updates: [expect.objectContaining({
        id: 'act-7', activityType: 'CREDIT', subtype: 'REIMBURSEMENT', activityDate: '2026-10-09T00:00:00+00:00',
      })] });
      expect(p.client.assignActivityCategory).toHaveBeenCalledWith('act-7', 'spending_categories', 'cat-fun');
      expect(lastOf(p.ui.edit)[0]).toBe('Filed as a payback under Entertainment — it takes $14 off your Entertainment spending.\nUndo it from /changes.');
      expect(JSON.parse(p.secrets.get('sync_overrides')!).tx['sfin-1\u0000TRN-act-7']).toMatchObject({ asReimbursement: true });
      const logged = [...p.secrets.entries()].filter(([k, v]) => /^change_log\.companion\.\d{4}-\d{2}$/.test(k) && v)
        .flatMap(([, v]) => JSON.parse(v).entries);
      expect(logged.map((e: any) => [e.kind, e.summary])).toEqual([['payback-filed', 'Filed VENMO CASHOUT as a payback under Entertainment']]);
    });

    it('writes a NOON stored instant back exactly as it was stored (PB-I m5)', async () => {
      const p = await onPaybackGrid('1.62.0', 'VENMO CASHOUT', { date: '2026-10-09T12:00:00Z' });
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Entertainment'));
      expect(p.client.saveMany).toHaveBeenCalledWith({ updates: [expect.objectContaining({
        id: 'act-7', activityType: 'CREDIT', subtype: 'REIMBURSEMENT', activityDate: '2026-10-09T12:00:00Z',
      })] });
    });

    it('then makes every deposit like it a payback from today on: the transaction rule first, and Wealthfolio’s rule for paybacks in that account', async () => {
      const p = await onPaybackGrid('1.62.0', 'ACME REFUND');
      p.client.listCategorizationRules = vi.fn(async () => []);
      p.client.createCategorizationRule.mockResolvedValue('rule-9');
      p.secrets.set('mapping_rules', JSON.stringify([{ pattern: 'ACME', matchType: 'contains', activityType: 'TRANSFER_IN' }]));
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Entertainment'));
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Make every ACME REFUND deposit a payback'));
      expect(lastOf(p.ui.edit)[0]).toContain('From today on');
      expect(lastOf(p.ui.edit)[0]).toContain('No other deposit in the last 90 days reads that way.');
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Create both rules'));
      expect(p.client.createCategorizationRule).toHaveBeenCalledWith(expect.objectContaining({
        pattern: 'ACME REFUND', categoryId: 'cat-fun', accountId: 'wf-a', activityType: 'CREDIT', priority: 50,
      }));
      expect(JSON.parse(p.secrets.get('mapping_rules')!)).toEqual([
        expect.objectContaining({ pattern: 'ACME REFUND', onlyMoneyIn: true, accountId: 'wf-a', since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }),
        expect.objectContaining({ pattern: 'ACME' }),
      ]);
      expect(lastOf(p.ui.edit)[0]).toBe('Done — every ACME REFUND deposit into Checking is a payback under Entertainment from now on. Undo either rule from /changes.');
    });

    it('refuses a deposit whose words are only generic bank wording: nothing to create, nothing written', async () => {
      const p = await onPaybackGrid('1.62.0', 'DEPOSIT 123456');
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Entertainment'));
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Make every DEPOSIT deposit a payback'));
      expect(lastOf(p.ui.edit)[0]).toContain('only common bank words');
      expect(p.secrets.get('mapping_rules')).toBeUndefined();
    });

    it('refuses while the installed add-on is older, naming the app’s Change log, and writes nothing', async () => {
      const p = await onPaybackGrid('1.61.0');
      await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Entertainment'));
      expect(lastOf(p.ui.edit)[0]).toBe(escapeMarkdown(PAYBACK_UPDATE_ADDON));
      expect(p.client.saveMany).not.toHaveBeenCalled();
      expect(p.client.assignActivityCategory).not.toHaveBeenCalled();
      expect(p.secrets.has('sync_overrides')).toBe(false);
    });

    it('refuses while the companion syncs, and writes nothing', async () => {
      const p = await onPaybackGrid('1.62.0');
      const deferred = createDeferred<SyncResult>();
      const sync = runCompanionSyncExclusive(() => deferred.promise);
      try {
        await p.cb(dataFor(lastOf(p.ui.edit)[1], 'Entertainment'));
        expect(lastOf(p.ui.edit)[0]).toBe(escapeMarkdown(FIX_SYNC_RUNNING));
        expect(p.client.searchActivities).not.toHaveBeenCalled();
        expect(p.client.saveMany).not.toHaveBeenCalled();
      } finally {
        deferred.resolve(FAKE_SYNC_RESULT);
        await sync.result;
      }
    });
  });

  it('routes menu callbacks, and the notice\'s Categorize these opens a fresh message', async () => {
    const { client } = clientFor();
    const deps = buildTelegramListenerDeps(client);
    expect(deps.onMenuCallback).toBeTypeOf('function');
    const ui = fakeUi();
    await deps.onMenuCallback!({ data: CATEGORIZE_ENTRY_CALLBACK, chatId: 4242, messageId: 7 }, ui);
    // A new message, never an edit of the import notice the button sits on.
    expect(lastOf(ui.send)[0]).toBe('2 transactions need a category:');
    expect(ui.edit).not.toHaveBeenCalled();
  });

  it('reaches the menu from /categorize typed into the configured chat', async () => {
    // Through the listener's own dispatch: parseCommand → onCommand → controller.
    const { client } = clientFor();
    const deps = buildTelegramListenerDeps(client);
    const parsed = parseCommand('/categorize');
    const { sent, reply } = collect();
    await deps.onCommand(parsed!, reply);
    expect(sent[0][0]).toBe('2 transactions need a category:');
  });
});

describe('the /recategorize wiring', () => {
  const CATS = [
    { id: 'cat-food', name: 'Food & Dining', parentId: null, parentName: null },
    { id: 'cat-rest', name: 'Restaurants', parentId: 'cat-food', parentName: 'Food & Dining' },
    { id: 'cat-fun', name: 'Entertainment', parentId: null, parentName: null },
  ];

  /** Shaped like `getNativeCategorizedSpending`'s rows — the note keeps its
   *  ` · <txId>` bookkeeping, which is what the import scope matches on. */
  const catRow = (activityId: string, description: string, txId: string, categoryName: string) => ({
    activityId,
    notes: `${description} · ${txId}`,
    amountCents: 1200,
    date: '2026-08-08',
    accountName: 'Citi Double Cash',
    activityType: 'WITHDRAWAL',
    assignments: [{ taxonomyId: 'spending_categories', categoryId: 'cat-fun', categoryName }],
  });

  const clientFor = () => ({
    login: vi.fn(async () => {}),
    getAddonSecret: vi.fn(async () => null),
    setAddonSecret: vi.fn(async () => {}),
    assignActivityCategory: vi.fn(async () => {}),
    unassignActivityCategory: vi.fn(async () => {}),
  } as any);

  const collect = () => {
    const sent: Array<[string, any]> = [];
    return { sent, reply: async (text: string, keyboard?: any) => { sent.push([text, keyboard]); } };
  };
  const labels = (kb: any): string[] => kb.inline_keyboard.flat().map((b: any) => b.text);
  const fakeUi = () => ({
    edit: vi.fn(async (_t: string, _k?: any) => {}),
    answer: vi.fn(async (_t?: string) => {}),
    send: vi.fn(async (_t: string, _k?: any) => {}),
  });

  const runCommand = async (client: any, args = '') => {
    const { sent, reply } = collect();
    await buildTelegramCommandHandler(client)({ command: 'recategorize', args }, reply);
    return sent;
  };

  beforeEach(() => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    process.env.WEALTHFOLIO_DB_PATH = '/mnt/wealthfolio.db';
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(getNativeCategorizedSpending).mockReset();
    vi.mocked(getNativeCategorizedSpending).mockReturnValue([
      catRow('act-1', 'TRADER JOE S #628', 'tx-a', 'Groceries'),
      catRow('act-2', 'VENMO PAYMENT', 'tx-b', 'Entertainment'),
    ] as any);
    vi.mocked(getNativeSpendingCategories).mockReturnValue(CATS as any);
    // Boot state: no import notice has been sent in this process yet.
    rememberImportScope(null);
  });

  afterEach(() => {
    vi.mocked(existsSync).mockReturnValue(true);
    delete process.env.WEALTHFOLIO_DB_PATH;
    // Restored like the two above rather than relying on this describe being last
    // in the file: a categorized row leaking out of here would put a
    // `Recategorize` button on notices other tests assert have no keyboard.
    vi.mocked(getNativeCategorizedSpending).mockReset();
    vi.mocked(getNativeCategorizedSpending).mockReturnValue([]);
  });

  it('answers /recategorize with what is already filed, each row naming its category', async () => {
    const sent = await runCommand(clientFor());
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe('Recategorize — tap a transaction');
    expect(labels(sent[0][1])).toEqual([
      'Aug 8 · TRADER JOE S #628 · $12 · Groceries',
      'Aug 8 · VENMO PAYMENT · $12 · Entertainment',
      'Done',
    ]);
  });

  it('narrows the list to the argument', async () => {
    const sent = await runCommand(clientFor(), 'venmo');
    expect(labels(sent[0][1])).toEqual(['Aug 8 · VENMO PAYMENT · $12 · Entertainment', 'Done']);
  });

  it('treats a whitespace-only argument as no filter at all', async () => {
    // The handler cannot tell `/recategorize` from `/recategorize `, and
    // "nothing matches" for an empty search would be a lie.
    const sent = await runCommand(clientFor(), '   ');
    expect(labels(sent[0][1])).toHaveLength(3);
  });

  it('says it cannot look up transactions when the database is missing', async () => {
    // `getNativeCategorizedSpending` answers [] for a path that is not there, so
    // without the guard this would read as "nothing is categorized".
    vi.mocked(existsSync).mockReturnValue(false);
    const sent = await runCommand(clientFor());
    expect(sent[0][0]).toBe(
      'The companion has no database access right now, so it can\'t look up your transactions.',
    );
    expect(vi.mocked(getNativeCategorizedSpending)).not.toHaveBeenCalled();
  });

  describe('the import notice\'s Recategorize button', () => {
    const sendNotice = async (client: any, txIds: string[]) => {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: async () => ({ ok: true }) })));
      await sendImportNotice(client, { botToken: 'T', chatId: '9' }, {
        imported: txIds.length,
        importedTransactions: txIds.map((txId) => ({
          txId, sfAccountId: 'sfin-1', description: 'TRADER JOE S #628', amountCents: 1200,
          currency: 'USD', accountName: 'Citi Double Cash', activityType: 'WITHDRAWAL',
          pending: false, inTransit: false,
        })),
      } as any);
    };

    it('opens a FRESH message scoped to the transactions that import brought in', async () => {
      const client = clientFor();
      await sendNotice(client, ['tx-a']);
      const deps = buildTelegramListenerDeps(client);
      const ui = fakeUi();
      await deps.onMenuCallback!({ data: 'cz:recat', chatId: 4242, messageId: 7 }, ui);
      // A new message, never an edit: the notice lists what imported and carries
      // its own dismiss buttons, and rendering the menu over it would destroy it.
      expect(ui.edit).not.toHaveBeenCalled();
      expect(ui.send.mock.calls.at(-1)![0]).toBe('Recategorize — tap a transaction');
      expect(labels(ui.send.mock.calls.at(-1)![1])).toEqual([
        'Aug 8 · TRADER JOE S #628 · $12 · Groceries',
        'Done',
      ]);
      // The spinner has to stop, and the new message is the only feedback.
      expect(ui.answer).toHaveBeenCalledWith();
    });

    it('falls back to the recent list when a restart lost what the notice was about', async () => {
      // `null` scope: the companion restarted, the memory died with it. An empty
      // screen would read as "that import filed nothing".
      rememberImportScope(null);
      const deps = buildTelegramListenerDeps(clientFor());
      const ui = fakeUi();
      await deps.onMenuCallback!({ data: 'cz:recat', chatId: 4242, messageId: 7 }, ui);
      expect(ui.send.mock.calls.at(-1)![0]).toBe('Recategorize — tap a transaction');
      expect(labels(ui.send.mock.calls.at(-1)![1])).toHaveLength(3);
    });

    it('works with no messageId at all, which the listener cannot promise', async () => {
      // The listener types `messageId` as `number` but lifts it off an untrusted
      // payload (`cq?.message?.message_id`), so `undefined` arrives under that type.
      await sendNotice(clientFor(), ['tx-a']);
      const deps = buildTelegramListenerDeps(clientFor());
      const ui = fakeUi();
      await deps.onMenuCallback!({ data: 'cz:recat', chatId: 4242, messageId: undefined as any }, ui);
      expect(ui.send.mock.calls.at(-1)![0]).toBe('Recategorize — tap a transaction');
      expect(ui.answer).toHaveBeenCalled();
    });

    it('never falls through to "that menu expired" — no session exists yet', async () => {
      await sendNotice(clientFor(), ['tx-a']);
      const deps = buildTelegramListenerDeps(clientFor());
      const ui = fakeUi();
      await deps.onMenuCallback!({ data: 'cz:recat', chatId: 4242, messageId: 7 }, ui);
      expect(ui.answer).not.toHaveBeenCalledWith('That menu expired — send /categorize again.');
    });

    it('puts a database failure on the fresh message as text, not as an exception', async () => {
      // Anticipated failures come back from the menu as a SCREEN, so this never
      // reaches the route's catch — it is the controller's own guard, seen from
      // this entry point. Named for what it actually proves.
      vi.mocked(getNativeSpendingCategories).mockImplementationOnce(() => { throw new Error('database is locked'); });
      const deps = buildTelegramListenerDeps(clientFor());
      const ui = fakeUi();
      await deps.onMenuCallback!({ data: 'cz:recat', chatId: 4242, messageId: 7 }, ui);
      expect(ui.send.mock.calls.at(-1)![0]).toBe('Couldn\'t look up your transactions — database is locked');
      expect(ui.answer).toHaveBeenCalledWith();
    });

    it('still clears the spinner when the fresh message itself cannot be delivered', async () => {
      // The one failure that DOES reach this route's catch: `ui.send` rejecting is
      // outside every guard the controller has. The listener's own `ui.send`
      // cannot reject — it catches internally — so this is a dep breaking its
      // contract, and the cost of not handling it is the real point: the
      // rejection would escape into the listener, which deliberately sends
      // nothing for a thrown menu tap, leaving the tapped button spinning until
      // Telegram gave up on it. The answer below is the only thing that stops
      // that, so it has to survive a throw on the way to it.
      const deps = buildTelegramListenerDeps(clientFor());
      const ui = fakeUi();
      ui.send.mockRejectedValueOnce(new Error('Telegram unreachable'));
      await expect(
        deps.onMenuCallback!({ data: 'cz:recat', chatId: 4242, messageId: 7 }, ui),
      ).resolves.toBeUndefined();
      // No toast, exactly as on the success path: there is no screen to explain,
      // and inventing one here would contradict a message that may yet arrive.
      expect(ui.answer).toHaveBeenCalledWith();
    });
  });
});

describe('semester pool riding the reports', () => {
  const POOL_CFG = JSON.stringify({ amountCents: 1_600_000, startDate: '2020-01-01', endDate: '2099-12-31' });
  const SHORT_POOL_CFG = JSON.stringify({ amountCents: 10_000, startDate: '2020-01-01', endDate: '2099-12-31' });

  const clientWith = (entries: Array<[string, string]> = []) => {
    const secrets = new Map<string, string>(entries);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null),
      setAddonSecret: vi.fn(async (_a: string, key: string, val: string) => { secrets.set(key, val); }),
    } as any;
    return { client, secrets };
  };
  const sentText = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([, body]) => JSON.parse((body as any).body).text).join('\n===\n');

  it('weekly check-in carries the pool section when a pool is set', async () => {
    const { client } = clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ['semester_pool', POOL_CFG],
    ]);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    await sendWeeklyTelegramReport(client);

    const text = sentText(fetchMock);
    // Mocked spend: 50 + 100 categorized, nothing uncategorized → $150 burned.
    expect(text).toContain('*Semester pool*');
    expect(text).toContain('left of $16,000');
  });

  it('weekly check-in is pool-free when none is set', async () => {
    const { client } = clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendWeeklyTelegramReport(client);
    expect(sentText(fetchMock)).not.toContain('Semester pool');
  });

  it('daily digest leaves a healthy pool to the weekly check-in', async () => {
    const { client } = clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ['semester_pool', POOL_CFG],
    ]);
    const text = await composeDailyDigestMessage(client);
    expect(text).not.toContain('pool');
  });

  it('daily digest carries the pool line once the pool is overspent', async () => {
    // $100 pool against the mocked $150 of spending.
    const { client } = clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ['semester_pool', SHORT_POOL_CFG],
    ]);
    const text = await composeDailyDigestMessage(client);
    expect(text).toContain('Pool overspent');
  });

  it('ignores the old pool_line switch — an overspent pool always says so', async () => {
    // The line only appears when the pool is in trouble (1.57), which is
    // exactly when switching it off would hide the one thing worth saying.
    const off = clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ['semester_pool', SHORT_POOL_CFG],
      ['pool_line', 'off'],
    ]);
    expect(await composeDailyDigestMessage(off.client)).toContain('Pool overspent');
  });
});

describe('/pool command', () => {
  const clientWith = (entries: Array<[string, string]> = []) => {
    const secrets = new Map<string, string>(entries);
    const client = {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;
    return { client, secrets };
  };
  const run = async (client: any, args: string) => {
    const sent: string[] = [];
    await buildTelegramCommandHandler(client)({ command: 'pool', args }, async (t: string) => { sent.push(t); });
    return sent;
  };

  const runWithKeyboard = async (client: any, args: string) => {
    const sent: Array<[string, any]> = [];
    await buildTelegramCommandHandler(client)({ command: 'pool', args }, async (t: string, k?: any) => { sent.push([t, k]); });
    return sent;
  };
  const datas = (k: any) => (k?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data);

  it('offers Set and Clear buttons under an existing pool', async () => {
    const { client } = clientWith([['semester_pool', JSON.stringify({ amountCents: 1_600_000, startDate: '2020-01-01', endDate: '2099-12-31' })]]);
    const sent = await runWithKeyboard(client, '');
    expect(datas(sent[0][1])).toEqual(['cz:ak:go:pool-set', 'cz:ak:go:pool-clear']);
  });

  it('offers only Set when there is no pool', async () => {
    const { client } = clientWith();
    const sent = await runWithKeyboard(client, '');
    expect(datas(sent[0][1])).toEqual(['cz:ak:go:pool-set']);
  });

  it('sets the pool through the questions exactly as the one-liner does', async () => {
    const { client, secrets } = clientWith();
    const controller = buildCategorizeController(client);
    const asks = buildAskSessions(client, controller);
    const sent: Array<[string, any]> = [];
    const send = async (t: string, k?: any) => { sent.push([t, k]); };
    await asks.start('pool-set', send);
    await asks.onText('500', send);
    await asks.onText('2099-01-15', send);
    const save = datas(sent[sent.length - 1][1])[0];
    const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send };
    await asks.onCallback({ data: save } as any, ui as any);
    const stored = JSON.parse(secrets.get('semester_pool')!);
    expect(stored).toMatchObject({ amountCents: 50_000, endDate: '2099-01-15' });
    expect(sent[sent.length - 1][0]).toContain('Pool set.');
  });

  it('clears the pool through the confirmation question', async () => {
    const { client, secrets } = clientWith([['semester_pool', JSON.stringify({ amountCents: 1, startDate: '2020-01-01', endDate: '2099-12-31' })]]);
    const asks = buildAskSessions(client, buildCategorizeController(client));
    const sent: string[] = [];
    const send = async (t: string) => { sent.push(t); };
    await asks.start('pool-clear', send);
    await asks.onText('Yes, clear', send);
    expect(secrets.get('semester_pool')).toBe('');
    expect(sent[sent.length - 1].toLowerCase()).toContain('cleared');
  });

  it('sets a pool starting today and confirms with the sustainable pace', async () => {
    const { client, secrets } = clientWith();
    const sent = await run(client, '500 2099-01-15');
    const stored = JSON.parse(secrets.get('semester_pool')!);
    expect(stored.amountCents).toBe(50_000);
    expect(stored.endDate).toBe('2099-01-15');
    expect(stored.startDate).toBe(new Date().toISOString().slice(0, 10));
    expect(sent.join('\n')).toContain('/wk');
  });

  it('shows the pool when asked with no arguments', async () => {
    const { client } = clientWith([['semester_pool', JSON.stringify({ amountCents: 1_600_000, startDate: '2020-01-01', endDate: '2099-12-31' })]]);
    const sent = await run(client, '');
    expect(sent.join('\n')).toContain('Semester pool');
  });

  it('offers the usage line when no pool exists to show', async () => {
    const { client } = clientWith();
    const sent = await run(client, '');
    expect(sent.join('\n')).toContain('/pool 16000');
  });

  it('clears the pool on /pool off', async () => {
    const { client, secrets } = clientWith([['semester_pool', JSON.stringify({ amountCents: 1, startDate: '2020-01-01', endDate: '2099-12-31' })]]);
    const sent = await run(client, 'off');
    expect(secrets.get('semester_pool')).toBe('');
    expect(sent.join('\n').toLowerCase()).toContain('cleared');
  });

  it('replies with usage on arguments it cannot parse', async () => {
    const { client } = clientWith();
    const sent = await run(client, 'lots of money');
    expect(sent.join('\n')).toContain('/pool 16000');
  });
});

describe('pool_status publish', () => {
  it('publishes an empty pool_status after a sync when no pool is configured', async () => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    // Same fs-mock pinning as the report_cube test below: the skip is silent
    // by design, so position in this file must not decide the outcome.
    vi.mocked(existsSync).mockReturnValue(true);
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient as any).mockClear();

    await runCompanionSync();

    const instance = (vi.mocked(WealthfolioClient as any).mock.instances.at(-1)) as any;
    expect(instance.setAddonSecret).toHaveBeenCalledWith('simplefin-sync', 'pool_status', '');
  });
});

describe('report_cube publish', () => {
  it('publishes a versioned cube after a sync', async () => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    // Earlier tests leave the module-level fs mock returning false, and the
    // publish's missing-database skip is deliberately SILENT — pin it true or
    // this test's outcome depends on file position.
    vi.mocked(existsSync).mockReturnValue(true);
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient as any).mockClear();
    // Pin the FULL client shape: an earlier test overrides the constructor's
    // mockImplementation with one lacking getAccounts (mockClear never undoes
    // implementations), and the cube's accountMeta read genuinely needs it —
    // in the full suite this test would otherwise exercise that test's client.
    vi.mocked(WealthfolioClient as any).mockImplementation(function (this: any) {
      this.login = vi.fn(async () => {});
      this.getAddonSecret = vi.fn(async (_a: string, key: string) => (
        key === 'simplefin_access_url' ? 'https://user:pass@bridge.simplefin.org/simplefin' : null
      ));
      this.setAddonSecret = vi.fn(async () => {});
      this.getAccounts = vi.fn(async () => []);
    });

    await runCompanionSync();

    const instance = (vi.mocked(WealthfolioClient as any).mock.instances.at(-1)) as any;
    const call = instance.setAddonSecret.mock.calls.find((c: any[]) => c[1] === 'report_cube');
    expect(call).toBeTruthy();
    expect(JSON.parse(call[2]).version).toBe(1);
  });
});

describe('audit_snapshot publish', () => {
  /** The full client shape, pinned for the same reason as report_cube's test. */
  const pinClient = async (setAddonSecret: (addon: string, key: string, value: string) => Promise<void>) => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient as any).mockClear();
    vi.mocked(WealthfolioClient as any).mockImplementation(function (this: any) {
      this.login = vi.fn(async () => {});
      this.getAddonSecret = vi.fn(async (_a: string, key: string) => (
        key === 'simplefin_access_url' ? 'https://user:pass@bridge.simplefin.org/simplefin' : null
      ));
      this.setAddonSecret = vi.fn(setAddonSecret);
      this.getAccounts = vi.fn(async () => []);
    });
    return () => (vi.mocked(WealthfolioClient as any).mock.instances.at(-1)) as any;
  };

  it('publishes the checks after a sync', async () => {
    const instance = await pinClient(async () => {});
    await runCompanionSync();
    const call = instance().setAddonSecret.mock.calls.find((c: any[]) => c[1] === 'audit_snapshot');
    expect(call).toBeTruthy();
    expect(JSON.parse(call[2]).v).toBe(1);
  });

  it('logs a publish that fails and returns the sync’s result unchanged', async () => {
    await pinClient(async (_a, key) => { if (key === 'audit_snapshot') throw new Error('disk full'); });
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runCompanionSync();
      expect(result.imported).toBe(2);
      expect(result.errors).toEqual([]);
      expect(logs.mock.calls.flat().join('\n')).toContain('Audit snapshot publish failed');
    } finally {
      logs.mockRestore();
    }
  });

  it('logs once and keeps the sync’s result when the publish rejects over budget', async () => {
    const audit = await import('./audit-facts.js');
    const spy = vi.spyOn(audit, 'publishAuditSnapshot').mockRejectedValue(
      new Error('audit snapshot over budget after trimming; keeping the previous one'));
    await pinClient(async () => {});
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runCompanionSync();
      expect(result.imported).toBe(2);
      expect(result.errors).toEqual([]);
      const lines = logs.mock.calls.flat().filter((l) => String(l).includes('Audit snapshot publish failed'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('over budget');
    } finally {
      logs.mockRestore();
      spy.mockRestore();
    }
  });

  it('publishes only after the stuck-transfer and large-transaction alerts have gone out', async () => {
    // Its REST reads have no timeout: a slow one must never hold an alert back.
    const order: string[] = [];
    const audit = await import('./audit-facts.js');
    const spy = vi.spyOn(audit, 'publishAuditSnapshot').mockImplementation(async () => { order.push('publish'); return true; });
    vi.mocked(runSyncCore).mockResolvedValueOnce({
      ...FAKE_SYNC_RESULT,
      stuckTransferAlerts: [{ outTxId: 'tx-out', description: 'Payment ↔ Payment', amountCents: 130000, currency: 'USD' }],
      largeTransactionAlerts: [{ txId: 'tx-1', description: 'DELTA AIR LINES', amountCents: 124000, currency: 'USD', accountName: 'Spend' }],
    });
    const secrets = new Map<string, string>([
      ['simplefin_access_url', 'https://user:pass@bridge.simplefin.org/simplefin'],
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', dailyReportEnabled: false })],
    ]);
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient as any).mockImplementation(function (this: any) {
      this.login = vi.fn(async () => {});
      this.getAddonSecret = vi.fn(async (_a: string, key: string) => secrets.get(key) ?? null);
      this.setAddonSecret = vi.fn(async (_a: string, key: string, value: string) => { secrets.set(key, value); });
      this.getAccounts = vi.fn(async () => []);
    });
    const previousFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async () => { order.push('telegram'); return { json: async () => ({ ok: true }) }; }));
    try {
      await runCompanionSync();
      const before = order.slice(0, order.indexOf('publish'));
      expect(order).toContain('publish');
      expect(before.filter((o) => o === 'telegram')).toHaveLength(2);
    } finally {
      vi.stubGlobal('fetch', previousFetch);
      spy.mockRestore();
    }
  });
});

describe('cash_forecast publish', () => {
  /** The full client shape, pinned for the same reason as report_cube's test. */
  const pinClient = async (setAddonSecret: (addon: string, key: string, value: string) => Promise<void>) => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient as any).mockClear();
    vi.mocked(WealthfolioClient as any).mockImplementation(function (this: any) {
      this.login = vi.fn(async () => {});
      this.getAddonSecret = vi.fn(async (_a: string, key: string) => (
        key === 'simplefin_access_url' ? 'https://user:pass@bridge.simplefin.org/simplefin' : null
      ));
      this.setAddonSecret = vi.fn(setAddonSecret);
      this.getAccounts = vi.fn(async () => []);
    });
    return () => (vi.mocked(WealthfolioClient as any).mock.instances.at(-1)) as any;
  };

  it('publishes the forecast after a sync — with nothing mapped, why there is none', async () => {
    const instance = await pinClient(async () => {});
    await runCompanionSync();
    const call = instance().setAddonSecret.mock.calls.find((c: any[]) => c[1] === 'cash_forecast');
    expect(call).toBeTruthy();
    expect(JSON.parse(call[2])).toMatchObject({ v: 1, ok: false, reason: 'No cash account is mapped, so there is nothing to forecast.' });
  });

  it('logs a publish that fails and returns the sync’s result unchanged', async () => {
    await pinClient(async (_a, key) => { if (key === 'cash_forecast') throw new Error('disk full'); });
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runCompanionSync();
      expect(result.imported).toBe(2);
      expect(result.errors).toEqual([]);
      expect(logs.mock.calls.flat().join('\n')).toContain('Cash forecast publish failed');
    } finally {
      logs.mockRestore();
    }
  });
});

describe('post-sync publish order: the forecast before the live editions', () => {
  const run = async (failKey?: string) => {
    process.env.WEALTHFOLIO_API_URL = 'http://wf';
    process.env.WEALTHFOLIO_PASSWORD = 'pw';
    vi.mocked(existsSync).mockReturnValue(true);
    const writes: string[] = [];
    const { WealthfolioClient } = await import('./wealthfolio.js');
    vi.mocked(WealthfolioClient as any).mockClear();
    vi.mocked(WealthfolioClient as any).mockImplementation(function (this: any) {
      this.login = vi.fn(async () => {});
      this.getAddonSecret = vi.fn(async (_a: string, key: string) => (
        key === 'simplefin_access_url' ? 'https://user:pass@bridge.simplefin.org/simplefin' : null
      ));
      this.setAddonSecret = vi.fn(async (_a: string, key: string) => {
        if (key === failKey) throw new Error('disk full');
        writes.push(key);
      });
      this.getAccounts = vi.fn(async () => []);
    });
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCompanionSync();
    } finally {
      logs.mockRestore();
    }
    return writes;
  };

  it('publishes the cube and the forecast, then the live editions', async () => {
    const writes = await run();
    const live = writes.findIndex((k) => k.startsWith('reports_'));
    expect(live).toBeGreaterThan(-1);
    expect(writes.indexOf('report_cube')).toBeGreaterThan(-1);
    expect(writes.indexOf('cash_forecast')).toBeGreaterThan(-1);
    expect(writes.indexOf('report_cube')).toBeLessThan(writes.indexOf('cash_forecast'));
    expect(writes.indexOf('cash_forecast')).toBeLessThan(live);
  });

  it('a forecast that fails to publish still lets the live editions go out', async () => {
    const writes = await run('cash_forecast');
    expect(writes).not.toContain('cash_forecast');
    expect(writes.some((k) => k.startsWith('reports_'))).toBe(true);
  });
});

describe('daily digest: version skew + update line', () => {
  const clientWith = (entries: Array<[string, string]> = []) => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ...entries,
    ]);
    return {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;
  };

  it('warns when the addon zip and the companion image are different builds', async () => {
    // The two halves deploy separately; a half-finished update is otherwise
    // visible only on a Sync-page footer nobody re-reads after updating.
    // Spelled out in the archive (the Reports tab has no button to unfold a
    // count), and folded into "things to fix" behind a button in Telegram.
    const digest = await composeDailyDigest(clientWith([['addon_version', '0.0.1']]));
    expect(digest!.archive).toContain('different builds');
    expect(digest!.archive).toContain('v0.0.1');
    expect(digest!.text).toContain('🧹 *1 thing to fix*');
    expect(digest!.text).not.toContain('different builds');
    expect(digest!.keyboard?.inline_keyboard[0][0].callback_data).toBe('cz:fx:o');
  });

  it('defaults to the attention view, and does not mistake a legacy stored "all" for a choice', async () => {
    // Before 1.57.0 the Notifications tab wrote digestCategoryMode: 'all' on
    // every save, so that value says nothing about what the reader wanted.
    // The mocked month: Groceries $550 of $800, Dining $550 of $500.
    const legacy = await composeDailyDigestMessage(clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestCategoryMode: 'all' })],
    ]));
    expect(legacy).toContain('Dining');
    expect(legacy).not.toContain('Groceries');
    const chosen = await composeDailyDigestMessage(clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
    ]));
    expect(chosen).toContain('Groceries');
  });

  it('leaves a snoozed finding out of both forms, and carries no button when nothing is folded', async () => {
    const all = await composeDailyDigest(clientWith([['addon_version', '0.0.1']]));
    const fold = all!.archive.match(/addon v0\.0\.1/);
    expect(fold).toBeTruthy();
    const key = `version-skew:running:0.0.1:${(await import('../../shared/version.js')).SIMPLEFIN_SYNC_VERSION}`;
    const snoozed = await composeDailyDigest(clientWith([
      ['addon_version', '0.0.1'],
      ['finding_snoozes', JSON.stringify({ [key]: new Date(Date.now() + 86_400_000).toISOString() })],
    ]));
    expect(snoozed!.archive).not.toContain('different builds');
    expect(snoozed!.text).not.toContain('to fix');
    expect(snoozed!.keyboard).toBeUndefined();
  });

  it('says nothing about versions when the addon has not published one', async () => {
    // Old zips never wrote the secret; alarming on absence would flag every
    // companion-first updater forever.
    const text = await composeDailyDigestMessage(clientWith());
    expect(text).not.toContain('different builds');
  });

  it('appends the update line when a newer release exists', async () => {
    const fetcher = vi.fn(async () => '999.0.0');
    const prev = { armed: updateCheckDeps.armed, fetch: updateCheckDeps.fetchLatestVersion };
    try {
      updateCheckDeps.armed = true;
      updateCheckDeps.fetchLatestVersion = fetcher;
      const text = await composeDailyDigestMessage(clientWith());
      expect(text).toContain('v999.0.0 is available');
      expect(text).toContain('release page');
    } finally {
      updateCheckDeps.armed = prev.armed;
      updateCheckDeps.fetchLatestVersion = prev.fetch;
    }
  });

  it('does not phone GitHub unless the daemon armed the check at startup', async () => {
    // The unit suite (and the addon-driven /report path in a broken install)
    // must never depend on an external API being reachable.
    const fetcher = vi.fn(async () => '999.0.0');
    const prev = updateCheckDeps.fetchLatestVersion;
    try {
      updateCheckDeps.fetchLatestVersion = fetcher;
      const text = await composeDailyDigestMessage(clientWith());
      expect(fetcher).not.toHaveBeenCalled();
      expect(text).not.toContain('is available');
    } finally {
      updateCheckDeps.fetchLatestVersion = prev;
    }
  });
});

describe('the cash forecast in the reports (project 5)', () => {
  const forecast = (at: Date, over: Record<string, unknown> = {}) => JSON.stringify({
    v: 1, at: at.toISOString(), ok: true, cashCents: 248107, lowCents: 124000, lowDate: '2026-11-13',
    days: 30, basedOnMonths: 3, dailySpendCents: 4210,
    accounts: [{ name: 'PNC Checking', cents: 248107, asOf: '2026-10-14' }], bills: [], ...over,
  });
  const clientWith = (entries: Array<[string, string]>, tg: Record<string, unknown> = {}) => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', ...tg })],
      ...entries,
    ]);
    return {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;
  };
  // Earlier tests leave the module-level fs mock answering false, and a
  // report with no database is null: pin it.
  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(true);
  });
  const SUNDAY = new Date(2026, 9, 18, 20, 0, 0);
  const LINE = 'Next 30 days: $1,240 left at the low point (Nov 13) if nothing comes in.';

  it('the weekly check-in carries the forecast line in Full, not in Brief', async () => {
    const fresh = forecast(new Date(2026, 9, 18, 19, 0, 0));
    expect(await composeWeeklyReportMessage(clientWith([['cash_forecast', fresh]]), SUNDAY, {})).toContain(`\n\n${LINE}`);
    const brief = await composeWeeklyReportMessage(clientWith([['cash_forecast', fresh]]), SUNDAY, { reportDetail: 'brief' });
    expect(brief).not.toContain('Next 30 days');
    const none = await composeWeeklyReportMessage(clientWith([], { reportDetail: 'brief' }), SUNDAY, { reportDetail: 'brief' });
    expect(brief).toBe(none);
  });

  it('leaves an old, failed or unreadable forecast out of the weekly check-in', async () => {
    for (const value of [
      forecast(new Date(2026, 9, 15, 19, 0, 0)),
      JSON.stringify({ v: 1, at: new Date(2026, 9, 18, 19, 0, 0).toISOString(), ok: false, reason: 'No cash account is mapped, so there is nothing to forecast.' }),
      '{oops',
    ]) {
      expect(await composeWeeklyReportMessage(clientWith([['cash_forecast', value]]), SUNDAY, {})).not.toContain('Next 30 days');
    }
  });

  describe('the daily report', () => {
    const MORNING = new Date(2026, 9, 14, 8, 0, 0);
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(MORNING);
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const short = (shortDate: string) => forecast(new Date(2026, 9, 14, 7, 0, 0), { lowCents: -30000, shortDate });
    const WARNING = '⚠️ Cash may run short around Oct 28 if nothing comes in.';

    it('warns when cash may run short within 14 days — in Brief too — and archives the warning', async () => {
      for (const tg of [{}, { reportDetail: 'brief' }]) {
        const digest = (await composeDailyDigest(clientWith([['cash_forecast', short('2026-10-28')]], tg), { requireTelegram: false }))!;
        expect(digest.text).toContain(`\n\n${WARNING}`);
        expect(digest.archive).toContain(`\n\n${WARNING}`);
      }
    });

    it('leaves Brief and Full exactly as they were with no forecast, an old one, a failed one or an unreadable one', async () => {
      const old = forecast(new Date(2026, 9, 11, 7, 0, 0), { lowCents: -30000, shortDate: '2026-10-28' });
      const failed = JSON.stringify({ v: 1, at: new Date(2026, 9, 14, 7, 0, 0).toISOString(), ok: false, reason: 'No cash account is mapped, so there is nothing to forecast.' });
      for (const tg of [{ reportDetail: 'brief' }, {}]) {
        const base = (await composeDailyDigest(clientWith([], tg), { requireTelegram: false }))!;
        for (const value of [old, failed, '{oops']) {
          const got = (await composeDailyDigest(clientWith([['cash_forecast', value]], tg), { requireTelegram: false }))!;
          expect(got.text).toBe(base.text);
          expect(got.archive).toBe(base.archive);
        }
      }
    });

    it('says nothing at 15 days, or when cash lasts', async () => {
      const later = (await composeDailyDigest(clientWith([['cash_forecast', short('2026-10-29')]]), { requireTelegram: false }))!;
      expect(later.text).not.toContain('run short');
      const lasts = (await composeDailyDigest(clientWith([['cash_forecast', forecast(new Date(2026, 9, 14, 7, 0, 0))]]), { requireTelegram: false }))!;
      expect(lasts.text).not.toContain('Next 30 days');
      expect(lasts.text).not.toContain('run short');
    });
  });
});

describe('subscriptions in the reports', () => {
  const cubeWith = (subscriptions: unknown) => JSON.stringify({
    version: 1, asOf: new Date().toISOString(), months: ['2026-09'],
    categories: [], accounts: [], spend: [[]], uncategorized: [[]], income: [[]],
    budgets: [[]], merchants: [[]], feesInterest: [0], netWorth: [null], liquid: [null],
    pool: null, subscriptions,
  });
  const clientWith = (entries: Array<[string, string]> = []) => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all' })],
      ...entries,
    ]);
    return {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;
  };
  const daysAgoDate = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);

  /** DetectedSubscription exactly as a 1.60 companion publishes it. */
  const det = (name: string, over: Record<string, unknown> = {}) => ({
    name, monthlyCents: 1199, count: 5, lastDate: '2026-09-15', lastCents: 1199, prevCents: 1199, creep: false,
    kind: 'subscription', recent: [{ date: '2026-09-15', cents: 1199 }], ...over,
  });
  const cubeR2 = (subscriptions: unknown[]) => JSON.stringify({
    version: 1, asOf: '2026-10-12T06:00:00.000Z', months: ['2026-09', '2026-10'], categories: [], accounts: [],
    spend: [[], []], uncategorized: [[], []], income: [[], []], budgets: [[], []], merchants: [[], []],
    feesInterest: [0, 0], netWorth: [null, null], liquid: [null, null], pool: null, subscriptions,
  });
  /** Oct 12: SPOTIFY due in 3 days, RENT due in 4, a fresh price rise with a
   *  Markdown star in the bank's name, NETFLIX's Oct 3 charge missing. */
  const MORNING = () => cubeR2([
    det('SPOTIFY', { lastDate: '2026-09-15' }),
    det('RENT LLC', { kind: 'bill', monthlyCents: 80000, lastCents: 80000, lastDate: '2026-09-16' }),
    det('PAYPAL *HULU', { monthlyCents: 999, lastCents: 1099, creep: true, lastDate: '2026-10-10' }),
    det('NETFLIX', { monthlyCents: 1549, lastCents: 1549, lastDate: '2026-09-03' }),
  ]);
  const REMIND_SPOTIFY = JSON.stringify({ v: 1, remind: { SPOTIFY: 3 } });
  const at = async <T>(date: Date, fn: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers();
    vi.setSystemTime(date);
    try { return await fn(); } finally { vi.useRealTimers(); }
  };
  const MORNING_8AM = new Date(2026, 9, 12, 8, 0, 0);

  it('the morning block sits after the spending summary: reminders, the week, the price rise, "cancelled?"', async () => {
    const client = clientWith([['report_cube', MORNING()], ['subscription_prefs', REMIND_SPOTIFY]]);
    const digest = (await at(MORNING_8AM, () => composeDailyDigest(client, { requireTelegram: false })))!;
    const block = [
      '*Coming up*',
      '🔔 SPOTIFY charges in 3 days · $11.99',
      'RENT LLC Oct 16 · about $800',
      '📈 PAYPAL \\*HULU charged $10.99 — up from its usual $9.99.',
      "✓ NETFLIX didn't charge Oct 3 — cancelled?",
    ].join('\n');
    expect(digest.text).toContain(block);
    expect(digest.text.indexOf('*Coming up*')).toBeGreaterThan(digest.text.indexOf('Daily Spending Check'));
    // The Reports tab and push carry the block too — as text, without buttons.
    expect(digest.archive).toContain(block);
    const rows = digest.keyboard!.inline_keyboard;
    expect(rows[0]).toEqual([{ text: '💳 Subscriptions', callback_data: 'cz:sb:o' }]);
    expect(rows[1]).toEqual([{ text: '🙈 Hide NETFLIX', callback_data: `cz:sb:hr:${findingHandle('NETFLIX')}` }]);
  });

  it('a linked hand-added entry that went overdue gets the "cancelled?" line and a Hide button', async () => {
    const manual = { id: 'hulu0001', name: 'Hulu', cents: 999, cadence: 'monthly', nextDate: '2026-10-02', merchant: 'HULU' };
    const client = clientWith([
      ['report_cube', cubeR2([det('HULU', { monthlyCents: 999, lastCents: 999, lastDate: '2026-09-02' })])],
      ['subscription_prefs', JSON.stringify({ v: 1, manual: [manual] })],
    ]);
    const digest = (await at(MORNING_8AM, () => composeDailyDigest(client, { requireTelegram: false })))!;
    expect(digest.text).toContain("✓ Hulu didn't charge Oct 2 — cancelled?");
    expect(digest.keyboard!.inline_keyboard[1]).toEqual([{ text: '🙈 Hide Hulu', callback_data: `cz:sb:hr:${findingHandle('m:hulu0001')}` }]);
  });

  it('a Brief morning leaves out the week ahead', async () => {
    const client = clientWith([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, reportDetail: 'brief' })],
      ['report_cube', MORNING()], ['subscription_prefs', REMIND_SPOTIFY],
    ]);
    const text = (await at(MORNING_8AM, () => composeDailyDigestMessage(client)))!;
    expect(text).toContain('*Coming up*\n🔔 SPOTIFY charges in 3 days · $11.99\n📈');
    expect(text).not.toContain('RENT LLC Oct 16');
  });

  // Review Focus: a bank name with Markdown characters on the morning report.
  it('a bank name with * or _ is escaped and kept out of bold — Telegram would refuse the whole report', async () => {
    const client = clientWith([['report_cube', cubeR2([
      det('SQ *COFFEE_CLUB', { monthlyCents: 900, lastCents: 1000, creep: true, lastDate: '2026-10-11' }),
    ])]]);
    const text = (await at(MORNING_8AM, () => composeDailyDigestMessage(client)))!;
    expect(text).toContain('\n📈 SQ \\*COFFEE\\_CLUB charged $10 — up from its usual $9.');
    expect(text).not.toContain('SQ *COFFEE_CLUB');
  });

  it('nothing to say: no block and no subscription buttons', async () => {
    const client = clientWith([['report_cube', cubeR2([det('ADOBE', { monthlyCents: 5499, lastCents: 5499, lastDate: '2026-09-25' })])]]);
    const digest = (await at(MORNING_8AM, () => composeDailyDigest(client, { requireTelegram: false })))!;
    expect(digest.text).not.toContain('Coming up');
    expect(JSON.stringify(digest.keyboard ?? null)).not.toContain('cz:sb:');
  });

  it('weekly: the subscriptions line from the roster, next week under it, and See all', async () => {
    const client = clientWith([
      ['report_cube', cubeR2([
        det('SPOTIFY', { lastDate: '2026-09-15' }),
        det('RENT LLC', { kind: 'bill', monthlyCents: 80000, lastCents: 80000, lastDate: '2026-09-16' }),
        det('ADOBE', { monthlyCents: 5499, lastCents: 5499, lastDate: '2026-09-25' }),
      ])],
      ['subscription_prefs', JSON.stringify({ v: 1, names: { SPOTIFY: 'Spotify' } })],
    ]);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await at(new Date(2026, 9, 11, 20, 0, 0), () => sendWeeklyTelegramReport(client)); // Sunday 8pm
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body.text).toContain('*Subscriptions* — $66.98/mo across 2\nNext week: 2 charges · $811.99');
    expect(body.reply_markup).toEqual({ inline_keyboard: [[{ text: 'See all', callback_data: 'cz:sb:o' }]] });
  });

  it("the Reports tab's weekly copy is the same text, still a plain string", async () => {
    const client = clientWith([['report_cube', cubeR2([det('SPOTIFY', { lastDate: '2026-09-15' })])]]);
    const text = await composeWeeklyReportMessage(client, new Date(2026, 9, 11, 20, 0, 0), {});
    expect(text).toContain('*Subscriptions* — $11.99/mo across 1\nNext week: 1 charge · $11.99');
  });

  it('weekly check-in totals the detected subscriptions, maybes excluded', async () => {
    const client = clientWith([['report_cube', cubeWith([
      { name: 'ADOBE', monthlyCents: 5499, count: 4, lastDate: daysAgoDate(3), lastCents: 5499, creep: false },
      { name: 'SPOTIFY', monthlyCents: 1099, count: 5, lastDate: daysAgoDate(10), lastCents: 1099, creep: false },
      // On-the-bubble detections are for the card, never for the money total.
      { name: 'MYSTERY BOX', monthlyCents: 9900, count: 2, lastDate: daysAgoDate(4), lastCents: 9900, creep: false, kind: 'possible' },
      // A bill counts only once the user has confirmed it on the card.
      { name: 'DUKE ENERGY', monthlyCents: 12000, count: 4, lastDate: daysAgoDate(5), lastCents: 12000, creep: false, kind: 'bill' },
    ])]]);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendWeeklyTelegramReport(client);
    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).toContain('Subscriptions');
    expect(text).toContain('$65.98/mo across 2');
  });

  it('a dismissed subscription is absent from the weekly total and the creep line', async () => {
    // "I've canceled already" — dismissing on the card writes the secret, and
    // every Telegram mention must honor it without waiting for a sync.
    const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
    const client = clientWith([
      ['report_cube', cubeWith([
        { name: 'ADOBE', monthlyCents: 5499, count: 4, lastDate: daysAgo(3), lastCents: 5499, creep: false },
        { name: 'QR LIBRARY', monthlyCents: 999, count: 4, lastDate: daysAgo(2), lastCents: 1099, creep: true },
      ])],
      ['hidden_subscriptions', JSON.stringify(['QR LIBRARY'])],
    ]);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendWeeklyTelegramReport(client);
    const weekly = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(weekly).toContain('$54.99/mo across 1');
    const daily = await composeDailyDigestMessage(client);
    expect(daily).not.toContain('QR LIBRARY');
  });

  it('a confirmed bill joins the weekly money total', async () => {
    const client = clientWith([
      ['report_cube', cubeWith([
        { name: 'RENT LLC', monthlyCents: 125000, count: 6, lastDate: daysAgoDate(3), lastCents: 125000, creep: false, kind: 'bill' },
      ])],
      ['confirmed_subscriptions', JSON.stringify(['RENT LLC'])],
    ]);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendWeeklyTelegramReport(client);
    expect(JSON.parse((fetchMock.mock.calls[0][1] as any).body).text).toContain('$1,250/mo across 1');
  });

  it('daily digest flags a fresh price creep, once it is stale it stops', async () => {
    const fresh = clientWith([['report_cube', cubeWith([
      { name: 'SPOTIFY', monthlyCents: 1099, count: 5, lastDate: daysAgoDate(1), lastCents: 1199, creep: true },
    ])]]);
    const stale = clientWith([['report_cube', cubeWith([
      { name: 'SPOTIFY', monthlyCents: 1099, count: 5, lastDate: daysAgoDate(9), lastCents: 1199, creep: true },
    ])]]);
    const freshText = await composeDailyDigestMessage(fresh);
    const staleText = await composeDailyDigestMessage(stale);
    expect(freshText).toContain('SPOTIFY charged $11.99');
    expect(freshText).toContain('up from its usual $10.99');
    expect(staleText).not.toContain('up from its usual');
  });

  describe('news while the daily report is off (1.60)', () => {
    const OFF = JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, dailyReportEnabled: false });
    const sends = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
      .filter((c: any[]) => String(c[0]).includes('/sendMessage'))
      .map((c: any[]) => JSON.parse(c[1].body));
    const memo = async (client: any) => {
      const raw = await client.getAddonSecret('simplefin-sync', 'subscription_news_sent');
      return raw ? JSON.parse(raw) : null;
    };

    it('one message with every new line and its buttons', async () => {
      const client = clientWith([['telegram_config', OFF], ['report_cube', MORNING()], ['subscription_prefs', REMIND_SPOTIFY]]);
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);
      await at(MORNING_8AM, () => sendDailyTelegramReport(client));
      const [body, ...more] = sends(fetchMock);
      expect(more).toEqual([]);
      expect(body.text).toBe([
        '*Coming up*',
        '🔔 SPOTIFY charges in 3 days · $11.99',
        '📈 PAYPAL \\*HULU charged $10.99 — up from its usual $9.99.',
        "✓ NETFLIX didn't charge Oct 3 — cancelled?",
      ].join('\n'));
      expect(body.reply_markup.inline_keyboard).toEqual([
        [{ text: '💳 Subscriptions', callback_data: 'cz:sb:o' }],
        [{ text: '🙈 Hide NETFLIX', callback_data: `cz:sb:hr:${findingHandle('NETFLIX')}` }],
      ]);
      expect(await memo(client)).toEqual({
        'SPOTIFY|remind|2026-10-15': '2026-10-12',
        'PAYPAL *HULU|creep|2026-10-10': '2026-10-12',
        'NETFLIX|cancel|2026-10-03': '2026-10-12',
      });
    });

    // Review Focus: daily report off, and the companion down on the reminder's first morning.
    it('a reminder goes out on the first morning inside its window that the companion runs — and only once', async () => {
      const client = clientWith([
        ['telegram_config', OFF],
        ['report_cube', cubeR2([det('SPOTIFY', { lastDate: '2026-09-15' })])],
        ['subscription_prefs', REMIND_SPOTIFY],
      ]);
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);
      await at(new Date(2026, 9, 11, 8, 0, 0), () => sendDailyTelegramReport(client)); // 4 days out: too early
      expect(sends(fetchMock)).toEqual([]);
      // Oct 12: the companion was down. Oct 13: two days out, still inside the window.
      await at(new Date(2026, 9, 13, 8, 0, 0), () => sendDailyTelegramReport(client));
      expect(sends(fetchMock).map((b) => b.text)).toEqual(['*Coming up*\n🔔 SPOTIFY charges in 2 days · $11.99']);
      await at(new Date(2026, 9, 14, 8, 0, 0), () => sendDailyTelegramReport(client));
      expect(sends(fetchMock)).toHaveLength(1);
      expect(await memo(client)).toEqual({ 'SPOTIFY|remind|2026-10-15': '2026-10-13' });
    });

    it('a message Telegram refuses is not recorded, so the next morning tries again', async () => {
      const client = clientWith([
        ['telegram_config', OFF],
        ['report_cube', cubeR2([det('SPOTIFY', { lastDate: '2026-09-15' })])],
        ['subscription_prefs', REMIND_SPOTIFY],
      ]);
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: false, error_code: 400, description: 'Bad Request' }) }));
      vi.stubGlobal('fetch', fetchMock);
      await at(new Date(2026, 9, 13, 8, 0, 0), () => sendDailyTelegramReport(client));
      expect(await memo(client)).toBeNull();
      fetchMock.mockImplementation(async () => ({ json: async () => ({ ok: true }) }));
      await at(new Date(2026, 9, 14, 8, 0, 0), () => sendDailyTelegramReport(client));
      expect(sends(fetchMock).at(-1).text).toBe('*Coming up*\n🔔 SPOTIFY charges tomorrow · $11.99');
      expect(await memo(client)).toEqual({ 'SPOTIFY|remind|2026-10-15': '2026-10-14' });
    });

    describe('a memo that cannot be trusted (R2-17)', () => {
      const spotify = () => [
        ['telegram_config', OFF],
        ['report_cube', cubeR2([det('SPOTIFY', { lastDate: '2026-09-15' })])],
        ['subscription_prefs', REMIND_SPOTIFY],
      ] as Array<[string, string]>;

      it('a thrown memo read skips the morning, writes nothing, and the next morning sends once', async () => {
        const client = clientWith(spotify());
        const real = client.getAddonSecret;
        let broken = true;
        client.getAddonSecret = vi.fn(async (a: string, k: string) => {
          if (broken && k === 'subscription_news_sent') throw new Error('network down');
          return real(a, k);
        });
        const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
        vi.stubGlobal('fetch', fetchMock);
        await at(new Date(2026, 9, 13, 8, 0, 0), () => sendDailyTelegramReport(client));
        expect(sends(fetchMock)).toEqual([]);
        expect(client.setAddonSecret.mock.calls.filter((c: any[]) => c[1] === 'subscription_news_sent')).toEqual([]);
        broken = false;
        await at(new Date(2026, 9, 14, 8, 0, 0), () => sendDailyTelegramReport(client));
        expect(sends(fetchMock)).toHaveLength(1);
        await at(new Date(2026, 9, 15, 8, 0, 0), () => sendDailyTelegramReport(client));
        expect(sends(fetchMock)).toHaveLength(1);
      });

      it('a corrupt memo counts as empty: the event goes once and the memo is rewritten as valid JSON', async () => {
        const client = clientWith([...spotify(), ['subscription_news_sent', '{not json']]);
        const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
        vi.stubGlobal('fetch', fetchMock);
        await at(new Date(2026, 9, 13, 8, 0, 0), () => sendDailyTelegramReport(client));
        expect(sends(fetchMock)).toHaveLength(1);
        expect(await memo(client)).toEqual({ 'SPOTIFY|remind|2026-10-15': '2026-10-13' });
      });

      it('a throwing dependency inside the news path never rejects out of the daily report', async () => {
        const client = clientWith(spotify());
        const real = client.setAddonSecret;
        // A synchronous throw (not a rejection) slips past the .catch() on the memo write.
        client.setAddonSecret = vi.fn((a: string, k: string, v: string) => {
          if (k === 'subscription_news_sent') throw new Error('boom');
          return real(a, k, v);
        });
        vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ ok: true }) })));
        await expect(at(new Date(2026, 9, 13, 8, 0, 0), () => sendDailyTelegramReport(client))).resolves.toBeUndefined();
      });
    });

    it('with the daily report on, the block rides the report and nothing else is sent', async () => {
      const client = clientWith([['report_cube', MORNING()], ['subscription_prefs', REMIND_SPOTIFY]]);
      const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
      vi.stubGlobal('fetch', fetchMock);
      await at(MORNING_8AM, () => sendDailyTelegramReport(client));
      const bodies = sends(fetchMock);
      expect(bodies).toHaveLength(1);
      expect(bodies[0].text).toContain('*Coming up*');
      expect(await memo(client)).toBeNull();
    });
  });
});

describe('/reports command (v1.44)', () => {
  const run = async (env: Record<string, string | undefined>) => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try {
      const client = {
        getAddonSecret: vi.fn(async () => null),
        setAddonSecret: vi.fn(async () => {}),
      } as any;
      const sent: Array<{ text: string; keyboard?: any }> = [];
      await buildTelegramCommandHandler(client)(
        // '/charts' is the advertised name; '/reports' stays a silent alias.
        { command: 'charts', args: '' },
        async (text: string, keyboard?: any) => { sent.push({ text, keyboard }); },
      );
      return sent;
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };

  it('offers every renderable chart as one tappable menu — no command sprawl', async () => {
    const sent = await run({ MINIAPP_LINK: undefined });
    expect(sent).toHaveLength(1);
    const buttons = sent[0].keyboard.inline_keyboard.flat();
    expect(buttons.some((b: any) => b.callback_data === 'mrep:cash-flow')).toBe(true);
    expect(buttons.some((b: any) => b.callback_data === 'mrep:pool-burndown')).toBe(true);
    // No dashboard link configured: no dead URL button.
    expect(buttons.some((b: any) => b.url)).toBe(false);
  });

  it('leads with the dashboard button when the mini app link is configured', async () => {
    const sent = await run({ MINIAPP_LINK: 'https://t.me/MyBot/reports' });
    const buttons = sent[0].keyboard.inline_keyboard.flat();
    expect(buttons[0]).toMatchObject({ text: expect.stringMatching(/dashboard/i), url: 'https://t.me/MyBot/reports' });
  });
});

describe('report slimming toggles (v1.47)', () => {
  const clientWith = (tg: Record<string, unknown>, extra: Array<[string, string]> = []) => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, ...tg })],
      ...extra,
    ]);
    return {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;
  };

  it('digestCategoryMode none strips the category rows from the daily digest', async () => {
    const full = await composeDailyDigestMessage(clientWith({}));
    const slim = await composeDailyDigestMessage(clientWith({ digestCategoryMode: 'none' }));
    expect(slim!.length).toBeLessThan(full!.length);
    expect(slim).toContain('Daily Spending Check');
    expect(slim).not.toContain('left to spend this week');
  });

  it('a Brief weekly report leaves out runway and subscriptions, and keeps the pool', async () => {
    const daysAgoDate = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
    const cube = JSON.stringify({
      version: 1, asOf: new Date().toISOString(), months: ['2026-09'],
      categories: [], accounts: [], spend: [[]], uncategorized: [[]], income: [[]],
      budgets: [[]], merchants: [[]], feesInterest: [0], netWorth: [null], liquid: [null],
      pool: null,
      subscriptions: [{ name: 'ADOBE', monthlyCents: 5499, count: 4, lastDate: daysAgoDate(3), lastCents: 5499, creep: false }],
    });
    const client = clientWith(
      { reportDetail: 'brief' },
      [['report_cube', cube], ['semester_pool', JSON.stringify({ amountCents: 1_600_000, startDate: '2026-07-01', endDate: '2030-01-01' })]],
    );
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    await sendWeeklyTelegramReport(client);
    const text = JSON.parse((fetchMock.mock.calls[0][1] as any).body).text;
    expect(text).not.toContain('Subscriptions');
    expect(text).not.toContain('runway');
    // The pool section is not optional any more: while a pool is set, whether
    // it lasts is the point of the weekly report.
    expect(text).toContain('Semester pool');
  });

  it('a Brief daily report keeps unbudgeted spend in the total but drops its block', async () => {
    // $68 in a category with no budget, beside the two budgeted ones.
    vi.mocked(getNativeWealthfolioSpending).mockReturnValue({ Groceries: 200, Dining: 550, Education: 68 });
    let full: string | null;
    let brief: string | null;
    try {
      full = await composeDailyDigestMessage(clientWith({ reportDetail: 'full' }));
      brief = await composeDailyDigestMessage(clientWith({ reportDetail: 'brief' }));
    } finally {
      vi.mocked(getNativeWealthfolioSpending).mockReturnValue({ Groceries: 200, Dining: 550 });
    }
    expect(full).toContain('Off budget:');
    expect(brief).not.toContain('Off budget:');
    // The headline still counts it: same "left this month" figure either way.
    const headline = (t: string) => t.match(/\$[\d,]+ (left|over budget)/)?.[0];
    expect(headline(brief!)).toBe(headline(full!));
  });
});

describe('the tripwire in the daily report (1.62)', () => {
  const MORNING = new Date(2026, 9, 14, 8, 0, 0);
  const snapshot = (reportCents: number, wealthfolioCents: number) => JSON.stringify(buildAuditSnapshot({
    balances: explainBalances({}),
    headline: explainHeadline({ month: '2026-10', reportCents, wealthfolioCents, rows: [] }),
    health: healthIssues({}),
  }, MORNING));
  const clientWith = (snap: string | null, tg: Record<string, unknown> = {}) => {
    const secrets = new Map<string, string>([
      ['telegram_config', JSON.stringify({ botToken: 'tok', chatId: '1', enabled: true, digestRows: 'all', ...tg })],
      ...(snap === null ? [] : [[AUDIT_SNAPSHOT_SECRET_KEY, snap] as [string, string]]),
    ]);
    return {
      getAddonSecret: vi.fn(async (_a: string, k: string) => secrets.get(k) ?? null),
      setAddonSecret: vi.fn(async (_a: string, k: string, v: string) => { secrets.set(k, v); }),
    } as any;
  };
  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(MORNING);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const LINE = '⚠️ The report and Wealthfolio differ by $951.45 this month — /audit explains';

  it('carries the line in Brief and in Full, and archives it', async () => {
    for (const tg of [{}, { reportDetail: 'brief' }]) {
      const digest = (await composeDailyDigest(clientWith(snapshot(229206, 324351), tg), { requireTelegram: false }))!;
      expect(digest.text).toContain(LINE);
      expect(digest.archive).toContain(LINE);
    }
  });

  it('says nothing when the two are a cent apart, or there are no checks to read', async () => {
    for (const snap of [snapshot(324352, 324351), null, '{oops']) {
      const digest = (await composeDailyDigest(clientWith(snap, { reportDetail: 'brief' }), { requireTelegram: false }))!;
      expect(digest.text).not.toContain('differ by');
    }
  });
});

describe('M-2: the report cube reads the spending series strictly', () => {
  it('a spending read that fails fails the cube (no zeros published), and the other series ask for strict reads too', async () => {
    const deps = cubeBuildDeps({} as any, '/db/wealthfolio.db');
    vi.mocked(getNativeBudgetSpend).mockImplementationOnce(() => { throw new Error('database is locked'); });
    expect(() => deps.spendMatrix('2026-09-01', '2026-10-01')).toThrow('database is locked');
    deps.uncategorizedByMonthAccount('2026-09-01', '2026-10-01');
    expect(getNativeUncategorizedByMonthAccount).toHaveBeenLastCalledWith('/db/wealthfolio.db', '2026-09-01', '2026-10-01', true);
    deps.spendDaily('2026-09-01', '2026-10-01');
    expect(getNativeSpendDailyTotals).toHaveBeenLastCalledWith('/db/wealthfolio.db', '2026-09-01', '2026-10-01', true);
  });
});

describe('wealthfolioSession', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('signs in once per max age, and again at once after expire', async () => {
    vi.stubEnv('WEALTHFOLIO_API_KEY', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD', 'pw');
    const login = vi.fn(async () => {});
    const session = wealthfolioSession({ login } as never, 60_000, 'no password');
    await session.ensure();
    await session.ensure();
    expect(login).toHaveBeenCalledTimes(1);
    session.expire();
    await session.ensure();
    expect(login).toHaveBeenCalledTimes(2);
  });

  it('uses the API key without signing in, and says when there is no credential', async () => {
    vi.stubEnv('WEALTHFOLIO_API_KEY', 'key-1');
    const client = { login: vi.fn(), token: '' };
    await wealthfolioSession(client as never, 60_000, 'no password').ensure();
    expect(client.token).toBe('key-1');
    expect(client.login).not.toHaveBeenCalled();
    vi.stubEnv('WEALTHFOLIO_API_KEY', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD_FILE', '');
    await expect(wealthfolioSession(client as never, 60_000, 'no password').ensure()).rejects.toThrow('no password');
  });
});

describe('signInWealthfolio', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('uses the key, else the password, else nothing (a server without sign-in)', async () => {
    vi.stubEnv('WEALTHFOLIO_API_KEY', 'key-1');
    const client = { login: vi.fn(async () => {}), token: '' };
    expect(await signInWealthfolio(client as never)).toBe('key');
    expect(client.token).toBe('key-1');
    vi.stubEnv('WEALTHFOLIO_API_KEY', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD', 'pw');
    expect(await signInWealthfolio(client as never)).toBe('password');
    expect(client.login).toHaveBeenCalledWith('pw');
    vi.stubEnv('WEALTHFOLIO_PASSWORD', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD_FILE', '');
    expect(await signInWealthfolio(client as never)).toBe('none');
    expect(client.login).toHaveBeenCalledTimes(1);
  });
});

describe('haIoFor', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('two reads refused at the same moment share one sign-in, and both go through', async () => {
    vi.stubEnv('WEALTHFOLIO_API_KEY', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD', 'pw');
    let signedIn = false;
    const client = {
      login: vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); signedIn = true; }),
      getAddonSecret: vi.fn(async () => {
        if (!signedIn) throw Object.assign(new Error('getAddonSecret failed: 401'), { status: 401 });
        return 'v';
      }),
      setAddonSecret: vi.fn(async () => {}),
    };
    const io = haIoFor(client as never);
    expect(await Promise.all([io.get('a'), io.get('b')])).toEqual(['v', 'v']);
    expect(client.login).toHaveBeenCalledTimes(1);
  });

  it('a read refused just after a sign-in that worked is retried, not turned away', async () => {
    vi.stubEnv('WEALTHFOLIO_API_KEY', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD', 'pw');
    let calls = { a: 0, b: 0 };
    const client = {
      login: vi.fn(async () => {}),
      getAddonSecret: vi.fn(async (_id: string, k: 'a' | 'b') => {
        // Both were sent before the sign-in; B's refusal arrives after it finished.
        if (++calls[k] === 1) {
          if (k === 'b') await new Promise((r) => setTimeout(r, 10));
          throw Object.assign(new Error('getAddonSecret failed: 401'), { status: 401 });
        }
        return 'v';
      }),
      setAddonSecret: vi.fn(async () => {}),
    };
    const io = haIoFor(client as never);
    expect(await Promise.all([io.get('a'), io.get('b')])).toEqual(['v', 'v']);
    expect(client.login).toHaveBeenCalledTimes(1);
  });

  it('a wrong password is tried at most once per 15 minutes', async () => {
    vi.stubEnv('WEALTHFOLIO_API_KEY', '');
    vi.stubEnv('WEALTHFOLIO_PASSWORD', 'wrong');
    const refused = () => Object.assign(new Error('failed: 401'), { status: 401 });
    const client = {
      login: vi.fn(async () => { throw refused(); }),
      getAddonSecret: vi.fn(async () => { throw refused(); }),
      setAddonSecret: vi.fn(async () => {}),
    };
    for (let i = 0; i < 3; i++) await expect(haIoFor(client as never).get('k')).rejects.toMatchObject({ status: 401 });
    expect(client.login).toHaveBeenCalledTimes(1);
  });
});
