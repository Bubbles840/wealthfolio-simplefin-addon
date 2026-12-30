import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChangeEntry, ChangeLogSink } from './change-entries.js';
import { createFakeHost, type FakeHostSeed } from './fake-host.js';
import {
  descriptionForUpdate,
  IN_TRANSIT_COMMENT_PREFIX,
  PENDING_SUFFIX,
  runSyncCore,
  VALUATION_POLL,
} from './sync-core.js';
import { emptySyncOverrides, setTxOverride } from './sync-overrides.js';
import { accountTxKey } from './transfers.js';
import type { VenmoLedger } from './venmo-ledger.js';

const NOW = new Date('2026-10-13T15:00:00Z');
const epoch = (iso: string) => Date.parse(iso) / 1000;

function capture(): ChangeLogSink & { entries: () => ChangeEntry[] } {
  const batches: ChangeEntry[][] = [];
  return {
    writer: 'companion',
    run: 'cRUN1',
    append: vi.fn(async (entries: ChangeEntry[]) => { batches.push(entries); }),
    entries: () => batches.flat(),
  };
}

const cardSeed = (
  transactions: Array<{ id: string; posted: number; amount: string; description: string; pending?: boolean }>,
  over: Partial<FakeHostSeed> = {},
): FakeHostSeed => ({
  accountSet: {
    errors: [],
    accounts: [{
      id: 'sfin-card',
      name: 'Rewards Card',
      currency: 'USD',
      balance: '-100.00',
      'balance-date': epoch('2026-10-13T12:00:00Z'),
      transactions,
    }],
  },
  mapping: { 'sfin-card': 'wf-card' },
  accountTypes: { 'wf-card': 'CREDIT_CARD' },
  accountNames: { 'wf-card': 'Rewards Card' },
  ...over,
});

describe('descriptionForUpdate', () => {
  it('preserves user-added · segments when a pending row posts', () => {
    expect(
      descriptionForUpdate(
        `ACME MARKET*1A2B · Amazon: Widget Set · TRN-1${PENDING_SUFFIX}`,
        'ACME MARKET*1A2B',
        'ACME MARKET*1A2B',
      ),
    ).toBe('ACME MARKET*1A2B · Amazon: Widget Set');
  });

  it('preserves extra segments even when the bank prefix refines on settlement', () => {
    expect(
      descriptionForUpdate(
        `ACME ONLINE · Birthday gift · TRN-1${PENDING_SUFFIX}`,
        'ACME MARKET*9Z8Y',
        'ACME MARKET*9Z8Y',
      ),
    ).toBe('ACME ONLINE · Birthday gift');
  });

  it('preserves recognizable Amazon/Venmo label segments even when the posted bank text gains a · separator', () => {
    expect(
      descriptionForUpdate(
        `AMZN · Amazon: Desk lamp · TRN-1${PENDING_SUFFIX}`,
        'AMAZON · ORDER 123',
        'AMAZON · ORDER 123',
      ),
    ).toBe('AMZN · Amazon: Desk lamp');
  });

  it('uses the feed description when the pending note was not edited', () => {
    expect(
      descriptionForUpdate(
        `CORNER CAFE · TRN-1${PENDING_SUFFIX}`,
        'CORNER CAFE SEATTLE WA',
        'CORNER CAFE SEATTLE WA',
      ),
    ).toBe('CORNER CAFE SEATTLE WA');
  });

  it('applies post-settlement enrichment when the pending note was not edited', () => {
    expect(
      descriptionForUpdate(
        `VENMO PAYMENT 1001 · TRN-1${PENDING_SUFFIX}`,
        'VENMO PAYMENT 1001',
        'VENMO PAYMENT 1001 · Venmo: Dinner split',
      ),
    ).toBe('VENMO PAYMENT 1001 · Venmo: Dinner split');
  });

  it('handles bank descriptions that themselves contain " · "', () => {
    expect(
      descriptionForUpdate(
        `FUEL STOP · PUMP 4 · TRN-1${PENDING_SUFFIX}`,
        'FUEL STOP · PUMP 4',
        'FUEL STOP · PUMP 4',
      ),
    ).toBe('FUEL STOP · PUMP 4');

    expect(
      descriptionForUpdate(
        `FUEL STOP · PUMP 4 · Road trip · TRN-1${PENDING_SUFFIX}`,
        'FUEL STOP · PUMP 4',
        'FUEL STOP · PUMP 4',
      ),
    ).toBe('FUEL STOP · PUMP 4 · Road trip');
  });

  it('ignores empty/blank separators when counting segments and falls back when stored comment is empty', () => {
    expect(descriptionForUpdate('', 'CORNER CAFE', 'CORNER CAFE')).toBe('CORNER CAFE');
    expect(
      descriptionForUpdate(`CORNER CAFE ·   · TRN-1${PENDING_SUFFIX}`, 'CORNER CAFE', 'CORNER CAFE'),
    ).toBe('CORNER CAFE');
    // Blank separator does not inflate segment count against a 2-segment raw bank text.
    expect(
      descriptionForUpdate(`SHOP ·   · Gift · TRN-1${PENDING_SUFFIX}`, 'SHOP · CITY', 'SHOP · CITY'),
    ).toBe('SHOP · CITY');
  });

  it('strips in-transit prefix before comparing so a promoted row drops the marker but keeps user segments', () => {
    expect(
      descriptionForUpdate(
        `${IN_TRANSIT_COMMENT_PREFIX}WIRE OUT · Escrow deposit · TRN-1${PENDING_SUFFIX}`,
        'WIRE OUT',
        'WIRE OUT',
      ),
    ).toBe('WIRE OUT · Escrow deposit');
  });

  it('preserves a user note when the bank description is empty', () => {
    expect(
      descriptionForUpdate(`Parking pass · TRN-1${PENDING_SUFFIX}`, '', ''),
    ).toBe('Parking pass');
    expect(
      descriptionForUpdate(` · TRN-1${PENDING_SUFFIX}`, 'GARAGE #5', 'GARAGE #5'),
    ).toBe('GARAGE #5');
  });

  it('strips an explicitly suppressed generated segment while keeping unrelated handwritten segments', () => {
    const suppressed = new Set(['Amazon: Kitchen']);
    expect(
      descriptionForUpdate(
        `AMAZON.COM · Amazon: Kitchen · TRN-1${PENDING_SUFFIX}`,
        'AMAZON.COM',
        'AMAZON.COM',
        suppressed,
      ),
    ).toBe('AMAZON.COM');
    // Unrelated handwritten segment survives alongside a stripped generated segment (even if bank prefix refines).
    expect(
      descriptionForUpdate(
        `AMZN · Amazon: Kitchen · Gift for Sam · TRN-1${PENDING_SUFFIX}`,
        'AMAZON.COM*9Z8Y',
        'AMAZON.COM*9Z8Y',
        suppressed,
      ),
    ).toBe('AMZN · Gift for Sam');
    expect(
      descriptionForUpdate(
        `AMAZON.COM · Gift for Sam · TRN-1${PENDING_SUFFIX}`,
        'AMAZON.COM',
        'AMAZON.COM',
        suppressed,
      ),
    ).toBe('AMAZON.COM · Gift for Sam');
  });
});

describe('runSyncCore — preserving edited pending notes (#100)', () => {
  const origDelayMs = VALUATION_POLL.delayMs;
  const origAttempts = VALUATION_POLL.attempts;

  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 1;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    VALUATION_POLL.delayMs = origDelayMs;
    VALUATION_POLL.attempts = origAttempts;
    vi.useRealTimers();
  });

  it('keeps user-added note segments when a pending row posts under the same tx id (and stays stable on re-sync)', async () => {
    const fh = createFakeHost(cardSeed(
      [{ id: 'TRN-100', posted: epoch('2026-10-12T12:00:00Z'), amount: '-24.50', description: 'AMAZON MKTPL*AB12' }],
      {
        existing: new Map([['wf-card', [{
          id: 'act-1',
          accountId: 'wf-card',
          activityType: 'WITHDRAWAL',
          date: '2026-10-11',
          amount: 24.5,
          comment: `AMAZON MKTPL*AB12 · Amazon: items — Ceramic Mug · TRN-100${PENDING_SUFFIX}`,
          sourceGroupId: null,
        }]]]),
      },
    ));

    await runSyncCore(fh.host, fh.store, {});
    const [row] = fh.activities.get('wf-card')!;
    expect(row.id).toBe('act-1');
    expect(row.comment).toBe('AMAZON MKTPL*AB12 · Amazon: items — Ceramic Mug · TRN-100');

    // Second identical sync leaves the row untouched and emits no extra updates.
    const log = capture();
    await runSyncCore(fh.host, fh.store, { force: true, changeLog: log });
    expect(fh.activities.get('wf-card')![0].comment).toBe('AMAZON MKTPL*AB12 · Amazon: items — Ceramic Mug · TRN-100');
    expect(log.entries()).toEqual([]);
  });

  it('keeps user-added note segments when Pass 2 matches a pending row posting under a new tx id', async () => {
    const fh = createFakeHost(cardSeed(
      [{ id: 'TRN-200-POSTED', posted: epoch('2026-10-12T12:00:00Z'), amount: '-18.75', description: 'AMAZON MKTPL*CD34' }],
      {
        existing: new Map([['wf-card', [{
          id: 'act-2',
          accountId: 'wf-card',
          activityType: 'WITHDRAWAL',
          date: '2026-10-10',
          amount: 18.75,
          comment: `AMZN Mktp US · Desk lamp · TRN-200-PENDING${PENDING_SUFFIX}`,
          sourceGroupId: null,
        }]]]),
      },
    ));

    await runSyncCore(fh.host, fh.store, {});
    const rows = fh.activities.get('wf-card')!;
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('act-2');
    expect(rows[0].comment).toBe('AMZN Mktp US · Desk lamp · TRN-200-POSTED');
  });

  it('preserves an Amazon label written while pending when Pass 2 switches tx id even if posted text gains a · separator', async () => {
    const fh = createFakeHost(cardSeed(
      [{ id: 'TRN-300-POSTED', posted: epoch('2026-10-12T12:00:00Z'), amount: '-31.20', description: 'AMAZON · ORDER 999' }],
      {
        existing: new Map([['wf-card', [{
          id: 'act-3',
          accountId: 'wf-card',
          activityType: 'WITHDRAWAL',
          date: '2026-10-11',
          amount: 31.2,
          comment: `AMAZON.COM*EF56 · Amazon: Kitchen · TRN-300-PENDING${PENDING_SUFFIX}`,
          sourceGroupId: null,
        }]]]),
        amazonLedger: {
          '111-0000001-0000001|shipped|3120': {
            orderId: '111-0000001-0000001',
            kind: 'shipped',
            totalCents: 3120,
            itemCount: 1,
            labels: ['Kitchen'],
            emailDate: '2026-10-11',
            consumedBy: 'sfin-card\u0000TRN-300-PENDING',
          },
        },
      },
    ));

    await runSyncCore(fh.host, fh.store, {});
    const [row] = fh.activities.get('wf-card')!;
    expect(row.id).toBe('act-3');
    expect(row.comment).toBe('AMAZON.COM*EF56 · Amazon: Kitchen · TRN-300-POSTED');
  });

  it('still updates an unedited pending row when the bank refines its description on settlement', async () => {
    const fh = createFakeHost(cardSeed(
      [{ id: 'TRN-400', posted: epoch('2026-10-12T12:00:00Z'), amount: '-9.50', description: 'CORNER CAFE #12 SEATTLE WA' }],
      {
        existing: new Map([['wf-card', [{
          id: 'act-4',
          accountId: 'wf-card',
          activityType: 'WITHDRAWAL',
          date: '2026-10-11',
          amount: 9.5,
          comment: `CORNER CAFE · TRN-400${PENDING_SUFFIX}`,
          sourceGroupId: null,
        }]]]),
      },
    ));

    await runSyncCore(fh.host, fh.store, {});
    expect(fh.activities.get('wf-card')![0].comment).toBe('CORNER CAFE #12 SEATTLE WA · TRN-400');
  });

  it('preserves user segments on an already-posted row undergoing a bank amount update', async () => {
    const fh = createFakeHost(cardSeed(
      [{ id: 'TRN-450', posted: epoch('2026-10-12T12:00:00Z'), amount: '-42.00', description: 'BISTRO DOWNTOWN' }],
      {
        existing: new Map([['wf-card', [{
          id: 'act-450',
          accountId: 'wf-card',
          activityType: 'WITHDRAWAL',
          date: '2026-10-12',
          amount: 35,
          comment: 'BISTRO DOWNTOWN · Team dinner · TRN-450',
          sourceGroupId: null,
        }]]]),
      },
    ));

    await runSyncCore(fh.host, fh.store, {});
    expect(fh.activities.get('wf-card')![0].comment).toBe('BISTRO DOWNTOWN · Team dinner · TRN-450');
    expect(fh.activities.get('wf-card')![0].amount).toBe(42);
  });

  it('keeps user note segments through transfer linking when a pending transfer posts and pairs', async () => {
    const fh = createFakeHost({
      accountSet: {
        errors: [],
        accounts: [
          {
            id: 'sfin-chk',
            name: 'Checking',
            currency: 'USD',
            balance: '500.00',
            'balance-date': epoch('2026-10-13T12:00:00Z'),
            transactions: [{ id: 'TRN-OUT', posted: epoch('2026-10-12T12:00:00Z'), amount: '-250.00', description: 'TRANSFER TO SAVINGS' }],
          },
          {
            id: 'sfin-sav',
            name: 'Savings',
            currency: 'USD',
            balance: '750.00',
            'balance-date': epoch('2026-10-13T12:00:00Z'),
            transactions: [{ id: 'TRN-IN', posted: epoch('2026-10-12T12:00:00Z'), amount: '250.00', description: 'TRANSFER FROM CHECKING' }],
          },
        ],
      },
      mapping: { 'sfin-chk': 'wf-chk', 'sfin-sav': 'wf-sav' },
      accountTypes: { 'wf-chk': 'CASH', 'wf-sav': 'CASH' },
      accountNames: { 'wf-chk': 'Checking', 'wf-sav': 'Savings' },
      existing: new Map([['wf-chk', [{
        id: 'act-out',
        accountId: 'wf-chk',
        activityType: 'TRANSFER_OUT',
        date: '2026-10-11',
        amount: 250,
        comment: `TRANSFER TO SAVINGS · Emergency fund · TRN-OUT${PENDING_SUFFIX}`,
        sourceGroupId: null,
      }]]]),
    });

    await runSyncCore(fh.host, fh.store, {});
    const chkRow = fh.activities.get('wf-chk')![0];
    expect(chkRow.comment).toBe('TRANSFER TO SAVINGS · Emergency fund · TRN-OUT');
    expect(chkRow.sourceGroupId).toBeTruthy();
    expect(chkRow.comment).not.toContain(IN_TRANSIT_COMMENT_PREFIX);
  });

  it('respects noAmazonLabel override when a pending row still carries the suppressed generated label', async () => {
    const key = accountTxKey('sfin-card', 'TRN-600');
    const fh = createFakeHost(cardSeed(
      [{ id: 'TRN-600', posted: epoch('2026-10-12T12:00:00Z'), amount: '-21.18', description: 'AMAZON.COM*MB3T81' }],
      {
        existing: new Map([['wf-card', [{
          id: 'act-600',
          accountId: 'wf-card',
          activityType: 'WITHDRAWAL',
          date: '2026-10-11',
          amount: 21.18,
          comment: `AMAZON.COM*MB3T81 · Amazon: Kitchen · TRN-600${PENDING_SUFFIX}`,
          sourceGroupId: null,
        }]]]),
        amazonLedger: {
          '111-0000002-0000002|shipped|2118': {
            orderId: '111-0000002-0000002',
            kind: 'shipped',
            totalCents: 2118,
            itemCount: 1,
            labels: ['Kitchen'],
            emailDate: '2026-10-11',
          },
        },
        syncOverrides: setTxOverride(emptySyncOverrides(), key, 'noAmazonLabel', NOW),
      },
    ));

    await runSyncCore(fh.host, fh.store, {});
    expect(fh.activities.get('wf-card')![0].comment).toBe('AMAZON.COM*MB3T81 · TRN-600');
  });

  it('enriches an unedited pending Venmo row on settlement, but leaves a user-edited one alone with clean change-log descriptions', async () => {
    const venmoKey = 'out|2500|Alex Rivera|Concert tickets|2026-10-11';
    const makeVenmoSeed = (storedComment: string, postedId = 'TRN-500'): FakeHostSeed => ({
      accountSet: {
        errors: [],
        accounts: [{
          id: 'sfin-chk',
          name: 'Checking',
          currency: 'USD',
          balance: '0',
          'balance-date': epoch('2026-10-13T12:00:00Z'),
          transactions: [{ id: postedId, posted: epoch('2026-10-12T12:00:00Z'), amount: '-25.00', description: 'VENMO PAYMENT 9001' }],
        }],
      },
      mapping: { 'sfin-chk': 'wf-chk' },
      accountTypes: { 'wf-chk': 'CASH' },
      accountNames: { 'wf-chk': 'Checking' },
      venmoLedger: {
        [venmoKey]: {
          direction: 'out',
          kind: 'payment',
          amountCents: 2500,
          counterparty: 'Alex Rivera',
          note: 'Concert tickets',
          emailDate: '2026-10-11',
        },
      } as VenmoLedger,
      existing: new Map([['wf-chk', [{
        id: 'act-5',
        accountId: 'wf-chk',
        activityType: 'WITHDRAWAL',
        date: '2026-10-11',
        amount: 25,
        comment: storedComment,
        sourceGroupId: null,
      }]]]),
    });

    // Positive control: unedited pending row gets enriched and logs venmo-note.
    const unedited = createFakeHost(makeVenmoSeed(`VENMO PAYMENT 9001 · TRN-500${PENDING_SUFFIX}`));
    const controlLog = capture();
    await runSyncCore(unedited.host, unedited.store, { changeLog: controlLog });
    expect(unedited.activities.get('wf-chk')![0].comment).toBe('VENMO PAYMENT 9001 · Venmo: Concert tickets · TRN-500');
    expect(controlLog.entries().filter((e) => e.kind === 'venmo-note')).toHaveLength(1);
    expect(unedited.venmo()[venmoKey].consumedBy).toBe(accountTxKey('sfin-chk', 'TRN-500'));

    // User-edited pending row posting under a new txId (forces bankUpdateChange):
    // user note survives, no venmo-note entry is emitted, and bankUpdateChange does NOT leak unwritten Venmo text.
    const edited = createFakeHost(
      makeVenmoSeed(`VENMO PAYMENT 9001 · Shared tickets · TRN-500${PENDING_SUFFIX}`, 'TRN-500-POSTED'),
    );
    const editedLog = capture();
    await runSyncCore(edited.host, edited.store, { changeLog: editedLog });
    expect(edited.activities.get('wf-chk')![0].comment).toBe('VENMO PAYMENT 9001 · Shared tickets · TRN-500-POSTED');
    expect(editedLog.entries().filter((e) => e.kind === 'venmo-note')).toEqual([]);
    const bankUpdates = editedLog.entries().filter((e) => e.kind === 'bank-update');
    expect(bankUpdates).toHaveLength(1);
    expect(JSON.stringify(bankUpdates)).not.toContain('Concert tickets');
    expect(JSON.stringify(bankUpdates)).toContain('Shared tickets');
  });
});
