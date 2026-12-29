import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runSyncCore, applyBaselineFix, neutralAdjustmentFields, startingBalanceFields, expiredTransferLegType, VALUATION_POLL, IN_TRANSIT_TIMEOUT_SECONDS, descriptionFromComment, txIdFromComment, planDuplicatePrune, planAmazonLateLabels, IN_TRANSIT_COMMENT_PREFIX, DUPLICATE_REFUSAL_LOG_TAG, INTERVAL_SKIP_MESSAGE } from './sync-core.js';
import { createFakeHost, type FakeHostSeed } from './fake-host.js';
import { accountTxKey } from './transfers.js';
import { linkPairByRecreate } from './link-pair.js';
import type { HostActivity, ImportRow, LinkLeg, SyncHost } from './sync-host.js';

describe('runSyncCore', () => {
  beforeEach(() => {
    // Keep the same-run valuation poll effectively instant (mirrors sync.test.ts).
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  it('imports a new transaction with the cash symbol and tx-id comment', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
        'balance-date': 1700000000,
        transactions: [{ id: 'tx-1', posted: 1700000000, amount: '-12.50', description: 'Coffee' }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
    });
    const result = await runSyncCore(host, store, {});
    expect(result.imported).toBe(1);
    const create = saved[0].creates![0];
    expect(create.symbol).toEqual({ symbol: '$CASH-USD' });
    expect(create.comment).toBe('Coffee · tx-1');
  });

  it('finds an existing starting balance on an account with more than a page of activities', async () => {
    // The marker is by construction the OLDEST row on the account, so a
    // recent-first page misses it once the account outgrows one page — and the
    // guard would then write a SECOND baseline, silently doubling it.
    const filler: Array<{
      id: string; accountId: string; activityType: string; date: string;
      amount: number; comment: string;
    }> = [{
      id: 'sb', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2020-01-01',
      amount: 500, comment: 'Starting balance · sfin-1',
    }];
    for (let i = 0; i < 600; i++) {
      // No ' · ' in the comment, so these are invisible to the tx-id matcher and
      // only serve to push the marker off a recent-first page.
      const day = String((i % 28) + 1).padStart(2, '0');
      const month = String((i % 12) + 1).padStart(2, '0');
      filler.push({
        id: `old-${i}`, accountId: 'wf-a', activityType: 'DEPOSIT',
        date: `2025-${month}-${day}`, amount: 1, comment: `Filler ${i}`,
      });
    }
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
        'balance-date': 1700000000,
        transactions: [{ id: 'tx-1', posted: 1700000000, amount: '-12.50', description: 'Coffee' }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      // Readable valuation → the starting-balance branch runs, and the guard is
      // the only thing standing between it and a duplicate baseline.
      valuations: new Map([['wf-a', 0]]),
      existing: new Map([['wf-a', filler.map((r) => ({ ...r, sourceGroupId: null }))]]),
    });

    await runSyncCore(host, store, {});

    const startingBalanceImports = imported
      .flat()
      .filter((r) => r.comment === 'Starting balance · sfin-1');
    expect(startingBalanceImports).toEqual([]);
  });

  /** A matching TRANSFER_OUT (sfin-1) / TRANSFER_IN (sfin-2) inside the 3-day
   *  pairing window — the smallest input that makes the core link something. */
  const transferPairSeed = (): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [
      { id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{ id: 'tx-out', posted: 1700000000, amount: '-500.00', description: 'Payment to Card' }] },
      { id: 'sfin-2', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{ id: 'tx-in', posted: 1700086400, amount: '500.00', description: 'PAYMENT THANK YOU' }] },
    ] },
    mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
  });

  it('asks the host to link each detected pair exactly once', async () => {
    const { host, store, links } = createFakeHost(transferPairSeed());
    await runSyncCore(host, store, {});
    expect(links).toHaveLength(1);
    const [a, b] = links[0];
    expect(new Set([a.activityType, b.activityType]))
      .toEqual(new Set(['TRANSFER_OUT', 'TRANSFER_IN']));
    // Each leg carries everything a host needs to re-create it.
    for (const leg of [a, b]) {
      expect(leg.wfId).toBeTruthy();
      expect(leg.absCents).toBe(50000);
      expect(leg.currency).toBe('USD');
      expect(leg.comment).toContain(leg.txId);
    }
    expect(new Set([a.accountId, b.accountId])).toEqual(new Set(['wf-a', 'wf-b']));
  });

  it('skips the ledger when the host reads sourceGroupId back', async () => {
    const { host, store } = createFakeHost(transferPairSeed());
    await runSyncCore(host, store, {});
    expect(await store.getLinkedGroups()).toEqual({});
  });

  it('does not re-link a pair the host already reports as grouped', async () => {
    const { host, store, links } = createFakeHost(transferPairSeed());
    await runSyncCore(host, store, {});
    expect(links).toHaveLength(1);
    // Second run: listActivities now returns both legs carrying the gid linkPair
    // stamped, so the capability branch recognises them without any ledger.
    await runSyncCore(host, store, { force: true });
    expect(links).toHaveLength(1);
  });

  it('omits the asset on transfer legs', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ id: 'tx-out', posted: 1700000000, amount: '-500.00', description: 'Payment to Card' }] },
        { id: 'sfin-2', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ id: 'tx-in', posted: 1700086400, amount: '500.00', description: 'PAYMENT THANK YOU' }] },
      ] },
      mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
    });
    await runSyncCore(host, store, {});
    const creates = saved.flatMap((s) => s.creates ?? []);
    const out = creates.find((c) => c.comment.includes('tx-out'))!;
    expect(out.activityType).toBe('TRANSFER_OUT');
    expect(out.symbol).toBeUndefined();
  });

  // --- Task 5: Healing + baseline correction via the core ---

  it('plugs CASH drift with a spending-neutral CREDIT', async () => {
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'C', currency: 'USD',
        balance: '100.00', 'balance-date': 1,
        transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      valuations: new Map([['wf-a', 0]]),
      autoHeal: true,
      autoAdjust: true,
    });
    await runSyncCore(host, store, { heal: true });
    const plug = imported.flat().find((r) => r.comment.startsWith('Balance adjustment'))!;
    expect(plug).toBeTruthy();
    expect(plug.activityType).toBe('CREDIT');
    expect(plug.amount).toBe(100);
    expect(plug.fee).toBe(0);
  });

  it('nets pre-baseline history out of the starting balance', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'C', currency: 'USD',
        balance: '3200.38', 'balance-date': 1,
        transactions: [{
          id: 'tx-old',
          posted: Math.floor(Date.parse('2026-04-23T12:00:00Z') / 1000),
          amount: '-1300.00',
          description: 'ACH Withdrawal',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      existing: new Map([['wf-a', [{
        id: 'act-start', accountId: 'wf-a', activityType: 'DEPOSIT',
        date: '2026-06-18', amount: 4500.38, comment: 'Starting balance · sfin-1',
        sourceGroupId: null,
      }]]]),
    });
    await runSyncCore(host, store, {});
    const update = saved.flatMap((s) => s.updates ?? []).find((u) => u.id === 'act-start')!;
    expect(update).toBeTruthy();
    expect(update.amount).toBeCloseTo(5800.38, 2);
    // A cash opening balance is a bare CREDIT since v1.52 — `Ignored` by the
    // classifier, so it no longer reads as income — and an adjustment must keep
    // that shape rather than quietly restoring the old one. The amount is what
    // shows the reclassification moved no money.
    expect(update.activityType).toBe('CREDIT');
  });

  it('plugs negative CASH drift with a TRANSFER_OUT carrying the amount', async () => {
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'C', currency: 'USD',
        balance: '-50.00', 'balance-date': 1,
        transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      valuations: new Map([['wf-a', 0]]),
      autoHeal: true,
      autoAdjust: true,
    });
    await runSyncCore(host, store, { heal: true });
    const plug = imported.flat().find((r) => r.comment.startsWith('Balance adjustment'))!;
    expect(plug).toBeTruthy();
    expect(plug.activityType).toBe('TRANSFER_OUT');
    expect(plug.amount).toBe(50);
    expect(plug.fee).toBe(0);
    // The import endpoint refuses a row without a symbol; the cash symbol
    // takes the CashMovement branch for every type (classify_import_activity).
    expect(plug.symbol).toBe('$CASH-USD');
  });

  it('plugs positive CREDIT_CARD drift with TRANSFER_IN, keeping the cash symbol the import endpoint requires', async () => {
    // A positive card plug means Wealthfolio thought more was owed than the
    // bank did. As a CREDIT it read as a refund — permanently, since a plug
    // never pairs. Probed live 2026-08-30: TRANSFER_IN with `$CASH-USD` stores
    // with asset_id null (real cash, no phantom asset), and the endpoint
    // rejects a row with no symbol field at all, so the symbol stays.
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Card', currency: 'USD',
        balance: '-100.00', 'balance-date': 1,
        transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CREDIT_CARD' },
      valuations: new Map([['wf-a', -300]]),
      autoHeal: true,
      autoAdjust: true,
      driftAlerts: { 'sfin-1': { driftAmount: 200, firstDetectedAt: new Date(Date.now() - 11 * 86400_000).toISOString(), alerted: true } },
    });
    await runSyncCore(host, store, { heal: true });
    const plug = imported.flat().find((r) => r.comment.startsWith('Balance adjustment'))!;
    expect(plug).toBeTruthy();
    expect(plug.activityType).toBe('TRANSFER_IN');
    expect(plug.amount).toBe(200);
    expect(plug.fee).toBe(0);
    expect(plug.symbol).toBe('$CASH-USD');
  });

  it('uses DEPOSIT/WITHDRAWAL for non-CASH account drift plugs', async () => {
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Brokerage', currency: 'USD',
        balance: '200.00', 'balance-date': 1,
        transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'SECURITIES' },
      valuations: new Map([['wf-a', 0]]),
      autoHeal: true,
      autoAdjust: true,
      // Aged episode: a fresh over-threshold drift is deliberately not plugged
      // (the feed-lag gate); this test is about the plug's SHAPE.
      driftAlerts: { 'sfin-1': { driftAmount: 200, firstDetectedAt: new Date(Date.now() - 11 * 86400_000).toISOString(), alerted: true } },
    });
    await runSyncCore(host, store, { heal: true });
    const plug = imported.flat().find((r) => r.comment.startsWith('Balance adjustment'))!;
    expect(plug).toBeTruthy();
    expect(plug.activityType).toBe('DEPOSIT');
    expect(plug.amount).toBe(200);
    expect(plug.fee).toBe(0);
  });

  // --- Task 6: in-transit transfer placeholders ---

  /** Posted an hour ago: recent enough that the other leg is still plausibly in
   *  flight, so an unpaired transfer-typed row lands as a placeholder rather
   *  than timing out. Must be relative to now — the timeout is measured against
   *  the wall clock, so a fixed epoch would silently expire as time passes. */
  const recentEpoch = () => Math.floor(Date.now() / 1000) - 3600;

  /** One CASH account holding a single unpaired outbound transfer leg. */
  const soloOutLegSeed = () => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
      transactions: [{
        id: 'tx-out', posted: recentEpoch(), amount: '-1300.00',
        description: 'Online Transfer to Savings',
      }],
    }] },
    mapping: { 'sfin-1': 'wf-a' } as Record<string, string>,
    accountTypes: { 'wf-a': 'CASH' } as Record<string, string>,
    // 1.65 B: generic wording alone no longer makes money out a transfer; the rule keeps this leg transfer-typed.
    mappingRules: [{ pattern: 'Online Transfer to Savings', matchType: 'contains' as const, activityType: 'TRANSFER_OUT' as const }],
  });

  it('imports a solo transfer-typed leg as a spending-neutral placeholder, not a bare transfer', async () => {
    const { host, store, saved } = createFakeHost(soloOutLegSeed());
    const result = await runSyncCore(host, store, {});
    expect(result.imported).toBe(1);
    const create = saved[0].creates![0];
    // A bare TRANSFER_OUT carrying the REAL amount (v1.49). The old shape — a
    // CREDIT with the sum in `fee` — stopped moving cash in Wealthfolio 3.8,
    // where `amount` is the final cash and the fee is informational.
    expect(create.activityType).toBe('TRANSFER_OUT');
    expect(create.amount).toBe(1300);
    expect(create.fee ?? 0).toBe(0);
    // Transfer legs carry NO asset, so the row lands as real cash and stays
    // pairable (the July-2026 "$CASH" phantom-security lesson).
    expect(create.symbol).toBeUndefined();
    expect(create.comment).toContain('↔️ In-transit transfer · ');
    expect(create.comment).toContain('· tx-out');
  });

  it('adds cash for a solo INBOUND CASH transfer leg (amount side of the split)', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-in', posted: recentEpoch(), amount: '1300.00',
          description: 'Online Transfer from Savings',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, {});
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('CREDIT');
    expect(create.amount).toBe(1300);
    expect(create.fee).toBeUndefined();
    expect(create.comment).toContain('↔️ In-transit transfer · ');
  });

  it('books a solo CREDIT_CARD payment leg as TRANSFER_IN — neutral on a card, unlike CREDIT', async () => {
    // Two live incidents shaped this cell. 2026-08-07: DEPOSIT was rejected
    // outright ("not supported for credit card accounts"), and the fix moved
    // to CREDIT because it was ACCEPTED. 2026-08-27: that CREDIT counted as a
    // refund of the whole payment — on a card every CREDIT is an expense
    // refund, subtype irrelevant — and a $429.71 payment showed the day's
    // spending as −$400.51 until the cash leg arrived. TRANSFER_IN is Ignored
    // by the classifier, accepted by the API (every linked card payment is
    // one), and the type the row becomes on pairing anyway.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-pay', posted: recentEpoch(), amount: '1300.00',
          description: 'PAYMENT THANK YOU',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CREDIT_CARD' },
    });
    await runSyncCore(host, store, {});
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('TRANSFER_IN');
    expect(create.amount).toBe(1300);
    expect(create.fee).toBeUndefined();
    // Transfer legs carry NO symbol, or the bulk endpoint invents a "$CASH"
    // security and the leg can never be linked (see isTransferType).
    expect(create.symbol).toBeUndefined();
    expect(create.comment).toContain('↔️ In-transit transfer · ');
  });

  it('migrates a card placeholder stored as a refund to TRANSFER_IN on the next sync', async () => {
    // The live row from 2026-08-27, exactly as the previous build wrote it. A
    // fix that only changed NEW placeholders would leave that refund standing
    // until the cash leg happened to arrive.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-pay', posted: recentEpoch(), amount: '429.71',
          description: 'Payment',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CREDIT_CARD' },
      existing: new Map([['wf-a', [{
        id: 'ph-refund', accountId: 'wf-a', activityType: 'CREDIT',
        date: new Date(recentEpoch() * 1000).toISOString().split('T')[0],
        amount: 429.71, comment: '↔️ In-transit transfer · Payment · tx-pay',
        sourceGroupId: null,
      }]]]),
    });
    await runSyncCore(host, store, { force: true });
    const update = saved.flatMap((r) => r.updates ?? []).find((u) => u.id === 'ph-refund')!;
    expect(update).toBeTruthy();
    expect(update.activityType).toBe('TRANSFER_IN');
    expect(update.amount).toBe(429.71);
    expect(update.comment).toContain('↔️ In-transit transfer · ');
  });

  it('shapes placeholders per account type and direction', () => {
    // The table the 2026-08-27 refund would have failed: the ONE cell that
    // differs from the plug shape is a card inflow.
    expect(neutralAdjustmentFields('CREDIT_CARD', 429.71)).toEqual({ activityType: 'TRANSFER_IN', amount: 429.71, fee: 0 });
    expect(neutralAdjustmentFields('CREDIT_CARD', -429.71)).toEqual({ activityType: 'WITHDRAWAL', amount: 429.71, fee: 0 });
    expect(neutralAdjustmentFields('CASH', 1300)).toEqual({ activityType: 'CREDIT', amount: 1300, fee: 0 });
    // Every outflow is a TRANSFER_OUT with its real amount: the only cash-moving
    // shape that survives Wealthfolio 3.8's final-cash contract (fee no longer
    // moves cash) AND books the same amount on 3.7 (amount − fee, fee = 0).
    expect(neutralAdjustmentFields('CASH', -1300)).toEqual({ activityType: 'TRANSFER_OUT', amount: 1300, fee: 0 });
    // Expiry: a card refuses DEPOSIT, and a positive that never paired is a refund.
    expect(expiredTransferLegType('CREDIT_CARD', 100)).toBe('CREDIT');
    expect(expiredTransferLegType('CREDIT_CARD', -100)).toBe('WITHDRAWAL');
    expect(expiredTransferLegType('CASH', 100)).toBe('DEPOSIT');
    expect(expiredTransferLegType('CASH', -100)).toBe('WITHDRAWAL');
  });

  it('promotes a placeholder to a real linked transfer once the matching leg appears on a later sync', async () => {
    const seed = soloOutLegSeed();
    const { host, store, saved, activities, links } = createFakeHost(seed);
    await runSyncCore(host, store, {}); // first run: other leg not posted yet
    expect(saved[0].creates![0].activityType).toBe('TRANSFER_OUT');
    const placeholderId = activities.get('wf-a')![0].id;

    // Second run: the savings side has posted and that account is mapped too.
    seed.accountSet.accounts.push({
      id: 'sfin-2', name: 'Savings', currency: 'USD', balance: '0', 'balance-date': 1,
      transactions: [{
        id: 'tx-in', posted: recentEpoch(), amount: '1300.00',
        description: 'Online Transfer from Checking',
      }],
    });
    seed.mapping['sfin-2'] = 'wf-b';
    await runSyncCore(host, store, { force: true });

    // Updated in place — same row id, no second row.
    expect(activities.get('wf-a')).toHaveLength(1);
    const promoted = activities.get('wf-a')!.find((a) => a.id === placeholderId)!;
    expect(promoted.activityType).toBe('TRANSFER_OUT');
    expect(promoted.comment).not.toContain('In-transit');

    // ...and the leg handed to linkPair reflects the promotion, not the stale
    // placeholder: a host that re-creates both legs (the addon does) would
    // otherwise resurrect a $0 CREDIT.
    // The promoting update must state fee: 0 — the server leaves an omitted
    // numeric field unchanged, so the fee-side split would otherwise survive.
    const update = saved.flatMap((s) => s.updates ?? []).find((u) => u.id === placeholderId)!;
    expect(update.amount).toBe(1300);
    expect(update.fee).toBe(0);

    expect(links).toHaveLength(1);
    const outLeg = links[0].find((l) => l.txId === 'tx-out')!;
    expect(outLeg.wfId).toBe(placeholderId);
    expect(outLeg.activityType).toBe('TRANSFER_OUT');
    expect(outLeg.absCents).toBe(130000);
    expect(outLeg.comment).toBe('Online Transfer to Savings · tx-out');
  });

  it('converts a solo transfer-typed leg to plain WITHDRAWAL once it is older than the in-transit timeout', async () => {
    const staleEpoch = Math.floor(Date.now() / 1000) - (IN_TRANSIT_TIMEOUT_SECONDS + 3600);
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-out', posted: staleEpoch, amount: '-1300.00',
          description: 'Online Transfer to Savings',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      // 1.65 B: generic wording alone no longer makes money out a transfer; the rule keeps this leg transfer-typed.
      mappingRules: [{ pattern: 'Online Transfer to Savings', matchType: 'contains' as const, activityType: 'TRANSFER_OUT' as const }],
    });
    const result = await runSyncCore(host, store, { force: true });
    expect(result.imported).toBe(1);
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('WITHDRAWAL');
    expect(create.amount).toBe(1300);
    expect(create.fee).toBeUndefined();
    expect(create.comment).not.toContain('In-transit');
    // Giving up on the pair means booking this as real spending, which is the
    // honest reading of money that left and never came back — but it is a GUESS,
    // so the row is flagged. Wealthfolio 3.8's Needs review screen is then the
    // one place that says "this might have been a transfer", instead of the
    // sync quietly deciding. Chosen over resting neutral so both views agree:
    // there is no cash-moving outflow type the classifier treats as neutral
    // unless the transfer is linked, so a neutral outflow would count as
    // spending upstream while our reports excluded it.
    expect(create.needsReview).toBe(true);
  });

  it('converts an already-imported placeholder in place when it times out, clearing the fee side', async () => {
    const staleEpoch = Math.floor(Date.now() / 1000) - (IN_TRANSIT_TIMEOUT_SECONDS + 3600);
    const staleDate = new Date(staleEpoch * 1000).toISOString().split('T')[0];
    const { host, store, saved, activities } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-out', posted: staleEpoch, amount: '-1300.00',
          description: 'Online Transfer to Savings',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      // The placeholder as an earlier run wrote it: the whole amount sits in
      // `fee`, so the row a host reads back carries amount 0.
      existing: new Map([['wf-a', [{
        id: 'ph-1', accountId: 'wf-a', activityType: 'CREDIT', date: staleDate,
        amount: 0, comment: '↔️ In-transit transfer · Online Transfer to Savings · tx-out',
        sourceGroupId: null,
      }]]]),
    });
    await runSyncCore(host, store, { force: true });

    const update = saved.flatMap((s) => s.updates ?? []).find((u) => u.id === 'ph-1')!;
    expect(update).toBeTruthy();
    expect(update.activityType).toBe('WITHDRAWAL');
    expect(update.amount).toBe(1300);
    expect(update.fee).toBe(0); // the fee side must be zeroed, not left as-is
    expect(update.comment).toBe('Online Transfer to Savings · tx-out');
    expect(activities.get('wf-a')).toHaveLength(1); // converted, not duplicated
  });

  it('never uses DEPOSIT on a credit card, which Wealthfolio refuses outright', () => {
    // Live rejection (2026-08-07): "Invalid data: DEPOSIT activities are not
    // supported for credit card accounts", on the in-transit placeholder for an
    // AUTOPAY arriving at a Citi card. The comment here previously asserted that
    // DEPOSIT was fine on a card because it classifies as Ignored — true of the
    // classifier, but the API rejects the type before it ever gets classified.
    //
    // CREDIT is proven accepted on a card: the same account already holds a
    // `Thankyou Points Redeemed` CREDIT row that Wealthfolio wrote itself.
    const inflow = neutralAdjustmentFields('CREDIT_CARD', 1300);
    expect(inflow.activityType).not.toBe('DEPOSIT');
    // Not CREDIT either: on a card every CREDIT is an expense refund
    // (2026-08-27). TRANSFER_IN is Ignored, accepted, and verified live on the
    // import endpoint (2026-08-30) to land as real cash.
    expect(inflow.activityType).toBe('TRANSFER_IN');
    expect(inflow.amount).toBe(1300);
    expect(inflow.fee).toBe(0);

    const outflow = neutralAdjustmentFields('CREDIT_CARD', -1300);
    // Not TRANSFER_OUT: Wealthfolio 3.8 refuses it on a card (live,
    // 2026-09-23). Every outflow a card accepts is spending, so this is the
    // honest one — see neutralAdjustmentFields.
    expect(outflow.activityType).toBe('WITHDRAWAL');
    expect(outflow.amount).toBe(1300);
    expect(outflow.fee).toBe(0);
  });

  it('leaves investment-style accounts on DEPOSIT/WITHDRAWAL', () => {
    // Only cards reject DEPOSIT; narrowing the change to CREDIT_CARD keeps the
    // brokerage plug shape (pinned by its own test) untouched.
    expect(neutralAdjustmentFields('SECURITIES', 200).activityType).toBe('DEPOSIT');
    expect(neutralAdjustmentFields('SECURITIES', -200).activityType).toBe('WITHDRAWAL');
  });

  it('retypes an expired card placeholder to CREDIT, never the DEPOSIT the API refuses', async () => {
    // The give-up branch used to demote every inflow to DEPOSIT regardless of
    // account type — the exact type a card rejects (live, 2026-08-07) — and
    // this test pinned that refused write as the expected one. A positive on
    // a card that was never a payment is a refund, so CREDIT is both accepted
    // and honest. The prefix still comes off: the row is no longer in transit.
    const staleEpoch = Math.floor(Date.now() / 1000) - (IN_TRANSIT_TIMEOUT_SECONDS + 3600);
    const staleDate = new Date(staleEpoch * 1000).toISOString().split('T')[0];
    const { host, store, saved, activities } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-pay', posted: staleEpoch, amount: '1300.00',
          description: 'PAYMENT THANK YOU',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CREDIT_CARD' },
      existing: new Map([['wf-a', [{
        id: 'ph-card', accountId: 'wf-a', activityType: 'DEPOSIT', date: staleDate,
        amount: 1300, comment: '↔️ In-transit transfer · PAYMENT THANK YOU · tx-pay',
        sourceGroupId: null,
      }]]]),
    });
    await runSyncCore(host, store, { force: true });

    const update = saved.flatMap((s) => s.updates ?? []).find((u) => u.id === 'ph-card')!;
    expect(update).toBeTruthy();
    expect(update.comment).toBe('PAYMENT THANK YOU · tx-pay');
    expect(update.comment).not.toContain('In-transit');
    expect(update.activityType).toBe('CREDIT');
    expect(update.amount).toBe(1300);
    expect(activities.get('wf-a')).toHaveLength(1); // rewritten, not duplicated
  });

  // --- Feed-aware expiry hold ---
  //
  // A solo transfer leg past the timeout is only demoted to spending when every
  // OTHER mapped account's feed is provably caught up past the pairing window —
  // otherwise the counterpart never had its chance to appear, and giving up
  // books a real transfer as spending. Live case (2026-08-30): Discover
  // mid-transition published nothing for weeks, so a genuine $87.26 card
  // payment expired into an uncategorized WITHDRAWAL.

  /** Past IN_TRANSIT_TIMEOUT_SECONDS, so only the feed-aware hold can keep the
   *  leg a placeholder. Relative to now, like the other expiry epochs. */
  const pastTimeoutEpoch = () => Math.floor(Date.now() / 1000) - (IN_TRANSIT_TIMEOUT_SECONDS + 3600);

  /** Checking holding the expired unpaired card-payment leg from the live
   *  incident, plus one mapped Discover-shaped card account (or none). */
  const staleCounterpartSeed = (cardAccounts: object[]): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0',
      'balance-date': Math.floor(Date.now() / 1000),
      transactions: [{
        id: 'tx-disc', posted: pastTimeoutEpoch(), amount: '-87.26',
        description: 'Payment to Discover Bank Credit Card Payments',
      }],
    }, ...(cardAccounts as any[])] },
    mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
    accountTypes: { 'wf-a': 'CASH', 'wf-b': 'CREDIT_CARD' },
  });

  it('holds an expired solo leg as a placeholder while another mapped feed is behind the pairing window', async () => {
    const { host, store, saved } = createFakeHost(staleCounterpartSeed([{
      // The broken Discover connection: balance-date frozen long ago, no
      // transactions at all — the counterpart leg never had a chance to post.
      id: 'sfin-2', name: 'Discover Card', currency: 'USD', balance: '-500',
      'balance-date': 1, transactions: [],
    }]));
    const result = await runSyncCore(host, store, { force: true });
    expect(result.imported).toBe(1);
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('TRANSFER_OUT');
    expect(create.amount).toBe(87.26);
    expect(create.fee ?? 0).toBe(0);
    expect(create.comment).toContain('↔️ In-transit transfer · ');
  });

  it('lets a long-dead feed hold only the legs that name it (v1.56)', async () => {
    // Discover's feed died for good, and because ANY behind feed held EVERY
    // expiring leg, a $3,000 Spend → Savings transfer sat as an in-transit
    // placeholder for six weeks (live, 2026-09-23). A feed silent this long is
    // disconnected, not late: it keeps holding the payment that names it, and
    // nothing else.
    const deadDiscover = {
      id: 'sfin-2', name: 'Discover it Card', currency: 'USD', balance: '-500',
      org: { name: 'Discover' },
      'balance-date': Math.floor(Date.now() / 1000) - 60 * 86_400, transactions: [],
    };
    const seed = staleCounterpartSeed([deadDiscover]);
    seed.accountSet!.accounts[0].transactions!.push({
      id: 'tx-sav', posted: pastTimeoutEpoch(), amount: '-3000.00', description: 'Transfer to Capital One Transfers',
    });
    const { host, store, saved } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    const creates = saved.flatMap((r) => r.creates ?? []);
    const payment = creates.find((c) => c.comment.includes('tx-disc'))!;
    const transfer = creates.find((c) => c.comment.includes('tx-sav'))!;
    expect(payment.comment).toContain('↔️ In-transit transfer · ');
    expect(transfer.comment).not.toContain('In-transit');
    expect(transfer).toMatchObject({ activityType: 'WITHDRAWAL', needsReview: true });
  });

  it('still expires a solo leg when every other mapped feed is caught up past the pairing window', async () => {
    const { host, store, saved } = createFakeHost(staleCounterpartSeed([{
      // A healthy card feed: balance refreshed now, past posted + match window.
      id: 'sfin-2', name: 'Discover Card', currency: 'USD', balance: '-500',
      'balance-date': Math.floor(Date.now() / 1000), transactions: [],
    }]));
    await runSyncCore(host, store, { force: true });
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('WITHDRAWAL');
    expect(create.amount).toBe(87.26);
    expect(create.comment).not.toContain('In-transit');
  });

  it('counts a feed as alive through its newest transaction when its balance-date lags', async () => {
    const { host, store, saved } = createFakeHost(staleCounterpartSeed([{
      // Some banks publish transactions while the balance timestamp trails.
      id: 'sfin-2', name: 'Discover Card', currency: 'USD', balance: '-500',
      'balance-date': 1,
      transactions: [{
        id: 'tx-charge', posted: Math.floor(Date.now() / 1000) - 60,
        amount: '-12.00', description: 'RESTAURANT',
      }],
    }]));
    await runSyncCore(host, store, { force: true });
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('WITHDRAWAL');
    expect(create.comment).not.toContain('In-transit');
  });

  it('holds when a mapped account is missing from the feed entirely', async () => {
    // A connection so broken SimpleFin returns nothing for the account — no
    // balance-date to read at all. Absent must count as "not caught up".
    const { host, store, saved } = createFakeHost(staleCounterpartSeed([]));
    const result = await runSyncCore(host, store, { force: true });
    expect(result.imported).toBe(1);
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('TRANSFER_OUT');
    expect(create.amount).toBe(87.26);
    expect(create.comment).toContain('↔️ In-transit transfer · ');
  });

  it('flips an already-demoted WITHDRAWAL back to a held placeholder — the live 2026-08-30 row', async () => {
    // The row as the pre-fix build left it: expired to WITHDRAWAL, prefix
    // stripped, counting as spending. The fix must repair it with no manual
    // step, while the tx is still inside the fetch window.
    const staleDate = new Date(pastTimeoutEpoch() * 1000).toISOString().split('T')[0];
    const seed = staleCounterpartSeed([{
      id: 'sfin-2', name: 'Discover Card', currency: 'USD', balance: '-500',
      'balance-date': 1, transactions: [],
    }]);
    seed.existing = new Map([['wf-a', [{
      id: 'demoted-1', accountId: 'wf-a', activityType: 'WITHDRAWAL', date: staleDate,
      amount: 87.26, comment: 'Payment to Discover Bank Credit Card Payments · tx-disc',
      sourceGroupId: null,
    }]]]);
    const { host, store, saved, activities } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });

    const update = saved.flatMap((s) => s.updates ?? []).find((u) => u.id === 'demoted-1')!;
    expect(update).toBeTruthy();
    expect(update.activityType).toBe('TRANSFER_OUT');
    expect(update.amount).toBe(87.26);
    expect(update.fee).toBe(0);
    expect(update.comment).toContain('↔️ In-transit transfer · ');
    expect(activities.get('wf-a')).toHaveLength(1); // repaired in place, not duplicated
  });

  it('leaves an unchanged in-transit placeholder alone on the next sync (no update churn)', async () => {
    const { host, store, saved } = createFakeHost(soloOutLegSeed());
    await runSyncCore(host, store, {});
    saved.length = 0;
    // A placeholder that agrees with the feed must not be rewritten every sync.
    const second = await runSyncCore(host, store, { force: true });
    expect(saved).toEqual([]);
    expect(second.imported).toBe(0);
    expect(second.skipped).toBe(1);
  });

  // --- Drift: which TRANSFER_OUT legs never booked their cash ---
  //
  // The property that decides it is the leg's ASSET, not its link state:
  // handlers/transfers.rs books cash only when asset_id is empty (see
  // companion/upstream-pr.md issue #5). Linking classifies the pair; it does not
  // move money. So an asset-free leg is never compensated for and an
  // asset-carrying one always is, on either host capability.

  /** The drift the run stored for an account, as the Sync page reads it. */
  const storedDrift = async (
    store: { getAccountBalances(): Promise<Record<string, unknown>> },
    sfinAccountId: string,
  ): Promise<number | null> => {
    const balances = await store.getAccountBalances();
    return (balances[sfinAccountId] as { drift: number | null } | undefined)?.drift ?? null;
  };

  /** A seeded starting-balance marker: its presence stops the one-time baseline
   *  correction from firing, keeping these tests about drift only. */
  const startingBalanceRow = (accountId: string, sfinAccountId: string) => ({
    id: `sb-${accountId}`, accountId, activityType: 'DEPOSIT', date: '2026-01-01',
    amount: 0.01, comment: `Starting balance · ${sfinAccountId}`, sourceGroupId: null,
  });

  /**
   * A drift with an EMPTY reconciliation plan is a proof, not a guess: every
   * transaction the bank reports over the heal window is already present and
   * already matches, so nothing inside the window can explain the gap. What's
   * left is the starting-balance baseline — the one row that stands for history
   * we never saw. Correcting THAT is right; plugging a `Balance adjustment`
   * invents a transaction dated today to paper over a wrong constant.
   *
   * Real figures from the live 360 Savings account: bank $10.65, Wealthfolio
   * $1,310.65, baseline $11,355.12 — which should have been $10,055.12.
   */
  const baselineDriftSeed = (extra: Partial<FakeHostSeed> = {}): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [
      { id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '10.65', 'balance-date': 1,
        transactions: [{ id: 'tx-1', posted: 1700000000, amount: '-1300.00', description: 'GROCERY STORE' }] },
    ] },
    mapping: { 'sfin-1': 'wf-a' },
    valuations: new Map([['wf-a', 1310.65]]),
    existing: new Map([['wf-a', [
      { id: 'sb-wf-a', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2023-11-01',
        amount: 11355.12, comment: 'Starting balance · sfin-1', sourceGroupId: null },
      { id: 'act-1', accountId: 'wf-a', activityType: 'WITHDRAWAL', date: '2023-11-14',
        amount: 1300.0, comment: 'GROCERY STORE · tx-1', sourceGroupId: null },
    ]]]),
    ...extra,
  });
  const daysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();

  it('offers a baseline correction when a drift is provably baseline-shaped AND long-standing', async () => {
    const { host, store } = createFakeHost(baselineDriftSeed({
      driftAlerts: { 'sfin-1': { driftAmount: -1300, firstDetectedAt: daysAgo(11), alerted: true } },
    }));
    await runSyncCore(host, store, { heal: true });
    const balances = await store.getAccountBalances();
    const snap = balances['sfin-1'] as { drift: number | null; baselineFix?: unknown };
    expect(snap.drift).toBeCloseTo(-1300.0, 2);
    expect(snap.baselineFix).toEqual({
      activityId: 'sb-wf-a',
      currentAmount: 11355.12,
      suggestedAmount: 10055.12,
    });
  });

  /**
   * Live counter-example, 2026-07-30, same day the feature shipped. A bank had
   * POSTED a $1,300 deposit that SimpleFin's transaction list had not reported
   * yet: the balance included it, the feed didn't, and the resulting gap was
   * constant across the whole window — indistinguishable, on one run's
   * evidence, from a wrong baseline. The offer was made, the baseline "fixed",
   * the feed caught up the same day, and the account double-counted $1,300.
   *
   * What DOES tell the two apart is time: a wrong baseline has been wrong since
   * the day it was written and never resolves itself, while feed lag is new and
   * clears in days. So the offer additionally requires the drift episode to
   * have been standing longer than feed lag can plausibly last.
   */
  it('does NOT offer a baseline correction for a young drift — it may be feed lag', async () => {
    const { host, store } = createFakeHost(baselineDriftSeed({
      driftAlerts: { 'sfin-1': { driftAmount: -1300, firstDetectedAt: daysAgo(3), alerted: true } },
    }));
    await runSyncCore(host, store, { heal: true });
    const snap = (await store.getAccountBalances())['sfin-1'] as { baselineFix?: unknown };
    expect(snap.baselineFix).toBeUndefined();
  });

  it('does NOT offer a baseline correction when no drift episode exists to date the drift', async () => {
    const { host, store } = createFakeHost(baselineDriftSeed());
    await runSyncCore(host, store, { heal: true });
    const snap = (await store.getAccountBalances())['sfin-1'] as { baselineFix?: unknown };
    expect(snap.baselineFix).toBeUndefined();
  });

  /**
   * The dangerous case. If ANY transaction is still unaccounted for, the drift
   * may simply be that transaction — and folding it into the baseline would bake
   * a missing row into a constant, making it permanently invisible and wrong in
   * the same breath. The empty plan is the whole licence for this feature.
   */
  it('does NOT offer a baseline correction while a transaction could still explain the drift', async () => {
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '10.65', 'balance-date': 1,
          transactions: [
            { id: 'tx-1', posted: 1700000000, amount: '-1300.00', description: 'GROCERY STORE' },
            // Reported by the bank, never imported — so the plan has a create.
            { id: 'tx-2', posted: 1700086400, amount: '-25.00', description: 'COFFEE' },
          ] },
      ] },
      mapping: { 'sfin-1': 'wf-a' },
      valuations: new Map([['wf-a', 1310.65]]),
      existing: new Map([['wf-a', [
        { id: 'sb-wf-a', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2023-11-01',
          amount: 11355.12, comment: 'Starting balance · sfin-1', sourceGroupId: null },
        { id: 'act-1', accountId: 'wf-a', activityType: 'WITHDRAWAL', date: '2023-11-14',
          amount: 1300.0, comment: 'GROCERY STORE · tx-1', sourceGroupId: null },
      ]]]),
    });
    await runSyncCore(host, store, { heal: true });
    const snap = (await store.getAccountBalances())['sfin-1'] as { baselineFix?: unknown };
    expect(snap.baselineFix).toBeUndefined();
  });

  /** Only the baseline row itself: enough to correct it, nothing else to disturb. */
  const baselineOnlySeed = (): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [
      { id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '10.65', 'balance-date': 1, transactions: [] },
    ] },
    mapping: { 'sfin-1': 'wf-a' },
    existing: new Map([['wf-a', [
      { id: 'sb-wf-a', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2023-11-01',
        amount: 11355.12, comment: 'Starting balance · sfin-1', sourceGroupId: null },
    ]]]),
  });

  it('rewrites the baseline row in place, keeping its date and marker comment', async () => {
    const { host, saved } = createFakeHost(baselineOnlySeed());
    const res = await applyBaselineFix(host, {
      wfAccountId: 'wf-a', sfAccountId: 'sfin-1', suggestedAmount: 10055.12, currency: 'USD',
    });
    expect(res.applied).toBe(true);
    // In place, so the account keeps ONE baseline row: a delete-and-re-create
    // would lose the marker's identity and a second plug row would accumulate.
    const updates = saved.flatMap((r) => r.updates ?? []);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      id: 'sb-wf-a',
      accountId: 'wf-a',
      // A positive CASH baseline is a bare CREDIT since v1.52 — accepting the
      // offer used to write DEPOSIT and quietly turn the opening balance back
      // into income.
      activityType: 'CREDIT',
      activityDate: '2023-11-01T12:00:00Z',
      amount: 10055.12,
      comment: 'Starting balance · sfin-1',
    });
    expect(saved.flatMap((r) => r.creates ?? [])).toEqual([]);
    expect(saved.flatMap((r) => r.deleteIds ?? [])).toEqual([]);
  });

  it('flips the baseline to WITHDRAWAL when the correction takes it negative', async () => {
    const { host, saved } = createFakeHost(baselineOnlySeed());
    await applyBaselineFix(host, {
      wfAccountId: 'wf-a', sfAccountId: 'sfin-1', suggestedAmount: -42.5, currency: 'USD',
    });
    // `amount` is a magnitude; the sign lives in the type, so a correction that
    // crosses zero has to change the type or it silently lands as +42.50.
    expect(saved.flatMap((r) => r.updates ?? [])[0]).toMatchObject({
      activityType: 'WITHDRAWAL', amount: 42.5,
    });
  });

  it("keeps a card baseline in a shape the card accepts, with no cash symbol", async () => {
    const seed = baselineOnlySeed();
    seed.accountTypes = { 'wf-a': 'CREDIT_CARD' };
    const { host, saved } = createFakeHost(seed);
    await applyBaselineFix(host, {
      wfAccountId: 'wf-a', sfAccountId: 'sfin-1', suggestedAmount: -235.4, currency: 'USD',
    });
    // DEPOSIT and TRANSFER_OUT are both refused on a card; the opening debt is
    // a WITHDRAWAL (neutralAdjustmentFields).
    const u = saved.flatMap((r) => r.updates ?? [])[0];
    expect(u).toMatchObject({ activityType: 'WITHDRAWAL', amount: 235.4 });
    expect(u.symbol).toBeUndefined();
  });

  it('writes nothing and reports failure when the account has no baseline row', async () => {
    const { host, saved } = createFakeHost({ mapping: { 'sfin-1': 'wf-a' } });
    const res = await applyBaselineFix(host, {
      wfAccountId: 'wf-a', sfAccountId: 'sfin-1', suggestedAmount: 1, currency: 'USD',
    });
    expect(res.applied).toBe(false);
    expect(saved).toEqual([]);
  });

  it("does not inflate drift with the user's Spend-account TRANSFER_OUT rows, linked or not", async () => {
    // Regression for e80707a: real figures from the live companion — bank
    // 3475.23, Wealthfolio 2175.23, 7350.45 of TRANSFER_OUT rows whose cash
    // Wealthfolio has ALREADY deducted. True drift is 1300.00; the original bug
    // reported 8650.45 and would have plugged that much into a real account.
    //
    // e80707a made that pass by trusting the rows' sourceGroupId. That was the
    // wrong property: these legs carry no asset, which is what actually booked
    // their cash. The second pass below strips the group ids and demands the very
    // same figure, so this test can no longer pass for the old reason alone.
    const seed = (sourceGroupIds: [string | null, string | null]): FakeHostSeed => ({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Spend', currency: 'USD',
        balance: '3475.23', 'balance-date': 1, transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      valuations: new Map([['wf-a', 2175.23]]),
      existing: new Map([['wf-a', [
        startingBalanceRow('wf-a', 'sfin-1'),
        { id: 'out-1', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2026-07-01',
          amount: 6050.45, comment: 'Online Transfer to Savings · tx-a',
          sourceGroupId: sourceGroupIds[0] },
        { id: 'out-2', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2026-07-02',
          amount: 1300.0, comment: 'Online Transfer to Savings · tx-b',
          sourceGroupId: sourceGroupIds[1] },
      ]]]),
    });

    const linked = createFakeHost(seed(['wf-transfer-aaa', 'wf-transfer-bbb']));
    await runSyncCore(linked.host, linked.store, {});
    expect(await storedDrift(linked.store, 'sfin-1')).toBeCloseTo(1300.0, 2);

    const unlinked = createFakeHost(seed([null, null]));
    await runSyncCore(unlinked.host, unlinked.store, {});
    expect(await storedDrift(unlinked.store, 'sfin-1')).toBeCloseTo(1300.0, 2);
  });

  it("reproduces the user's live database: asset-free legs booked their cash, linked or not", async () => {
    // Straight off the production database. Every one of his 18 TRANSFER_OUT
    // legs carries NO asset, so every one of them booked cash (handlers/
    // transfers.rs books cash only on the `asset_id.is_empty()` branch —
    // upstream-pr.md issue #5). Four of them (4000.00 across two accounts) were
    // merely UNLINKED, and subtracting those double-counted money already gone:
    // Spend read 2700.00 instead of 1300.00, Save 3897.50 instead of 1297.50.
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Spend', currency: 'USD',
          balance: '3475.23', 'balance-date': 1, transactions: [] },
        { id: 'sfin-2', name: 'Save', currency: 'USD',
          balance: '5297.50', 'balance-date': 1, transactions: [] },
      ] },
      mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
      accountTypes: { 'wf-a': 'CASH', 'wf-b': 'CASH' },
      valuations: new Map([['wf-a', 2175.23], ['wf-b', 4000.0]]),
      existing: new Map([
        ['wf-a', [
          startingBalanceRow('wf-a', 'sfin-1'),
          { id: 'out-1', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2026-07-01',
            amount: 900.0, comment: 'Online Transfer to Savings · tx-a', sourceGroupId: null },
          { id: 'out-2', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2026-07-02',
            amount: 500.0, comment: 'Online Transfer to Savings · tx-b', sourceGroupId: null },
        ]],
        ['wf-b', [
          startingBalanceRow('wf-b', 'sfin-2'),
          { id: 'out-3', accountId: 'wf-b', activityType: 'TRANSFER_OUT', date: '2026-07-01',
            amount: 2000.0, comment: 'Online Transfer to Spend · tx-c', sourceGroupId: null },
          { id: 'out-4', accountId: 'wf-b', activityType: 'TRANSFER_OUT', date: '2026-07-02',
            amount: 600.0, comment: 'Online Transfer to Spend · tx-d', sourceGroupId: null },
        ]],
      ]),
    });
    const result = await runSyncCore(host, store, {});
    // Plain sfBalance − wfValuation, no adjustment: the cash is already out.
    expect(await storedDrift(store, 'sfin-1')).toBeCloseTo(1300.0, 2);
    expect(await storedDrift(store, 'sfin-2')).toBeCloseTo(1297.5, 2);
    // Both are past the $100 default, so he is legitimately alerted — off the
    // CORRECTED figure, which is the same one the Sync page shows.
    expect(result.balanceDriftAlerts.map((a) => [a.sfinAccountId, a.driftAmount])).toEqual([
      ['sfin-1', 1300.0],
      ['sfin-2', 1297.5],
    ]);
  });

  it('still compensates for a TRANSFER_OUT that CARRIES an asset (it booked no cash)', async () => {
    // An asset-carrying leg takes the non-cash branch in handlers/transfers.rs,
    // so Wealthfolio's valuation never moved — netting it out is what keeps it
    // from reading as drift. (The relink sweep re-creates it asset-free, so this
    // compensation applies to the run that finds it.)
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Spend', currency: 'USD',
        balance: '3475.23', 'balance-date': 1, transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      valuations: new Map([['wf-a', 2675.23]]),
      existing: new Map([['wf-a', [
        startingBalanceRow('wf-a', 'sfin-1'),
        { id: 'out-1', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2026-07-01',
          amount: 500.0, comment: 'Online Transfer to Savings · tx-a',
          assetId: '$CASH', sourceGroupId: null },
      ]]]),
    });
    await runSyncCore(host, store, {});
    // 2675.23 − 500 = 2175.23 adjusted, so 3475.23 − 2175.23 = 1300.00.
    expect(await storedDrift(store, 'sfin-1')).toBeCloseTo(1300.0, 2);
  });

  it.each([
    { readsGroups: true, linked: true },
    { readsGroups: true, linked: false },
    { readsGroups: false, linked: true },
    { readsGroups: false, linked: false },
  ])(
    'never compensates for an asset-free TRANSFER_OUT (readsGroups=$readsGroups, linked=$linked)',
    async ({ readsGroups, linked }) => {
      // Link state is irrelevant to cash: an asset-free leg books cash either
      // way, so all four combinations must land on the same unadjusted figure.
      const { host, store } = createFakeHost({
        accountSet: { errors: [], accounts: [{
          id: 'sfin-1', name: 'Spend', currency: 'USD',
          balance: '3475.23', 'balance-date': 1, transactions: [],
        }] },
        mapping: { 'sfin-1': 'wf-a' },
        accountTypes: { 'wf-a': 'CASH' },
        valuations: new Map([['wf-a', 2675.23]]),
        existing: new Map([['wf-a', [
          startingBalanceRow('wf-a', 'sfin-1'),
          { id: 'out-1', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2026-07-01',
            amount: 500.0, comment: 'Online Transfer to Savings · tx-a',
            sourceGroupId: linked ? 'wf-transfer-aaa' : null },
        ]]]),
      });
      host.capabilities.readsSourceGroupId = readsGroups;
      if (linked && !readsGroups) {
        // On the addon a row's apparent group means nothing and only the ledger
        // may vouch — seeded here so neither signal is left untried.
        await store.setLinkedGroups({ 'tx-a': 'wf-transfer-aaa' });
      }
      await runSyncCore(host, store, {});
      // 3475.23 − 2675.23, with nothing netted out.
      expect(await storedDrift(store, 'sfin-1')).toBeCloseTo(800.0, 2);
    },
  );

  it('reads no drift from a ledger-vouched, asset-free pair on a ledger-backed host', async () => {
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '1010.00', 'balance-date': 1,
          transactions: [{ id: 'tx-out', posted: 1700000000, amount: '-500.00', description: 'Payment to Card' }] },
        { id: 'sfin-2', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ id: 'tx-in', posted: 1700086400, amount: '500.00', description: 'PAYMENT THANK YOU' }] },
      ] },
      mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
      accountTypes: { 'wf-a': 'CASH', 'wf-b': 'CREDIT_CARD' },
      valuations: new Map([['wf-a', 1000], ['wf-b', 0]]),
      existing: new Map([
        ['wf-a', [
          startingBalanceRow('wf-a', 'sfin-1'),
          { id: 'act-out', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2023-11-14',
            amount: 500.0, comment: 'Payment to Card · tx-out', sourceGroupId: null },
        ]],
        ['wf-b', [
          startingBalanceRow('wf-b', 'sfin-2'),
          { id: 'act-in', accountId: 'wf-b', activityType: 'TRANSFER_IN', date: '2023-11-15',
            amount: 500.0, comment: 'PAYMENT THANK YOU · tx-in', sourceGroupId: null },
        ]],
      ]),
    });
    host.capabilities.readsSourceGroupId = false;
    // Both legs already recorded under one echo-confirmed group id, so the
    // linking step leaves the pair alone (no churn on a re-sync).
    await store.setLinkedGroups({ 'tx-out': 'wf-transfer-g1', 'tx-in': 'wf-transfer-g1' });
    await runSyncCore(host, store, {});
    // The out leg carries no asset, so its 500 is already out of Wealthfolio's
    // valuation and is NOT subtracted: 1010.00 − 1000 = 10.00.
    expect(await storedDrift(store, 'sfin-1')).toBeCloseTo(10.0, 2);
    expect(await store.getLinkedGroups()).toEqual({
      'tx-out': 'wf-transfer-g1',
      'tx-in': 'wf-transfer-g1',
    });
  });

  /**
   * The ledger is the ONLY thing a host that can't read `sourceGroupId` back
   * (the companion) has to decide whether a pair is already linked. Keyed by
   * bare tx id, a shared-id pair collapses to ONE entry — and that entry cannot
   * distinguish "both legs confirmed" from "the echo collapsed and only one leg
   * was grouped", because the writer that produced it could not tell either.
   * Trusting it means the companion skips a half-linked pair forever, which
   * silently leaves a transfer leg counting as spending.
   */
  it('re-verifies a shared-id pair that only a legacy bare-txId entry vouches for', async () => {
    const sharedId = (): FakeHostSeed => ({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ id: 'TRN-shared', posted: 1700000000, amount: '-500.00', description: 'Payment to Card' }] },
        { id: 'sfin-2', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ id: 'TRN-shared', posted: 1700086400, amount: '500.00', description: 'PAYMENT THANK YOU' }] },
      ] },
      mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
    });
    const { host, store, links } = createFakeHost(sharedId());
    host.capabilities.readsSourceGroupId = false;
    await store.setLinkedGroups({ 'TRN-shared': 'wf-transfer-g1' });
    await runSyncCore(host, store, {});
    expect(links).toHaveLength(1);
  });

  // --- All-or-nothing bulk saves: row-by-row fallback ---

  /**
   * Wealthfolio's bulk endpoint is ALL-OR-NOTHING: one row it calls a duplicate
   * discards the ENTIRE batch. Live on a Citi card (2026-08-06) that
   * legitimately had two identical same-day charges — the account reported
   * `0 imported` while real transactions sat unimported, and the run still
   * looked like a success, so nothing surfaced but a stale error banner.
   */
  const dupSeed = (): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [
      { id: 'sfin-1', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [
          { id: 'tx-ok1', posted: 1700000000, amount: '-21.20', description: 'ANTHROPIC' },
          { id: 'tx-dup', posted: 1700000000, amount: '-21.20', description: 'ANTHROPIC' },
          { id: 'tx-ok2', posted: 1700086400, amount: '-9.99', description: 'KROGER' },
        ] },
    ] },
    mapping: { 'sfin-1': 'wf-a' },
  });

  /** Refuses any multi-create batch (the real all-or-nothing behaviour) and
   *  refuses `tx-dup` even on its own; everything else saves normally. */
  const refuseBulkAndOneRow = (fake: ReturnType<typeof createFakeHost>) => {
    const real = fake.host.saveMany.bind(fake.host);
    const calls = { bulk: 0, single: 0 };
    fake.host.saveMany = async (req) => {
      const n = (req.creates ?? []).length;
      if (n > 1) {
        calls.bulk++;
        return { created: [], updated: [], errors: [
          { action: 'create', message: 'Duplicate activity detected. A matching activity already exists.' },
        ] };
      }
      if (n === 1) {
        calls.single++;
        if ((req.creates![0].comment ?? '').includes('tx-dup')) {
          return { created: [], updated: [], errors: [{ action: 'create', message: 'Duplicate activity detected' }] };
        }
      }
      return real(req);
    };
    return calls;
  };

  it('retries row-by-row when a bulk save is refused, so one bad row cannot strand the rest', async () => {
    const fake = createFakeHost(dupSeed());
    const calls = refuseBulkAndOneRow(fake);
    const result = await runSyncCore(fake.host, fake.store, { force: true });
    // The two good rows land despite the batch refusal.
    expect(result.imported).toBe(2);
    expect(result.importedTransactions.map((t) => t.txId).sort()).toEqual(['tx-ok1', 'tx-ok2']);
    expect(calls.bulk).toBe(1);
    expect(calls.single).toBe(3);
  });

  it('logs the row a duplicate refusal named, without surfacing it as a failure', async () => {
    // A duplicate refusal means the row IS there — the create's goal is met. It used
    // to land on `errors`, which paints a red "Account … failed" banner over a
    // non-problem; a bank republishing its history triggered exactly that on a live
    // install and sent the user looking for lost transactions.
    //
    // Still logged, and still naming the transaction: reconcile not recognising a row
    // that exists means the tx-id match missed, or something outside this addon wrote
    // it. Worth finding later, worth nobody's alarm now.
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    try {
      const fake = createFakeHost(dupSeed());
      refuseBulkAndOneRow(fake);
      const result = await runSyncCore(fake.host, fake.store, { force: true });
      expect(result.errors).toEqual([]);
      const refusals = logs.filter((l) => l.includes(DUPLICATE_REFUSAL_LOG_TAG));
      expect(refusals.join('\n')).toContain('tx-dup');
      expect(refusals.join('\n')).not.toContain('tx-ok1');
    } finally {
      spy.mockRestore();
    }
  });

  it('adds no extra save calls when the bulk save succeeds', async () => {
    const fake = createFakeHost(dupSeed());
    const real = fake.host.saveMany.bind(fake.host);
    let calls = 0;
    fake.host.saveMany = async (req) => { calls++; return real(req); };
    const result = await runSyncCore(fake.host, fake.store, { force: true });
    expect(result.imported).toBe(3);
    // One batch, no per-row follow-up: the fallback must cost nothing on the
    // happy path, which is every path but this one bug.
    expect(calls).toBe(1);
  });

  it('does not re-create rows a partially-successful batch already stored', async () => {
    const fake = createFakeHost(dupSeed());
    const real = fake.host.saveMany.bind(fake.host);
    fake.host.saveMany = async (req) => {
      const creates = req.creates ?? [];
      if (creates.length > 1) {
        // Partial success: the first row landed, then the batch errored.
        const first = await real({ creates: [creates[0]] });
        return { created: first.created, updated: [], errors: [{ action: 'create', message: 'Duplicate activity detected' }] };
      }
      return real(req);
    };
    const result = await runSyncCore(fake.host, fake.store, { force: true });
    const ids = result.importedTransactions.map((t) => t.txId);
    expect(ids).toHaveLength(new Set(ids).size); // no duplicates
    expect(new Set(ids)).toEqual(new Set(['tx-ok1', 'tx-dup', 'tx-ok2']));
  });

  // --- Imported-transactions list (the companion's import notice) ---

  it('marks an imported row on an investment account, so the notice can tell a trade', async () => {
    // SimpleFin sends a trade as cash ("Sell ABC"), booked as a deposit; only
    // the account says it is a brokerage's.
    const account = (id: string) => ({ id, name: id, currency: 'USD', balance: '100', 'balance-date': 1,
      transactions: [{ id: `${id}-tx`, posted: 1700000000, amount: '9.30', description: 'Sell ABC' }] });
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [account('sfin-1'), account('sfin-2'), account('sfin-3'), account('sfin-4')] },
      mapping: { 'sfin-1': 'wf-sec', 'sfin-2': 'wf-crypto', 'sfin-3': 'wf-held', 'sfin-4': 'wf-cash' },
      accountTypes: { 'wf-sec': 'SECURITIES', 'wf-crypto': 'CRYPTOCURRENCY', 'wf-held': 'CASH', 'wf-cash': 'CASH' },
      trackingModes: { 'wf-held': 'HOLDINGS', 'wf-cash': 'TRANSACTIONS' },
    });
    const result = await runSyncCore(host, store, { force: true });
    const byId = new Map(result.importedTransactions.map((t) => [t.sfAccountId, t.investment]));
    expect(Object.fromEntries(byId)).toEqual({ 'sfin-1': true, 'sfin-2': true, 'sfin-3': true, 'sfin-4': false });
  });

  it('reports each confirmed create on importedTransactions, and nothing on a no-op re-sync', async () => {
    const seed = (): FakeHostSeed => ({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100', 'balance-date': 1,
          transactions: [
            { id: 'tx-a', posted: 1700000000, amount: '-67.74', description: 'TRADER JOE S #628' },
            { id: 'tx-b', posted: 1700086400, amount: '-22.58', description: 'NETFLIX.COM', pending: true },
          ] },
      ] },
      mapping: { 'sfin-1': 'wf-a' },
      accountNames: { 'wf-a': 'Spend (4937)' },
    });
    const first = createFakeHost(seed());
    const r1 = await runSyncCore(first.host, first.store, { force: true });
    expect(r1.importedTransactions).toHaveLength(2);
    const byId = new Map(r1.importedTransactions.map((t) => [t.txId, t]));
    expect(byId.get('tx-a')).toMatchObject({
      sfAccountId: 'sfin-1',
      description: 'TRADER JOE S #628',
      amountCents: 6774,
      currency: 'USD',
      accountName: 'Spend (4937)',
      pending: false,
    });
    expect(byId.get('tx-b')).toMatchObject({ pending: true });

    // Re-sync with the rows already present: every feed tx matches, no creates,
    // so the notice has nothing to announce.
    const again = createFakeHost({
      ...seed(),
      existing: new Map([['wf-a', first.activities.get('wf-a') ?? []]]),
    });
    const r2 = await runSyncCore(again.host, again.store, { force: true });
    expect(r2.importedTransactions).toEqual([]);
  });

  it('does not report a create the host rejected', async () => {
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100', 'balance-date': 1,
          transactions: [{ id: 'tx-a', posted: 1700000000, amount: '-67.74', description: 'TRADER JOE S' }] },
      ] },
      mapping: { 'sfin-1': 'wf-a' },
    });
    const realSave = host.saveMany.bind(host);
    host.saveMany = async (req) => {
      if (req.creates?.length) {
        return { created: [], updated: [], errors: [{ action: 'create', message: 'rejected' }] };
      }
      return realSave(req);
    };
    const r = await runSyncCore(host, store, { force: true });
    expect(r.importedTransactions).toEqual([]);
  });

  // --- Task 7: stuck-transfer failure tracking and alerting ---

  it('reports a stuck-transfer alert after 3 consecutive failed link attempts on the same pair', async () => {
    let attempt = 0;
    const seed = transferPairSeed();

    for (let i = 0; i < 3; i++) {
      const { host, store } = createFakeHost(seed);
      host.linkPair = async () => ({ linked: false });
      const result = await runSyncCore(host, store, { force: true });
      attempt++;
      if (attempt < 3) {
        expect(result.stuckTransferAlerts).toEqual([]);
      } else {
        expect(result.stuckTransferAlerts).toHaveLength(1);
        expect(result.stuckTransferAlerts[0].outTxId).toBe('tx-out');
        expect(result.stuckTransferAlerts[0].amountCents).toBe(50000);
        expect(result.stuckTransferAlerts[0].currency).toBe('USD');
      }
      // Persist the failure ledger to the next iteration's fresh host, the
      // way the real companion persists addon secrets across cron runs.
      seed.transferLinkFailures = await store.getTransferLinkFailures();
    }
  });

  /**
   * `linkPair` deletes both rows before re-creating them, so a refused re-create
   * loses financial rows. Reporting only "1 transfer leg(s) could not be linked"
   * gives no way to tell a rejected duplicate from a validation error from a
   * silently dropped group — and that message is heal-gated, so a routine sync
   * could lose rows and say nothing at all. The reason travels with the failure.
   */
  it('surfaces WHY a link failed, not just that one did', async () => {
    const { host, store } = createFakeHost(transferPairSeed());
    host.linkPair = async () => ({
      linked: false,
      problems: ['save (create): duplicate activity'],
    });
    const result = await runSyncCore(host, store, { force: true });
    expect(result.errors.join('\n')).toContain('duplicate activity');
  });

  it('does not re-alert on the same pair after it has already alerted once', async () => {
    const seed = transferPairSeed();
    seed.transferLinkFailures = {
      'tx-out': { count: 5, firstFailedAt: '2026-07-01T00:00:00Z', alerted: true },
    };
    const { host, store } = createFakeHost(seed);
    host.linkPair = async () => ({ linked: false });
    const result = await runSyncCore(host, store, { force: true });
    expect(result.stuckTransferAlerts).toEqual([]);
  });

  it('clears a failure entry once the pair successfully links', async () => {
    const seed = transferPairSeed();
    seed.transferLinkFailures = {
      'tx-out': { count: 2, firstFailedAt: '2026-07-01T00:00:00Z', alerted: false },
    };
    const { host, store } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true }); // fake host's default linkPair succeeds
    expect(await store.getTransferLinkFailures()).toEqual({});
  });

  // --- Large-transaction alerts ---

  /** One $1,240 card purchase on a CASH account whose Wealthfolio account is
   *  named "Spend", with the alert threshold set to $1,000. The descriptor
   *  carries a literal `*` on purpose: real card-network descriptors do, and it
   *  is the input most likely to break a Markdown-parsed send. */
  const largeSpendSeed = (): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Spend Bank', currency: 'USD', balance: '0', 'balance-date': 1,
      transactions: [{
        id: 'tx-1', posted: recentEpoch(), amount: '-1240.00',
        description: 'AMAZON *MKTPLACE',
      }],
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    accountTypes: { 'wf-a': 'CASH' },
    accountNames: { 'wf-a': 'Spend' },
    largeTransactionThreshold: 1000,
  });

  it('reports a large-transaction alert for a newly-created spending row over the threshold, with the row it created', async () => {
    const { host, store, activities } = createFakeHost(largeSpendSeed());
    const result = await runSyncCore(host, store, {});
    const created = activities.get('wf-a')!.find((a) => (a.comment ?? '').endsWith('tx-1'))!;
    expect(result.largeTransactionAlerts).toEqual([{
      txId: 'tx-1',
      description: 'AMAZON *MKTPLACE',
      amountCents: 124000,
      currency: 'USD',
      accountName: 'Spend',
      // 1.61: the alert's 🔎 Why? opens this row's story.
      activityId: created.id,
    }]);
  });

  it('names the SimpleFin account when the host reports no Wealthfolio account name', async () => {
    const seed = largeSpendSeed();
    delete seed.accountNames;
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(result.largeTransactionAlerts[0].accountName).toBe('Spend Bank');
  });

  it('does not alert on a large DEPOSIT — a big inflow is not alarming', async () => {
    const seed = largeSpendSeed();
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-1', posted: recentEpoch(), amount: '4200.00', description: 'PAYROLL ACME',
    }];
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(result.largeTransactionAlerts).toEqual([]);
  });

  it('alerts on a rule-typed FEE, matching the spending query’s WITHDRAWAL/FEE/TAX set', async () => {
    const seed = largeSpendSeed();
    seed.mappingRules = [{ pattern: 'WIRE FEE', matchType: 'contains', activityType: 'FEE' }];
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-1', posted: recentEpoch(), amount: '-1500.00', description: 'WIRE FEE',
    }];
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(result.largeTransactionAlerts.map((a) => a.amountCents)).toEqual([150000]);
  });

  it('does not alert on an in-transit transfer placeholder that happens to be a WITHDRAWAL', async () => {
    // On a non-CASH account the spending-neutral placeholder IS a WITHDRAWAL, so
    // the activity type alone would let a plain internal transfer read as a large
    // purchase.
    const seed = largeSpendSeed();
    seed.accountTypes = { 'wf-a': 'SECURITIES' };
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-1', posted: recentEpoch(), amount: '-1240.00',
      description: 'Online Transfer to Savings',
    }];
    const { host, store, saved } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(saved[0].creates![0].activityType).toBe('WITHDRAWAL'); // the trap
    expect(saved[0].creates![0].comment).toContain('↔️ In-transit transfer · ');
    expect(result.largeTransactionAlerts).toEqual([]);
  });

  it('is off when no threshold has ever been set', async () => {
    const seed = largeSpendSeed();
    delete seed.largeTransactionThreshold;
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(result.largeTransactionAlerts).toEqual([]);
  });

  it('is off for an explicit 0 or a negative threshold', async () => {
    for (const threshold of [0, -50]) {
      const seed = largeSpendSeed();
      seed.largeTransactionThreshold = threshold;
      const { host, store } = createFakeHost(seed);
      const result = await runSyncCore(host, store, {});
      expect(result.largeTransactionAlerts).toEqual([]);
    }
  });

  it('takes "exceeds" literally — an amount exactly on the threshold does not alert', async () => {
    const seed = largeSpendSeed();
    seed.largeTransactionThreshold = 1240;
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(result.largeTransactionAlerts).toEqual([]);
  });

  it('does not re-alert when a pending row posts under the SAME tx id', async () => {
    const seed = largeSpendSeed();
    const pendingEpoch = recentEpoch();
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-1', posted: 0, transacted_at: pendingEpoch, amount: '-1240.00',
      description: 'AMAZON *MKTPLACE', pending: true,
    }];
    const { host, store, saved } = createFakeHost(seed);
    const first = await runSyncCore(host, store, {});
    expect(first.largeTransactionAlerts).toHaveLength(1);

    // The same transaction, now settled. Reconciliation matches it by tx id and
    // UPDATES the stored row in place, so it never reaches plan.creates again.
    saved.length = 0;
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-1', posted: pendingEpoch, amount: '-1240.00', description: 'AMAZON *MKTPLACE',
    }];
    const second = await runSyncCore(host, store, { force: true });
    expect(saved[0].updates).toHaveLength(1);   // it really was promoted, not skipped
    expect(saved[0].creates).toEqual([]);
    expect(second.largeTransactionAlerts).toEqual([]);
  });

  it('does not re-alert when a pending row posts under a NEW tx id', async () => {
    const seed = largeSpendSeed();
    const pendingEpoch = recentEpoch();
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-pending', posted: 0, transacted_at: pendingEpoch, amount: '-1240.00',
      description: 'AMAZON *MKTPLACE', pending: true,
    }];
    const { host, store, saved } = createFakeHost(seed);
    const first = await runSyncCore(host, store, {});
    expect(first.largeTransactionAlerts).toHaveLength(1);

    // The bank dropped the pending row and re-issued it posted under a fresh id.
    // planReconciliation claims the create as an in-place update of the pending
    // row, so it must not be counted as a new import either.
    saved.length = 0;
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-posted', posted: pendingEpoch, amount: '-1240.00', description: 'AMAZON *MKTPLACE',
    }];
    const second = await runSyncCore(host, store, { force: true });
    expect(saved[0].updates).toHaveLength(1);
    expect(saved[0].creates).toEqual([]);
    expect(second.largeTransactionAlerts).toEqual([]);
  });

  it('does not alert for a create the host reported an error on', async () => {
    const { host, store } = createFakeHost(largeSpendSeed());
    const realSaveMany = host.saveMany.bind(host);
    host.saveMany = async (req) => {
      const res = await realSaveMany(req);
      // The row was rejected: nothing was created, so nothing may be announced.
      return { ...res, created: [], errors: [{ action: 'create', message: 'rejected' }] };
    };
    const result = await runSyncCore(host, store, {});
    expect(result.largeTransactionAlerts).toEqual([]);
  });

  // --- Balance-drift alerts ---

  /** The user's real Spend account: bank 3475.23, Wealthfolio 2175.23, so a
   *  settled $1,300.00 of drift. No transactions, so the run creates nothing and
   *  the drift figure is trustworthy. */
  const driftSeed = (valuations = new Map([['wf-a', 2175.23]])): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Spend Bank', currency: 'USD',
      balance: '3475.23', 'balance-date': 1, transactions: [],
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    accountTypes: { 'wf-a': 'CASH' },
    accountNames: { 'wf-a': 'Spend' },
    valuations,
    existing: new Map([['wf-a', [startingBalanceRow('wf-a', 'sfin-1')]]]),
  });

  it('reports a balance-drift alert with everything needed to act on it', async () => {
    const { host, store } = createFakeHost(driftSeed());
    const result = await runSyncCore(host, store, {});
    expect(result.balanceDriftAlerts).toEqual([{
      sfinAccountId: 'sfin-1',
      accountName: 'Spend',
      driftAmount: 1300.0,
      currency: 'USD',
      bankBalance: 3475.23,
      // A drift is YOUNG when its episode opens — and a young unexplainable
      // drift is usually the bank's balance running ahead of its transaction
      // feed, which resolves itself. The phase lets the messenger say so
      // instead of sounding an alarm that goads the user into plugging lag.
      phase: 'young',
    }]);
  });

  it('escalates a drift that has stood past the baseline-fix age, exactly once', async () => {
    const seed = driftSeed();
    const eleven = new Date(Date.now() - 11 * 86400_000).toISOString();
    seed.driftAlerts = { 'sfin-1': { driftAmount: 1300.0, firstDetectedAt: eleven, alerted: true } };
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(result.balanceDriftAlerts).toEqual([expect.objectContaining({ phase: 'aged', driftAmount: 1300.0 })]);
    // Marked so the escalation cannot repeat on every later sync.
    const second = await runSyncCore(host, store, { force: true });
    expect(second.balanceDriftAlerts).toEqual([]);
  });

  it('dates the displayed drift on the snapshot, so the UI can tell lag from a real desync', async () => {
    const { host, store } = createFakeHost(driftSeed());
    await runSyncCore(host, store, {});
    const snap = (await store.getAccountBalances())['sfin-1'] as { driftSince?: string | null };
    const ledger = await store.getDriftAlerts();
    expect(snap.driftSince).toBe(ledger['sfin-1'].firstDetectedAt);
    // Under the alert threshold there is no episode to date it by.
    const small = createFakeHost(driftSeed(new Map([['wf-a', 3400.0]])));
    await runSyncCore(small.host, small.store, {});
    const smallSnap = (await small.store.getAccountBalances())['sfin-1'] as { driftSince?: string | null };
    expect(smallSnap.driftSince).toBeNull();
  });

  it('aggressive auto-heal does NOT plug a drift younger than the baseline-fix age', async () => {
    // The failure this prevents, observed live: a bank balance that includes a
    // posted transaction the feed has not published yet reads as drift. Plugging
    // it "fixes" the number today and double-counts it the day the feed catches
    // up — then the flipped drift gets plugged the other way. Two garbage rows,
    // no human involved.
    const seed = driftSeed();
    seed.autoHeal = true;
    seed.autoAdjust = true;
    const { host, store, imported } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { heal: true });
    expect(imported.flat().some((r) => r.comment.startsWith('Balance adjustment'))).toBe(false);
    // Unplugged, so the drift stays visible and its young alert still goes out.
    expect(result.balanceDriftAlerts).toEqual([expect.objectContaining({ phase: 'young' })]);
    expect(await storedDrift(store, 'sfin-1')).toBeCloseTo(1300.0, 2);
  });

  it('aggressive auto-heal still plugs a drift once its episode is old', async () => {
    const seed = driftSeed();
    seed.autoHeal = true;
    seed.autoAdjust = true;
    const eleven = new Date(Date.now() - 11 * 86400_000).toISOString();
    seed.driftAlerts = { 'sfin-1': { driftAmount: 1300.0, firstDetectedAt: eleven, alerted: true } };
    const { host, store, imported } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { heal: true });
    expect(imported.flat().some((r) => r.comment.startsWith('Balance adjustment'))).toBe(true);
    // Plugged, so nothing is left to escalate about.
    expect(result.balanceDriftAlerts).toEqual([]);
  });

  it('aggressive auto-heal still plugs a small sub-alert-threshold drift immediately', async () => {
    // The $2-divergence case the plug was built for: too small to open an
    // episode, so it can never age — and waiting 10 days to reconcile pennies
    // would make auto-adjust useless for its original purpose.
    const seed = driftSeed(new Map([['wf-a', 3400.0]])); // drift 75.23, under $100
    seed.autoHeal = true;
    seed.autoAdjust = true;
    const { host, store, imported } = createFakeHost(seed);
    await runSyncCore(host, store, { heal: true });
    expect(imported.flat().some((r) => r.comment.startsWith('Balance adjustment'))).toBe(true);
  });

  it('records the episode so a second sync does not re-alert', async () => {
    const seed = driftSeed();
    const { host, store } = createFakeHost(seed);
    await runSyncCore(host, store, {});
    expect(await store.getDriftAlerts()).toEqual({
      'sfin-1': { driftAmount: 1300.0, firstDetectedAt: expect.any(String), alerted: true },
    });
    const second = await runSyncCore(host, store, { force: true });
    expect(second.balanceDriftAlerts).toEqual([]);
  });

  it('re-arms when the account comes back under the threshold, and alerts again on a recurrence', async () => {
    const valuations = new Map([['wf-a', 2175.23]]);
    const { host, store } = createFakeHost(driftSeed(valuations));
    expect((await runSyncCore(host, store, {})).balanceDriftAlerts).toHaveLength(1);

    // The user reconciled: Wealthfolio now matches the bank.
    valuations.set('wf-a', 3475.23);
    const healthy = await runSyncCore(host, store, { force: true });
    expect(healthy.balanceDriftAlerts).toEqual([]);
    expect(await store.getDriftAlerts()).toEqual({}); // re-armed, not just quiet

    // It drifts again — a genuinely new episode, so it must be announced again.
    valuations.set('wf-a', 2175.23);
    const recurrence = await runSyncCore(host, store, { force: true });
    expect(recurrence.balanceDriftAlerts).toHaveLength(1);
  });

  describe('on an investment account', () => {
    const investmentSeeds: Array<[string, Partial<FakeHostSeed>]> = [
      ['SECURITIES', { accountTypes: { 'wf-a': 'SECURITIES' } }],
      ['CRYPTOCURRENCY', { accountTypes: { 'wf-a': 'CRYPTOCURRENCY' } }],
      ['HOLDINGS mode', { trackingModes: { 'wf-a': 'HOLDINGS' } }],
    ];

    it.each(investmentSeeds)('opens the episode without a young notice, on every crossing (%s)', async (_name, extra) => {
      const valuations = new Map([['wf-a', 2175.23]]);
      const { host, store } = createFakeHost({ ...driftSeed(valuations), ...extra });
      expect((await runSyncCore(host, store, {})).balanceDriftAlerts).toEqual([]);
      expect(await store.getDriftAlerts()).toEqual({
        'sfin-1': { driftAmount: 1300.0, firstDetectedAt: expect.any(String), alerted: true },
      });
      // The market brings it back under the threshold and over it again.
      valuations.set('wf-a', 3475.23);
      await runSyncCore(host, store, { force: true });
      expect(await store.getDriftAlerts()).toEqual({});
      valuations.set('wf-a', 2175.23);
      expect((await runSyncCore(host, store, { force: true })).balanceDriftAlerts).toEqual([]);
    });

    it('does not retry a young notice an older version failed to deliver', async () => {
      const seed = driftSeed();
      seed.accountTypes = { 'wf-a': 'SECURITIES' };
      const threeDays = new Date(Date.now() - 3 * 86400_000).toISOString();
      seed.driftAlerts = { 'sfin-1': { driftAmount: 1300.0, firstDetectedAt: threeDays, alerted: false } };
      const { host, store } = createFakeHost(seed);
      expect((await runSyncCore(host, store, {})).balanceDriftAlerts).toEqual([]);
    });

    it.each([true, false])('still reports a difference that has stood for 10 days, once (alerted: %s)', async (alerted) => {
      const seed = driftSeed();
      seed.accountTypes = { 'wf-a': 'SECURITIES' };
      const eleven = new Date(Date.now() - 11 * 86400_000).toISOString();
      seed.driftAlerts = { 'sfin-1': { driftAmount: 1300.0, firstDetectedAt: eleven, alerted } };
      const { host, store } = createFakeHost(seed);
      expect((await runSyncCore(host, store, {})).balanceDriftAlerts).toEqual([expect.objectContaining({ phase: 'aged' })]);
      expect((await runSyncCore(host, store, { force: true })).balanceDriftAlerts).toEqual([]);
    });

    it('still holds the automatic plug back while the episode is young', async () => {
      const seed = driftSeed();
      seed.accountTypes = { 'wf-a': 'SECURITIES' };
      seed.autoHeal = true;
      seed.autoAdjust = true;
      const { host, store, imported } = createFakeHost(seed);
      await runSyncCore(host, store, { heal: true });
      await runSyncCore(host, store, { heal: true, force: true });
      expect(imported.flat().some((r) => r.comment.startsWith('Balance adjustment'))).toBe(false);
    });
  });

  it('defaults to a $100 threshold when the user has never set one', async () => {
    const under = createFakeHost(driftSeed(new Map([['wf-a', 3400.0]])));
    // 3475.23 − 3400.00 = 75.23: real, shown on the Sync page, not worth a ping.
    expect((await runSyncCore(under.host, under.store, {})).balanceDriftAlerts).toEqual([]);
    expect(await storedDrift(under.store, 'sfin-1')).toBeCloseTo(75.23, 2);

    const over = createFakeHost(driftSeed(new Map([['wf-a', 3300.0]])));
    // 175.23 — over the default, so it pings.
    expect((await runSyncCore(over.host, over.store, {})).balanceDriftAlerts).toHaveLength(1);
  });

  it('honours a configured threshold instead of the default', async () => {
    const seed = driftSeed();
    seed.driftAlertThreshold = 2000;
    const { host, store } = createFakeHost(seed);
    expect((await runSyncCore(host, store, {})).balanceDriftAlerts).toEqual([]);
  });

  it('is off for an explicit 0 or a negative threshold', async () => {
    for (const threshold of [0, -50]) {
      const seed = driftSeed();
      seed.driftAlertThreshold = threshold;
      const { host, store } = createFakeHost(seed);
      const result = await runSyncCore(host, store, {});
      expect(result.balanceDriftAlerts).toEqual([]);
      expect(await store.getDriftAlerts()).toEqual({});
    }
  });

  it('never alerts off the DISPLAY threshold — a $2 drift is shown, not announced', async () => {
    // DRIFT_THRESHOLD_DOLLARS is 1, and reusing it here would ping on every
    // rounding wobble. It decides what the Sync page SHOWS, nothing more.
    const { host, store } = createFakeHost(driftSeed(new Map([['wf-a', 3473.23]])));
    const result = await runSyncCore(host, store, {});
    expect(await storedDrift(store, 'sfin-1')).toBeCloseTo(2.0, 2);
    expect(result.balanceDriftAlerts).toEqual([]);
  });

  it('says nothing — and re-arms nothing — on a run where drift is not measurable', async () => {
    // A pending row makes the SimpleFin posted balance and Wealthfolio's
    // valuation incomparable, so runSyncCore leaves drift null on purpose.
    // Treating that as "back under the threshold" would clear the episode and
    // re-alert on the very next measurable run: alert spam via the back door.
    const seed = driftSeed();
    seed.accountSet!.accounts[0].transactions = [{
      id: 'tx-p', posted: 0, transacted_at: recentEpoch(), amount: '-5.00',
      description: 'Coffee', pending: true,
    }];
    seed.driftAlerts = {
      'sfin-1': { driftAmount: 1300.0, firstDetectedAt: '2026-07-01T00:00:00Z', alerted: true },
    };
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(await storedDrift(store, 'sfin-1')).toBeNull();
    expect(result.balanceDriftAlerts).toEqual([]);
    expect(await store.getDriftAlerts()).toEqual({
      'sfin-1': { driftAmount: 1300.0, firstDetectedAt: '2026-07-01T00:00:00Z', alerted: true },
    });
  });

  it('does not alert on drift an already-cashed TRANSFER_OUT only appears to cause', async () => {
    // The bug fixed in e80707a reported 8650.45 of phantom drift on this exact
    // account. The alert must never fire off a figure like that — the leg is
    // asset-free, so its cash left the valuation when it was written.
    const { host, store } = createFakeHost({
      ...driftSeed(new Map([['wf-a', 3475.23]])),
      existing: new Map([['wf-a', [
        startingBalanceRow('wf-a', 'sfin-1'),
        { id: 'out-1', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: '2026-07-01',
          amount: 6050.45, comment: 'Online Transfer to Savings · tx-a',
          sourceGroupId: 'wf-transfer-aaa' },
      ]]]),
    });
    const result = await runSyncCore(host, store, {});
    expect(await storedDrift(store, 'sfin-1')).toBeNull();
    expect(result.balanceDriftAlerts).toEqual([]);
  });

  it('does not alert when aggressive auto-heal already plugged the drift this run', async () => {
    // An AGED episode, since a young one is deliberately not plugged at all.
    const seed = driftSeed();
    seed.autoHeal = true;
    seed.autoAdjust = true;
    const eleven = new Date(Date.now() - 11 * 86400_000).toISOString();
    seed.driftAlerts = { 'sfin-1': { driftAmount: 1300.0, firstDetectedAt: eleven, alerted: true } };
    const { host, store, imported } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { heal: true });
    // The plug really happened — so there is nothing left for the user to do.
    expect(imported.flat().some((r) => r.comment.startsWith('Balance adjustment'))).toBe(true);
    expect(result.balanceDriftAlerts).toEqual([]);
  });

  it('names the SimpleFin account when the host reports no Wealthfolio account name', async () => {
    const seed = driftSeed();
    delete seed.accountNames;
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, {});
    expect(result.balanceDriftAlerts[0].accountName).toBe('Spend Bank');
  });

  // ── Feed dedup by SimpleFin transaction id ───────────────────────────────
  //
  // Live incident (2026-07-27, the user's savings account): two activities with
  // the SAME SimpleFin transaction id, both created in one batch, reading the
  // account $1,297.50 too low. Wealthfolio's own duplicate guard rejects a
  // colliding create ACROSS batches with a 400, but cannot compare two rows
  // inside a single request against each other — so the feed itself has to be
  // collapsed before the plan is built.

  it('creates ONE row when SimpleFin returns the same transaction id twice in one account', async () => {
    const repeated = {
      id: 'TRN-ce426394', posted: 1751328000, amount: '2.50',
      description: 'Monthly Interest Paid',
    };
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '610.65',
        'balance-date': 1,
        transactions: [{ ...repeated }, { ...repeated }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    const result = await runSyncCore(host, store, {});
    const creates = saved.flatMap((s) => s.creates ?? []);
    expect(creates.filter((c) => c.comment.includes('TRN-ce426394'))).toHaveLength(1);
    expect(result.imported).toBe(1);
  });

  it('keeps the POSTED copy when the same transaction id arrives pending and posted', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [
          { id: 'TRN-dup', posted: 0, transacted_at: 1751328000, amount: '2.50',
            description: 'Monthly Interest Paid', pending: true },
          { id: 'TRN-dup', posted: 1751500000, amount: '2.50',
            description: 'Monthly Interest Paid' },
        ],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, {});
    const creates = saved.flatMap((s) => s.creates ?? []);
    expect(creates).toHaveLength(1);
    // No ` · pending` suffix: the settled copy won regardless of feed order.
    expect(creates[0].comment).toBe('Monthly Interest Paid · TRN-dup');
  });

  it('keeps the posted copy even when the pending one comes last', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [
          { id: 'TRN-dup', posted: 1751500000, amount: '2.50', description: 'Interest' },
          { id: 'TRN-dup', posted: 0, transacted_at: 1751328000, amount: '2.50',
            description: 'Interest', pending: true },
        ],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, {});
    const creates = saved.flatMap((s) => s.creates ?? []);
    expect(creates).toHaveLength(1);
    expect(creates[0].comment).toBe('Interest · TRN-dup');
  });

  it('keeps the LAST copy when a restated amount arrives under the same id', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [
          { id: 'TRN-dup', posted: 1751500000, amount: '-12.50', description: 'Coffee' },
          { id: 'TRN-dup', posted: 1751500000, amount: '-14.75', description: 'Coffee' },
        ],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, {});
    const creates = saved.flatMap((s) => s.creates ?? []);
    expect(creates).toHaveLength(1);
    expect(creates[0].amount).toBe(14.75);
  });

  it('logs a greppable line naming the dropped transaction id and its account', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const repeated = {
        id: 'TRN-3917f117', posted: 1753574400, amount: '-1300.00',
        description: 'PNC BANK Transfer',
      };
      const { host, store } = createFakeHost({
        accountSet: { errors: [], accounts: [{
          id: 'sfin-savings', name: 'Savings', currency: 'USD', balance: '0',
          'balance-date': 1, transactions: [{ ...repeated }, { ...repeated }],
        }] },
        mapping: { 'sfin-savings': 'wf-a' },
        accountTypes: { 'wf-a': 'CASH' },
      });
      await runSyncCore(host, store, {});
      const line = warn.mock.calls
        .map((c) => String(c[0]))
        .find((m) => m.includes('duplicate-feed-tx'));
      expect(line).toBeDefined();
      expect(line).toContain('TRN-3917f117');
      expect(line).toContain('sfin-savings');
    } finally {
      warn.mockRestore();
    }
  });

  it('does NOT dedup across accounts — one transaction id can legitimately be in two', async () => {
    // Confirmed in the user's live data (TRN-41fee96e sits in two accounts as the
    // two halves of one transfer). Deduplicating globally would destroy the pair.
    // Same-sign amounts here so no transfer pairing runs and the assertion is
    // purely about the dedup's per-account keying.
    const shared = {
      id: 'TRN-41fee96e', posted: 1753574400, amount: '25.00',
      description: 'Interest Paid',
    };
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ ...shared }] },
        { id: 'sfin-2', name: 'Spend', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ ...shared }] },
      ] },
      mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
      accountTypes: { 'wf-a': 'CASH', 'wf-b': 'CASH' },
    });
    const result = await runSyncCore(host, store, {});
    const creates = saved.flatMap((s) => s.creates ?? []);
    expect(creates.filter((c) => c.comment.includes('TRN-41fee96e'))).toHaveLength(2);
    expect(new Set(creates.map((c) => c.accountId))).toEqual(new Set(['wf-a', 'wf-b']));
    expect(result.imported).toBe(2);
  });

  // ── Pruning duplicates already in the database (heal/reconcile only) ──────

  /** Recent enough that the unpaired PNC transfer is still "in transit" (the
   *  placeholder window is 10 days), so the stored rows below are exactly the
   *  spending-neutral CREDIT shape production holds. */
  const pncEpoch = () => Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60;
  const INTEREST_EPOCH = Math.floor(Date.parse('2026-06-30T12:00:00Z') / 1000);
  const INTEREST_DATE = '2026-06-30';

  /**
   * The live incident, reproduced: the user's savings account holding TWO copies
   * of each of two SimpleFin transactions — the $1,300 in-transit PNC transfer
   * (stored as a CREDIT with the amount on the FEE side, hence `amount: 0`) and
   * the $2.50 monthly interest. Net effect on his balance was −$1,297.50.
   *
   * The duplicate ids are deliberately stored with the HIGHER activity id first,
   * so "keep the lowest id" is tested against insertion order rather than
   * accidentally agreeing with it.
   */
  const duplicateSeed = (): FakeHostSeed => {
    const pnc = pncEpoch();
    const pncDate = new Date(pnc * 1000).toISOString().slice(0, 10);
    const inTransitComment =
      '↔️ In-transit transfer · PNC BANK 1234 Transfer · TRN-3917f117';
    return {
      accountSet: { errors: [], accounts: [{
        id: 'sfin-savings', name: 'Savings Bank', currency: 'USD',
        balance: '610.65', 'balance-date': 1,
        transactions: [
          { id: 'TRN-3917f117', posted: pnc, amount: '-1300.00', description: 'PNC BANK 1234 Transfer' },
          { id: 'TRN-ce426394', posted: INTEREST_EPOCH, amount: '2.50', description: 'Monthly Interest Paid' },
        ],
      }] },
      mapping: { 'sfin-savings': 'wf-sav' },
      accountTypes: { 'wf-sav': 'CASH' },
      accountNames: { 'wf-sav': 'Savings' },
      existing: new Map([['wf-sav', [
        { id: 'act-2', accountId: 'wf-sav', activityType: 'CREDIT', date: pncDate,
          amount: 0, comment: inTransitComment, sourceGroupId: null },
        { id: 'act-1', accountId: 'wf-sav', activityType: 'CREDIT', date: pncDate,
          amount: 0, comment: inTransitComment, sourceGroupId: null },
        { id: 'act-4', accountId: 'wf-sav', activityType: 'DEPOSIT', date: INTEREST_DATE,
          amount: 2.5, comment: 'Monthly Interest Paid · TRN-ce426394', sourceGroupId: null },
        { id: 'act-3', accountId: 'wf-sav', activityType: 'DEPOSIT', date: INTEREST_DATE,
          amount: 2.5, comment: 'Monthly Interest Paid · TRN-ce426394', sourceGroupId: null },
      ]]]),
    };
  };

  it('prunes the live duplicate pair down to one row each on a reconcile', async () => {
    const { host, store, saved, activities } = createFakeHost(duplicateSeed());
    const result = await runSyncCore(host, store, { heal: true });

    const deleted = saved.flatMap((s) => s.deleteIds ?? []);
    expect(deleted).toEqual(['act-2', 'act-4']);
    // One copy of each transaction survives, and it is the lowest-id one.
    const left = activities.get('wf-sav')!.map((r) => r.id).sort();
    expect(left).toEqual(['act-1', 'act-3']);

    expect(result.prunedDuplicates).toEqual([
      {
        sfinAccountId: 'sfin-savings',
        accountName: 'Savings',
        txId: 'TRN-3917f117',
        // Stripped of both the in-transit prefix and the tx-id suffix.
        description: 'PNC BANK 1234 Transfer',
        date: new Date(pncEpoch() * 1000).toISOString().slice(0, 10),
        // The FULL magnitude, from the feed: the stored row books it as `fee`, so
        // its own `amount` is 0 and reporting that would say "$0.00 removed".
        amountCents: 130000,
        currency: 'USD',
        wfId: 'act-2',
      },
      {
        sfinAccountId: 'sfin-savings',
        accountName: 'Savings',
        txId: 'TRN-ce426394',
        description: 'Monthly Interest Paid',
        date: INTEREST_DATE,
        amountCents: 250,
        currency: 'USD',
        wfId: 'act-4',
      },
    ]);
  });

  it('does NOT prune on a routine sync — only heal/reconcile deletes rows', async () => {
    const { host, store, saved, activities } = createFakeHost(duplicateSeed());
    const result = await runSyncCore(host, store, {});
    expect(saved.flatMap((s) => s.deleteIds ?? [])).toEqual([]);
    expect(result.prunedDuplicates).toEqual([]);
    expect(activities.get('wf-sav')).toHaveLength(4);
  });

  it('converges: a second reconcile finds nothing left to prune', async () => {
    const { host, store, saved } = createFakeHost(duplicateSeed());
    await runSyncCore(host, store, { heal: true });
    const deletesAfterFirst = saved.flatMap((s) => s.deleteIds ?? []).length;
    await runSyncCore(host, store, { heal: true });
    expect(saved.flatMap((s) => s.deleteIds ?? []).length).toBe(deletesAfterFirst);
  });

  it('never deletes a starting-balance baseline or two same-date balance adjustments', async () => {
    // The sharpest trap in this sweep: `txIdFromComment` reads the segment after
    // the last ' · ', so a starting-balance row yields the ACCOUNT ID as its
    // "transaction id" and a balance adjustment yields its DATE — so two
    // adjustments written on one day look exactly like a duplicate pair, and
    // deleting the baseline would silently corrupt the account's whole history.
    const seed = duplicateSeed();
    seed.existing = new Map([['wf-sav', [
      { id: 'sb-1', accountId: 'wf-sav', activityType: 'DEPOSIT', date: '2026-01-01',
        amount: 500, comment: 'Starting balance · sfin-savings', sourceGroupId: null },
      { id: 'adj-1', accountId: 'wf-sav', activityType: 'CREDIT', date: '2026-07-29',
        amount: 12.34, comment: 'Balance adjustment · sfin-savings · 2026-07-29', sourceGroupId: null },
      { id: 'adj-2', accountId: 'wf-sav', activityType: 'CREDIT', date: '2026-07-29',
        amount: 56.78, comment: 'Balance adjustment · sfin-savings · 2026-07-29', sourceGroupId: null },
    ]]]);
    const { host, store, saved, activities } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { heal: true });
    expect(saved.flatMap((s) => s.deleteIds ?? [])).toEqual([]);
    expect(result.prunedDuplicates).toEqual([]);
    expect(activities.get('wf-sav')!.map((r) => r.id)).toEqual(
      expect.arrayContaining(['sb-1', 'adj-1', 'adj-2']),
    );
  });

  it('leaves one transaction id that legitimately sits in two accounts alone', async () => {
    // Confirmed live (TRN-41fee96e). The sweep is per account, so a single copy
    // in each of two accounts is not a duplicate — deleting one would destroy
    // half of a transfer pair.
    const shared = {
      id: 'TRN-41fee96e', posted: INTEREST_EPOCH, amount: '25.00',
      description: 'Interest Paid',
    };
    const row = (id: string, accountId: string) => ({
      id, accountId, activityType: 'DEPOSIT', date: INTEREST_DATE, amount: 25,
      comment: 'Interest Paid · TRN-41fee96e', sourceGroupId: null,
    });
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ ...shared }] },
        { id: 'sfin-2', name: 'Spend', currency: 'USD', balance: '0', 'balance-date': 1,
          transactions: [{ ...shared }] },
      ] },
      mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
      accountTypes: { 'wf-a': 'CASH', 'wf-b': 'CASH' },
      existing: new Map([
        ['wf-a', [row('act-a', 'wf-a')]],
        ['wf-b', [row('act-b', 'wf-b')]],
      ]),
    });
    const result = await runSyncCore(host, store, { heal: true });
    expect(saved.flatMap((s) => s.deleteIds ?? [])).toEqual([]);
    expect(result.prunedDuplicates).toEqual([]);
  });

  it('does not measure drift (or plug it) on an account it pruned this run', async () => {
    // `wfValuation` was read BEFORE the prune, so it still counts the rows just
    // deleted — exactly as stale as it is after an update or a delete, which the
    // measurement already refuses to trust. With aggressive auto-heal on,
    // believing it would write the duplicate's own amount into the account as a
    // balance adjustment.
    const seed = duplicateSeed();
    seed.valuations = new Map([['wf-sav', -686.85]]);
    seed.autoHeal = true;
    seed.autoAdjust = true;
    const { host, store, imported } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { heal: true });
    expect(result.prunedDuplicates).toHaveLength(2);
    expect(imported.flat().filter((r) => r.comment.startsWith('Balance adjustment · '))).toEqual([]);
    const balances = (await store.getAccountBalances()) as Record<string, { drift: number | null }>;
    expect(balances['sfin-savings'].drift).toBeNull();
    expect(result.balanceDriftAlerts).toEqual([]);
  });
});

describe('planDuplicatePrune', () => {
  const row = (wfId: string, txId: string, comment: string) => ({
    wfId, wfAccountId: 'wf-a', txId, absCents: 100, type: 'DEPOSIT',
    date: '2026-07-01', pending: false, comment,
  });

  it('keeps the lowest activity id and returns every other copy', () => {
    const rows = [
      row('c', 'TRN-1', 'Coffee · TRN-1'),
      row('a', 'TRN-1', 'Coffee · TRN-1'),
      row('b', 'TRN-1', 'Coffee · TRN-1'),
    ];
    const removed = planDuplicatePrune(rows, new Set(['TRN-1']));
    expect(removed.map((r) => r.wfId)).toEqual(['b', 'c']);
  });

  it('refuses to touch internal marker rows even when the feed claims their parsed id', () => {
    // `txIdFromComment` gives the ACCOUNT ID for a starting balance and the DATE
    // for a balance adjustment. Both are excluded by NOTE PREFIX, never by the
    // shape of the parsed id — so even a feed that somehow contained those exact
    // strings cannot make the sweep delete bookkeeping rows.
    const rows = [
      row('sb-1', 'sfin-1', 'Starting balance · sfin-1'),
      row('sb-2', 'sfin-1', 'Starting balance · sfin-1'),
      row('adj-1', '2026-07-29', 'Balance adjustment · sfin-1 · 2026-07-29'),
      row('adj-2', '2026-07-29', 'Balance adjustment · sfin-1 · 2026-07-29'),
    ];
    expect(planDuplicatePrune(rows, new Set(['sfin-1', '2026-07-29']))).toEqual([]);
  });

  it('ignores duplicates whose id this run\'s feed does not vouch for', () => {
    // A hand-entered Wealthfolio note ending in the same word parses to the same
    // "tx id" ("Lunch · Tuesday" / "Coffee · Tuesday"). Requiring SimpleFin to
    // have just reported the id for this account is what keeps such rows out.
    const rows = [
      row('h-1', 'Tuesday', 'Lunch · Tuesday'),
      row('h-2', 'Tuesday', 'Coffee · Tuesday'),
    ];
    expect(planDuplicatePrune(rows, new Set(['TRN-1']))).toEqual([]);
  });

  it('returns nothing when every id appears once', () => {
    const rows = [row('a', 'TRN-1', 'Coffee · TRN-1'), row('b', 'TRN-2', 'Tea · TRN-2')];
    expect(planDuplicatePrune(rows, new Set(['TRN-1', 'TRN-2']))).toEqual([]);
  });
});

describe('descriptionFromComment', () => {
  // The inverse of `txIdFromComment`: what a stored note looks like to a HUMAN.
  // Every synced activity's note is `<bank description> · <SimpleFin tx id>`,
  // optionally ` · pending`, optionally behind the in-transit marker — so the raw
  // value is never display-ready. Rendering it as-is would show a reader
  // `WHOLEFOODS #123 · TRN-a1b2c3d4-…`, leaking an internal id.
  it('drops the tx-id suffix from a plain synced note', () => {
    expect(descriptionFromComment('WHOLEFOODS #123 · TRN-a1b2c3d4')).toBe('WHOLEFOODS #123');
  });

  it('drops the pending marker as well as the tx id', () => {
    expect(descriptionFromComment('WHOLEFOODS #123 · TRN-a1b2c3d4 · pending')).toBe('WHOLEFOODS #123');
  });

  it('strips the in-transit prefix, which sits in FRONT of the description', () => {
    expect(descriptionFromComment(`${IN_TRANSIT_COMMENT_PREFIX}Online Transfer to Savings · tx-a`))
      .toBe('Online Transfer to Savings');
  });

  it('handles the in-transit prefix and the pending marker together', () => {
    expect(descriptionFromComment(`${IN_TRANSIT_COMMENT_PREFIX}Online Transfer to Savings · tx-a · pending`))
      .toBe('Online Transfer to Savings');
  });

  it('keeps a ` · ` that is part of the description itself', () => {
    // `lastIndexOf` is what makes this work, and the side matters: everything
    // BEFORE the final separator is the description, so only the trailing field
    // (the id) is removed. Taking everything before the FIRST separator instead
    // would silently truncate the merchant to "COSTCO GAS", and `txIdFromComment`
    // — which reads the same separator from the same end — would disagree with
    // this helper about where the id begins.
    expect(descriptionFromComment('COSTCO GAS · PUMP 4 · TRN-a1b2c3d4')).toBe('COSTCO GAS · PUMP 4');
    expect(txIdFromComment('COSTCO GAS · PUMP 4 · TRN-a1b2c3d4')).toBe('TRN-a1b2c3d4');
  });

  it('returns a note that carries no separator unchanged', () => {
    // A hand-entered Wealthfolio activity is not a synced row and has no id to
    // strip; showing its note verbatim is right.
    expect(descriptionFromComment('Lunch with Ana')).toBe('Lunch with Ana');
  });

  it('returns an empty string for a missing note rather than throwing', () => {
    expect(descriptionFromComment(null)).toBe('');
    expect(descriptionFromComment(undefined)).toBe('');
    expect(descriptionFromComment('')).toBe('');
  });

  it('returns an empty string when the note is only an id', () => {
    // Reachable: the SimpleFin description can be blank, in which case the note
    // is written as ` · <txId>`. Callers render the category alone rather than a
    // blank merchant.
    expect(descriptionFromComment(' · TRN-a1b2c3d4')).toBe('');
  });
});

/**
 * SimpleFin issues ONE transaction id for BOTH sides of a transfer between two
 * accounts it connects. Everything the sync core keys by tx id ACROSS accounts —
 * the resolved type, the bank description, the signed amount, the row to link —
 * therefore had one leg silently overwrite the other.
 *
 * These drive the whole of `runSyncCore`, not `detectTransferPairs` in isolation,
 * because the isolated call is not evidence about the end-to-end path: it was the
 * end-to-end run that showed the savings leg being UPDATED from TRANSFER_OUT to
 * TRANSFER_IN and relabelled with the other account's description, `linkPair`
 * being handed the same row twice, and the starting-balance baseline taking the
 * wrong sign.
 */
describe('runSyncCore with ONE SimpleFin tx id in two accounts', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 1;
  });

  const DAY = 24 * 60 * 60;
  /** Recent, so the in-transit timeout (10 days) is never what decides a type. */
  const nowSec = () => Math.floor(Date.now() / 1000);
  const day = (epoch: number) => new Date(epoch * 1000).toISOString().split('T')[0];

  /** The live shape: one id, two mapped accounts, opposite signs, and the two
   *  stored legs ALREADY correctly typed and already grouped together. */
  const liveSharedIdSeed = (txId: string): FakeHostSeed => {
    const outAt = nowSec() - 3 * DAY;
    const inAt = outAt + 3600;
    return {
      accountSet: { errors: [], accounts: [
        { id: 'sfin-sav', name: '360 Performance Savings', currency: 'USD', balance: '610.65',
          'balance-date': nowSec(),
          transactions: [{ id: txId, posted: outAt, amount: '-1300.00', description: 'Online Transfer to Spend' }] },
        { id: 'sfin-spend', name: 'Spend', currency: 'USD', balance: '3475.23',
          'balance-date': nowSec(),
          transactions: [{ id: txId, posted: inAt, amount: '1300.00', description: 'Online Transfer from Savings' }] },
      ] },
      mapping: { 'sfin-sav': 'wf-sav', 'sfin-spend': 'wf-spend' },
      accountTypes: { 'wf-sav': 'CASH', 'wf-spend': 'CASH' },
      valuations: new Map([['wf-sav', 610.65], ['wf-spend', 3475.23]]),
      existing: new Map([
        ['wf-sav', [{ id: 'row-out', accountId: 'wf-sav', activityType: 'TRANSFER_OUT',
          date: day(outAt), amount: 1300, comment: `Online Transfer to Spend · ${txId}`,
          sourceGroupId: 'wf-transfer-live' }]],
        ['wf-spend', [{ id: 'row-in', accountId: 'wf-spend', activityType: 'TRANSFER_IN',
          date: day(inAt), amount: 1300, comment: `Online Transfer from Savings · ${txId}`,
          sourceGroupId: 'wf-transfer-live' }]],
      ]),
    };
  };

  // The three ids the user's live database actually holds this way.
  for (const txId of ['TRN-41fee96e', 'TRN-50be7d51', 'TRN-61654a76']) {
    it(`leaves a correctly-typed live pair (${txId}) completely untouched on a heal`, async () => {
      const { host, store, saved, links, activities } = createFakeHost(liveSharedIdSeed(txId));

      const result = await runSyncCore(host, store, { heal: true });

      // Nothing written at all: no update, no create, no delete, no relink, and
      // no re-link of a pair the rows already report as grouped. Before the fix
      // the savings leg was updated to TRANSFER_IN.
      expect(saved).toEqual([]);
      expect(links).toEqual([]);
      expect(result.errors).toEqual([]);
      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(2);

      // Each leg keeps its OWN type and its OWN bank description.
      expect(activities.get('wf-sav')).toEqual([{
        id: 'row-out', accountId: 'wf-sav', activityType: 'TRANSFER_OUT',
        date: expect.any(String), amount: 1300,
        comment: `Online Transfer to Spend · ${txId}`, sourceGroupId: 'wf-transfer-live',
      }]);
      expect(activities.get('wf-spend')).toEqual([{
        id: 'row-in', accountId: 'wf-spend', activityType: 'TRANSFER_IN',
        date: expect.any(String), amount: 1300,
        comment: `Online Transfer from Savings · ${txId}`, sourceGroupId: 'wf-transfer-live',
      }]);

      // Both accounts measured as in sync, and neither was alerted about.
      expect(await store.getAccountBalances()).toEqual({
        'sfin-sav': { balance: 610.65, currency: 'USD', date: expect.any(Number), drift: null, driftSince: null, measured: true, fetchedAt: expect.any(Number), aliveThrough: expect.any(Number) },
        'sfin-spend': { balance: 3475.23, currency: 'USD', date: expect.any(Number), drift: null, driftSince: null, measured: true, fetchedAt: expect.any(Number), aliveThrough: expect.any(Number) },
      });
      expect(result.balanceDriftAlerts).toEqual([]);
    });
  }

  it('imports a shared-id transfer as one correctly-signed leg per account', async () => {
    const outAt = nowSec() - 2 * DAY;
    const inAt = outAt + 3600;
    const TX = 'TRN-50be7d51';
    const { host, store, saved, activities } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-spend', name: 'Spend', currency: 'USD', balance: '0.00', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: outAt, amount: '-700.00', description: 'Online Transfer to Citi' }] },
        { id: 'sfin-citi', name: 'Citi Double Cash Card', currency: 'USD', balance: '0.00', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: inAt, amount: '700.00', description: 'PAYMENT THANK YOU' }] },
      ] },
      mapping: { 'sfin-spend': 'wf-spend', 'sfin-citi': 'wf-citi' },
      accountTypes: { 'wf-spend': 'CASH', 'wf-citi': 'CREDIT_CARD' },
      valuations: new Map([['wf-spend', 0], ['wf-citi', 0]]),
    });

    await runSyncCore(host, store, {});

    const creates = saved.flatMap((r) => r.creates ?? []);
    // One leg per account, each with its OWN type and its OWN description.
    expect(creates.map((c) => [c.accountId, c.activityType, c.comment])).toEqual([
      ['wf-spend', 'TRANSFER_OUT', `Online Transfer to Citi · ${TX}`],
      ['wf-citi', 'TRANSFER_IN', `PAYMENT THANK YOU · ${TX}`],
    ]);
    // …and no create landed in the wrong account.
    for (const [wfId, rows] of activities) {
      expect(rows.filter((r) => (r.comment ?? '').endsWith(TX)).length,
        `one synced row expected in ${wfId}`).toBe(1);
    }
  });

  it('feeds each account its OWN sign into the starting-balance baseline', async () => {
    // `signedByTxId` was shared across accounts, so the OUT account's baseline was
    // computed from the IN account's +700: a $1,400 error on one transfer.
    const outAt = nowSec() - 2 * DAY;
    const TX = 'TRN-61654a76';
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-spend', name: 'Spend', currency: 'USD', balance: '0.00', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: outAt, amount: '-700.00', description: 'Online Transfer to Citi' }] },
        { id: 'sfin-citi', name: 'Citi', currency: 'USD', balance: '0.00', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: outAt + 3600, amount: '700.00', description: 'PAYMENT THANK YOU' }] },
      ] },
      mapping: { 'sfin-spend': 'wf-spend', 'sfin-citi': 'wf-citi' },
      accountTypes: { 'wf-spend': 'CASH', 'wf-citi': 'CREDIT_CARD' },
      valuations: new Map([['wf-spend', 0], ['wf-citi', 0]]),
    });

    await runSyncCore(host, store, {});

    // target − windowDelta − currentValuation, per account:
    //   Spend: 0 − (−700) − 0 = +700 → DEPOSIT
    //   Citi:  0 − (+700) − 0 = −700 → WITHDRAWAL
    //
    // The card side went WITHDRAWAL → TRANSFER_OUT (v1.51, to stay out of
    // spending) → WITHDRAWAL again (v1.55): Wealthfolio 3.8 refuses TRANSFER_OUT
    // on a card, so the "neutral" shape never landed at all. Every outflow a
    // card accepts is spending; see neutralAdjustmentFields.
    const baselines = imported.flat().filter((r) => r.comment.startsWith('Starting balance · '));
    expect(baselines.map((r) => [r.accountId, r.activityType, r.amount])).toEqual([
      ['wf-spend', 'CREDIT', 700],
      ['wf-citi', 'WITHDRAWAL', 700],
    ]);
  });

  it('measures drift per account with each leg\'s own sign', async () => {
    // A heal subtracts what it creates from the valuation, using signedByTxId. With
    // the sign shared across accounts the savings account read $2,600 out — enough
    // to trip the drift alert and, with aggressive auto-heal, be written in.
    const outAt = nowSec() - 2 * DAY;
    const TX = 'TRN-41fee96e';
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-sav', name: 'Savings', currency: 'USD', balance: '610.65', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: outAt, amount: '-1300.00', description: 'Online Transfer to Spend' }] },
        { id: 'sfin-spend', name: 'Spend', currency: 'USD', balance: '3475.23', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: outAt + 3600, amount: '1300.00', description: 'Online Transfer from Savings' }] },
      ] },
      mapping: { 'sfin-sav': 'wf-sav', 'sfin-spend': 'wf-spend' },
      accountTypes: { 'wf-sav': 'CASH', 'wf-spend': 'CASH' },
      // Valuations chosen so BOTH accounts are exactly in sync once this run's
      // own creates are accounted for: 610.65 − (V − 1300) = 0 and
      // 3475.23 − (V + 1300) = 0.
      valuations: new Map([['wf-sav', 1910.65], ['wf-spend', 2175.23]]),
    });

    const result = await runSyncCore(host, store, { heal: true });

    // `measured: true` is asserted, not tolerated: both accounts were genuinely
    // comparable here, and "verified in sync" is now a different claim from
    // "nothing to report".
    expect(await store.getAccountBalances()).toEqual({
      'sfin-sav': { balance: 610.65, currency: 'USD', date: expect.any(Number), drift: null, driftSince: null, measured: true, fetchedAt: expect.any(Number), aliveThrough: expect.any(Number) },
      'sfin-spend': { balance: 3475.23, currency: 'USD', date: expect.any(Number), drift: null, driftSince: null, measured: true, fetchedAt: expect.any(Number), aliveThrough: expect.any(Number) },
    });
    expect(result.balanceDriftAlerts).toEqual([]);
  });

  it('hands linkPair two DIFFERENT rows, and leaves one row per account', async () => {
    // The failure this pins is the expensive one: `linkRowByTxId` resolved both
    // legs of a shared-id pair to the SAME row, so `linkPair` got [leg, leg] and a
    // delete-and-re-create host removed one row and created TWO in one account —
    // manufacturing the duplicate the prune sweep exists to remove — while the
    // other account's leg was never touched.
    //
    // The fake's own linkPair only stamps a gid, which is why no existing test
    // notices; this one swaps in the real `linkPairByRecreate` over the fake's
    // saveMany, which is what both production hosts do.
    const outAt = nowSec() - 2 * DAY;
    const TX = 'TRN-50be7d51';
    const fake = createFakeHost({
      accountSet: { errors: [], accounts: [
        { id: 'sfin-spend', name: 'Spend', currency: 'USD', balance: '0.00', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: outAt, amount: '-700.00', description: 'Online Transfer to Citi' }] },
        { id: 'sfin-citi', name: 'Citi', currency: 'USD', balance: '0.00', 'balance-date': nowSec(),
          transactions: [{ id: TX, posted: outAt + 3600, amount: '700.00', description: 'PAYMENT THANK YOU' }] },
      ] },
      mapping: { 'sfin-spend': 'wf-spend', 'sfin-citi': 'wf-citi' },
      accountTypes: { 'wf-spend': 'CASH', 'wf-citi': 'CREDIT_CARD' },
      valuations: new Map([['wf-spend', 0], ['wf-citi', 0]]),
    });
    const links: Array<[LinkLeg, LinkLeg]> = [];
    const host: SyncHost = {
      ...fake.host,
      async linkPair(legs) {
        links.push(legs);
        return linkPairByRecreate((req) => fake.host.saveMany(req), legs);
      },
    };

    const result = await runSyncCore(host, store2(fake), { heal: true });

    expect(result.errors).toEqual([]);
    expect(links).toHaveLength(1);
    const [a, b] = links[0];
    expect(a.wfId).not.toBe(b.wfId);
    expect(new Set([a.accountId, b.accountId])).toEqual(new Set(['wf-spend', 'wf-citi']));
    expect(new Set([a.activityType, b.activityType]))
      .toEqual(new Set(['TRANSFER_OUT', 'TRANSFER_IN']));
    // Each leg re-created in its OWN account, with its OWN description, exactly once.
    const legRows = [...fake.activities].map(([wfId, rows]) =>
      [wfId, rows.filter((r) => (r.comment ?? '').endsWith(TX))] as const);
    for (const [wfId, rows] of legRows) {
      expect(rows.length, `one leg expected in ${wfId}`).toBe(1);
    }
    expect(legRows.map(([wfId, rows]) => [wfId, rows[0].activityType, rows[0].comment])).toEqual([
      ['wf-spend', 'TRANSFER_OUT', `Online Transfer to Citi · ${TX}`],
      ['wf-citi', 'TRANSFER_IN', `PAYMENT THANK YOU · ${TX}`],
    ]);
    // Both legs really landed in ONE group, which is what makes them an internal
    // transfer rather than two unrelated rows.
    const gids = legRows.map(([, rows]) => rows[0].sourceGroupId);
    expect(gids[0]).toBeTruthy();
    expect(gids[0]).toBe(gids[1]);
  });

  /** The fake's store, unchanged — a named helper only so the host override above
   *  reads as the one thing that differs from a plain `createFakeHost` run. */
  function store2(fake: ReturnType<typeof createFakeHost>) {
    return fake.store;
  }
});

describe('runSyncCore + Amazon order categories', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  /** A feed with one Amazon charge, dated near the ledger fixture's email. */
  const amazonSeed = (
    amazonLedger: FakeHostSeed['amazonLedger'],
    description = 'AMAZON.COM*MB3T81',
    amount = '-21.18',
  ): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
      'balance-date': Date.parse('2026-08-06T00:00:00Z') / 1000,
      transactions: [{
        id: 'tx-amz', posted: Date.parse('2026-08-06T00:00:00Z') / 1000,
        amount, description,
      }],
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    amazonLedger,
  });

  const ledgerFixture = () => ({
    '113-0728509-1925031|shipped|2118': {
      orderId: '113-0728509-1925031', kind: 'shipped' as const, totalCents: 2118,
      itemCount: 1, labels: ['Lawn & Garden'], emailDate: '2026-08-04',
    },
  });

  it('folds the order category into the comment of the row it creates', async () => {
    const { host, store, saved } = createFakeHost(amazonSeed(ledgerFixture()));
    const result = await runSyncCore(host, store, {});
    expect(result.imported).toBe(1);
    expect(saved[0].creates![0].comment).toBe(
      'AMAZON.COM*MB3T81 · Amazon: Lawn & Garden · tx-amz',
    );
    // The tx-id suffix is still the LAST field: txIdFromComment reads it and
    // every reconciliation match depends on that.
    expect(txIdFromComment(saved[0].creates![0].comment)).toBe('tx-amz');
    // And the human half still renders, enrichment included.
    expect(descriptionFromComment(saved[0].creates![0].comment))
      .toBe('AMAZON.COM*MB3T81 · Amazon: Lawn & Garden');
  });

  it('marks the order consumed so a later charge cannot reuse it', async () => {
    const { host, store, amazon } = createFakeHost(amazonSeed(ledgerFixture()));
    await runSyncCore(host, store, {});
    expect(amazon()['113-0728509-1925031|shipped|2118'].consumedBy)
      .toBe(accountTxKey('sfin-1', 'tx-amz'));
  });

  it('leaves the comment alone when no order matches the amount', async () => {
    const { host, store, saved } = createFakeHost(
      amazonSeed(ledgerFixture(), 'AMAZON.COM*MB3T81', '-99.99'),
    );
    await runSyncCore(host, store, {});
    expect(saved[0].creates![0].comment).toBe('AMAZON.COM*MB3T81 · tx-amz');
  });

  it('leaves a non-Amazon merchant alone even at an identical amount', async () => {
    const { host, store, saved } = createFakeHost(
      amazonSeed(ledgerFixture(), 'WHOLEFOODS #10251'),
    );
    await runSyncCore(host, store, {});
    expect(saved[0].creates![0].comment).toBe('WHOLEFOODS #10251 · tx-amz');
  });

  it('adds the order category to a charge imported before its email was read', async () => {
    // The gap behind the 2026-10 outage: reconciliation never compares notes,
    // so a row that existed before its order email parsed kept the bare bank
    // text forever, and no category ever reached it.
    const { host, store, saved } = createFakeHost({
      ...amazonSeed(ledgerFixture()),
      existing: new Map([['wf-a', [{
        id: 'act-amz', accountId: 'wf-a', activityType: 'WITHDRAWAL', date: '2026-08-06',
        amount: 21.18, comment: 'AMAZON.COM*MB3T81 · tx-amz', sourceGroupId: null,
      }]]]),
    });
    await runSyncCore(host, store, {});
    const updates = saved.flatMap((s) => s.updates ?? []).filter((u) => u.id === 'act-amz');
    expect(updates).toEqual([expect.objectContaining({
      comment: 'AMAZON.COM*MB3T81 · Amazon: Lawn & Garden · tx-amz',
      activityType: 'WITHDRAWAL', activityDate: '2026-08-06T12:00:00Z', amount: 21.18,
    })]);
  });

  it('does nothing at all when the ledger is empty', async () => {
    // The off-switch for every user who never set up mail forwarding: no flag and
    // no config, just an empty ledger.
    const { host, store, saved } = createFakeHost(amazonSeed({}));
    await runSyncCore(host, store, {});
    expect(saved[0].creates![0].comment).toBe('AMAZON.COM*MB3T81 · tx-amz');
  });
});

describe('Amazon order emails never become transactions', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  /**
   * The structural guarantee behind this whole feature.
   *
   * The email arrives BEFORE the charge — Amazon bills on shipment, SimpleFin sees
   * the charge a day or two later — so for a while the ledger holds an order the
   * bank has never mentioned. That order must contribute nothing: no activity, no
   * amount, no balance movement. Enrichment only ever edits the `comment` STRING of
   * a row SimpleFin itself reported, so there is no code path from a ledger record
   * to a created row. This test is what keeps that true.
   */
  it('imports nothing from a ledger full of orders when the feed is empty', async () => {
    const { host, store, saved, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
        'balance-date': Date.parse('2026-08-06T00:00:00Z') / 1000,
        transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      amazonLedger: {
        '113-0728509-1925031|shipped|2118': {
          orderId: '113-0728509-1925031', kind: 'shipped', totalCents: 2118,
          itemCount: 1, labels: ['Lawn & Garden'], emailDate: '2026-08-04',
        },
        '222-2222222-2222222|ordered|9999': {
          orderId: '222-2222222-2222222', kind: 'ordered', totalCents: 9999,
          itemCount: 3, labels: ['Electronics'], emailDate: '2026-08-05',
        },
      },
    });

    const result = await runSyncCore(host, store, {});

    expect(result.imported).toBe(0);
    expect(saved.flatMap((s) => s.creates ?? [])).toEqual([]);
    expect(imported.flat()).toEqual([]);
  });

  it('does not change the amount of the row it categorizes', async () => {
    // The other half of the same guarantee: matching edits text, never money. If
    // enrichment could touch `amount` or `fee` it would move a balance and the
    // drift detector would start chasing its own tail.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
        'balance-date': Date.parse('2026-08-06T00:00:00Z') / 1000,
        transactions: [{
          id: 'tx-amz', posted: Date.parse('2026-08-06T00:00:00Z') / 1000,
          amount: '-21.18', description: 'AMAZON.COM*MB3T81',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      amazonLedger: {
        '113-0728509-1925031|shipped|2118': {
          orderId: '113-0728509-1925031', kind: 'shipped', totalCents: 2118,
          itemCount: 1, labels: ['Lawn & Garden'], emailDate: '2026-08-04',
        },
      },
    });

    await runSyncCore(host, store, {});

    const creates = saved.flatMap((s) => s.creates ?? []);
    // Exactly one row for one charge — the order did not add a second.
    expect(creates).toHaveLength(1);
    expect(creates[0].amount).toBe(21.18);
    expect(creates[0].fee ?? 0).toBe(0);
    expect(creates[0].activityType).toBe('WITHDRAWAL');
  });

  it('one charge for two orders of the same amount stays one charge, uncategorized', async () => {
    // Two orders, one bank charge that could be either. It gets imported once,
    // with no category — never twice, and never with a guessed one.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
        'balance-date': Date.parse('2026-08-06T00:00:00Z') / 1000,
        transactions: [{
          id: 'tx-amz', posted: Date.parse('2026-08-06T00:00:00Z') / 1000,
          amount: '-21.18', description: 'AMAZON.COM*MB3T81',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      amazonLedger: {
        '111-1111111-1111111|shipped|2118': {
          orderId: '111-1111111-1111111', kind: 'shipped', totalCents: 2118,
          itemCount: 1, labels: ['Electronics'], emailDate: '2026-08-04',
        },
        '222-2222222-2222222|shipped|2118': {
          orderId: '222-2222222-2222222', kind: 'shipped', totalCents: 2118,
          itemCount: 1, labels: ['Groceries'], emailDate: '2026-08-05',
        },
      },
    });

    const result = await runSyncCore(host, store, {});

    expect(result.imported).toBe(1);
    const creates = saved.flatMap((s) => s.creates ?? []);
    expect(creates).toHaveLength(1);
    expect(creates[0].comment).toBe('AMAZON.COM*MB3T81 · tx-amz');
  });
});

describe('runSyncCore save failures', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  const twoTxSeed = (hook: FakeHostSeed['saveManyHook']): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
      'balance-date': 1700000000,
      transactions: [
        { id: 'tx-dup', posted: 1700000000, amount: '-12.50', description: 'Coffee' },
        { id: 'tx-ok', posted: 1700000000, amount: '-5.00', description: 'Tea' },
      ],
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    saveManyHook: hook,
  });

  it('reports a create the host refused, so a real transaction cannot vanish', async () => {
    // 2026-06-26: a genuine $1,300 withdrawal was refused as a duplicate of its
    // same-amount sibling from the 25th. The account was wrong by that amount
    // for six weeks, because the refusal was logged at debug and never
    // surfaced. The plan only ever proposes a create for a tx id NO stored row
    // carries, so every refusal here is Wealthfolio's own hash talking.
    const { host, store } = createFakeHost(twoTxSeed((req) => {
      // Bulk fails, then the row-by-row retry refuses only the "duplicate".
      if ((req.creates ?? []).length > 1) throw new Error('bulk refused');
      const c = (req.creates ?? [])[0];
      if (c && String(c.comment).includes('tx-dup')) {
        throw new Error('A matching activity already exists');
      }
    }));

    const result = await runSyncCore(host, store, {});

    expect(result.refusedCreates).toHaveLength(1);
    expect(result.refusedCreates[0]).toMatchObject({ txId: 'tx-dup', amountCents: 1250 });
    // The good row still imported: one refusal never costs the batch.
    expect(result.imported).toBe(1);
  });

  it('reports nothing when every create landed', async () => {
    const { host, store } = createFakeHost(twoTxSeed(undefined));
    const result = await runSyncCore(host, store, {});
    expect(result.refusedCreates).toEqual([]);
  });

  it('falls back row-by-row when the bulk save THROWS, not just when it reports errors', async () => {
    // The addon's SDK adapter lets `ctx.api.activities.saveMany` throw; the
    // companion's REST adapter returns `{errors}`. The fallback only handled the
    // second shape, so on the addon path the very first call threw, escaped to the
    // per-account catch, and discarded the WHOLE batch — reported as one red
    // "Account … failed" line while every good row in it was silently lost.
    let calls = 0;
    const { host, store, saved } = createFakeHost(twoTxSeed((req) => {
      calls += 1;
      // Only the multi-row bulk attempt throws; single-row retries succeed.
      if ((req.creates ?? []).length > 1) throw new Error('Activity error: Invalid data: Boom');
    }));

    const result = await runSyncCore(host, store, {});

    // Both rows land via the row-by-row pass.
    expect(result.imported).toBe(2);
    expect(saved.length).toBeGreaterThan(1);
    expect(calls).toBeGreaterThan(1);
    expect(result.errors.filter((e) => /failed/i.test(e))).toEqual([]);
  });

  it('treats a duplicate refusal as already-present, not as an error', async () => {
    // "A matching activity already exists" means the row IS there, which is the
    // desired end state. Reporting it as a failure sent the user hunting for lost
    // data that was never lost — and buries any refusal that IS a real problem.
    const { host, store } = createFakeHost(twoTxSeed((req) => {
      if ((req.creates ?? []).length > 1) throw new Error('bulk refused');
      const c = (req.creates ?? [])[0];
      if (c && String(c.comment).includes('tx-dup')) {
        throw new Error('Activity error: Invalid data: Duplicate activity detected. A matching activity already exists.');
      }
    }));

    const result = await runSyncCore(host, store, {});

    expect(result.errors).toEqual([]);
    // The non-duplicate row still imported.
    expect(result.imported).toBe(1);
  });

  it('still reports a refusal that is NOT a duplicate', async () => {
    const { host, store } = createFakeHost(twoTxSeed((req) => {
      if ((req.creates ?? []).length > 1) throw new Error('bulk refused');
      const c = (req.creates ?? [])[0];
      if (c && String(c.comment).includes('tx-dup')) {
        throw new Error('Activity error: Invalid data: currency mismatch');
      }
    }));

    const result = await runSyncCore(host, store, {});

    expect(result.errors.some((e) => /currency mismatch/.test(e))).toBe(true);
    expect(result.imported).toBe(1);
  });
});

describe('runSyncCore drift when a planned create does not land', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  /**
   * The live failure. An auto-heal run planned one $1,300 create; Wealthfolio refused
   * it as a duplicate (a re-authorised bank had re-issued the same transaction under
   * a new id); it never landed. But `windowDelta` is computed from `plan.creates` —
   * what the sync INTENDS to write — so the drift math had already subtracted it, and
   * reported a $1,300 gap on an account whose ledger matched the bank to the penny:
   *
   *   sfBalance: 3014.78, wfValuation: 3014.78, windowDelta: -1300 → drift 1300
   */
  const healSeed = (): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: '360 Savings', currency: 'USD', balance: '3014.78',
      'balance-date': 1700000000,
      transactions: [
        { id: 'tx-reissued', posted: 1700000000, amount: '-1300.00', description: 'PNC BANK' },
      ],
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    // Wealthfolio's valuation ALREADY includes the refused row.
    valuations: new Map([['wf-a', 3014.78]]),
    autoHeal: true,
    driftAlertThreshold: 100,
    // A baseline already exists, so the run does not import one of its own — which
    // would land in `imported` and obscure the point.
    existing: new Map([['wf-a', [{
      id: 'sb', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2020-01-01',
      amount: 100, comment: 'Starting balance · sfin-1', sourceGroupId: null,
    }]]]),
    saveManyHook: (req) => {
      if ((req.creates ?? []).some((c) => String(c.comment).includes('tx-reissued'))) {
        throw new Error('Duplicate activity detected. A matching activity already exists.');
      }
    },
  });

  it('does not report drift for a create the host refused', async () => {
    const { host, store } = createFakeHost(healSeed());
    const result = await runSyncCore(host, store, {});

    expect(result.imported).toBe(0);
    // Not 1300. The row never landed, so the valuation is already final and the
    // subtraction was pure fiction.
    expect(result.balanceDriftAlerts).toEqual([]);
    const balances = await store.getAccountBalances();
    expect((balances['sfin-1'] as { drift: number | null }).drift).toBeNull();
  });

  it('still reports drift on a heal whose creates all land', async () => {
    // The heal path exists so an import and a drift measurement can happen in one
    // run; this must keep working, or the fix above is just a feature removal.
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: '360 Savings', currency: 'USD', balance: '1000.00',
        'balance-date': 1700000000,
        transactions: [
          { id: 'tx-new', posted: 1700000000, amount: '-100.00', description: 'PNC BANK' },
        ],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      // Pre-import valuation 1600; after the -100 create it becomes 1500, so the
      // bank's 1000 leaves a real 500 gap.
      valuations: new Map([['wf-a', 1600]]),
      autoHeal: true,
      driftAlertThreshold: 100,
      // A baseline already exists, so the run does not also import one — which
      // would otherwise show up in `imported` and confuse what is being asserted.
      existing: new Map([['wf-a', [{
        id: 'sb', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2020-01-01',
        amount: 100, comment: 'Starting balance · sfin-1', sourceGroupId: null,
      }]]]),
    });
    const result = await runSyncCore(host, store, {});

    expect(result.imported).toBe(1);
    const balances = await store.getAccountBalances();
    expect((balances['sfin-1'] as { drift: number | null }).drift).toBe(-500);
  });

  it('nets only LANDED creates out of the starting balance', async () => {
    // adjustStartingBalanceForOlderRows rewrites the baseline, so feeding it a
    // create that was refused moves real money for a row that does not exist. It
    // was previously shielded by the duplicate error that suppression removed.
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: '360 Savings', currency: 'USD', balance: '500.00',
        'balance-date': 1700000000,
        transactions: [
          // Dated well before the baseline, so it is a netting candidate.
          { id: 'tx-old-refused', posted: Date.parse('2020-01-05T00:00:00Z') / 1000,
            amount: '-250.00', description: 'OLD PNC' },
        ],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      valuations: new Map([['wf-a', 500]]),
      existing: new Map([['wf-a', [{
        id: 'sb', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2020-06-01',
        amount: 500, comment: 'Starting balance · sfin-1', sourceGroupId: null,
      }]]]),
      saveManyHook: (req) => {
        if ((req.creates ?? []).some((c) => String(c.comment).includes('tx-old-refused'))) {
          throw new Error('Duplicate activity detected. A matching activity already exists.');
        }
      },
    });

    await runSyncCore(host, store, {});

    // No baseline rewrite for a row that never landed.
    const adjustments = imported.flat().filter((r) => /Starting balance|Balance adjustment/.test(r.comment ?? ''));
    expect(adjustments).toEqual([]);
  });
});

describe('runSyncCore reports whether drift was actually measured', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  const base = (over: Partial<FakeHostSeed> = {}): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '1000.00',
      'balance-date': 1700000000, transactions: [],
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    valuations: new Map([['wf-a', 1000]]),
    existing: new Map([['wf-a', [{
      id: 'sb', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2020-01-01',
      amount: 1000, comment: 'Starting balance · sfin-1', sourceGroupId: null,
    }]]]),
    ...over,
  });

  const snapshot = async (store: Awaited<ReturnType<typeof createFakeHost>>['store']) =>
    (await store.getAccountBalances())['sfin-1'] as { drift: number | null; measured?: boolean };

  it('marks a genuinely in-sync account measured', async () => {
    // `drift: null` alone cannot say "verified". It is also what "could not check"
    // looks like, and the account list showed both as a green "in sync" chip — which
    // is how two phantom drift episodes got mistaken for verified balances.
    const { host, store } = createFakeHost(base());
    await runSyncCore(host, store, {});
    const snap = await snapshot(store);
    expect(snap.drift).toBeNull();
    expect(snap.measured).toBe(true);
  });

  it('marks an account unmeasured when a pending row makes it incomparable', async () => {
    // Pending rows sit in Wealthfolio's valuation but not in SimpleFin's posted
    // balance, so the two are not comparable. Nothing was proved.
    const { host, store } = createFakeHost(base({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '1000.00',
        'balance-date': 1700000000,
        transactions: [{
          id: 'tx-p', posted: 1700000000, amount: '-5.00',
          description: 'PENDING THING', pending: true,
        }],
      }] },
    }));
    await runSyncCore(host, store, {});
    expect((await snapshot(store)).measured).toBe(false);
  });

  it('marks an account unmeasured when a planned create did not land', async () => {
    // The live case: the figure was computed, then invalidated because the create it
    // assumed never happened. It must not read as verified.
    const { host, store } = createFakeHost(base({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Savings', currency: 'USD', balance: '1000.00',
        'balance-date': 1700000000,
        transactions: [{ id: 'tx-dup', posted: 1700000000, amount: '-300.00', description: 'PNC' }],
      }] },
      autoHeal: true,
      saveManyHook: (req) => {
        if ((req.creates ?? []).some((c) => String(c.comment).includes('tx-dup'))) {
          throw new Error('Duplicate activity detected. A matching activity already exists.');
        }
      },
    }));
    await runSyncCore(host, store, {});
    const snap = await snapshot(store);
    expect(snap.drift).toBeNull();
    expect(snap.measured).toBe(false);
  });
});

describe('runSyncCore persists the last run import count', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  const seed = (transactions: any[]): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
      'balance-date': 1700000000, transactions,
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    existing: new Map([['wf-a', [{
      id: 'sb', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2020-01-01',
      amount: 100, comment: 'Starting balance · sfin-1', sourceGroupId: null,
    }]]]),
  });

  it('stores the count, so the page can show it after a reload', async () => {
    // The Sync page held this in React state only, set when the user clicked Sync
    // Now. So it read "—" after every reload, and permanently for anyone whose
    // syncing is done by the companion — which the tile's own label ("Imported last
    // run") flatly contradicts.
    const { host, store } = createFakeHost(seed([
      { id: 'tx-1', posted: 1700000000, amount: '-12.50', description: 'Coffee' },
      { id: 'tx-2', posted: 1700000000, amount: '-5.00', description: 'Tea' },
    ]));
    const result = await runSyncCore(host, store, {});
    expect(result.imported).toBe(2);
    expect(await store.getLastSyncImported()).toBe(2);
  });

  it('records a genuine zero rather than leaving the old number', async () => {
    // "Nothing to import" is information. Keeping the previous run's count would
    // report activity that did not happen.
    const { host, store } = createFakeHost(seed([
      { id: 'tx-1', posted: 1700000000, amount: '-12.50', description: 'Coffee' },
    ]));
    await runSyncCore(host, store, {});
    expect(await store.getLastSyncImported()).toBe(1);

    const again = createFakeHost({ ...seed([]), });
    await runSyncCore(again.host, again.store, {});
    expect(await again.store.getLastSyncImported()).toBe(0);
  });

  it('does not overwrite the count on an interval skip', async () => {
    // An interval skip is not a run. It returns before anything is measured, so the
    // last real run's figure has to survive it.
    const { host, store } = createFakeHost(seed([
      { id: 'tx-1', posted: 1700000000, amount: '-12.50', description: 'Coffee' },
    ]));
    await runSyncCore(host, store, {});
    expect(await store.getLastSyncImported()).toBe(1);

    const skipped = await runSyncCore(host, store, {});
    expect(skipped.errors).toEqual([INTERVAL_SKIP_MESSAGE]);
    expect(await store.getLastSyncImported()).toBe(1);
  });
});

describe('runSyncCore reports SimpleFin accounts nothing is mapped to', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  /** One mapped account and one the user has never mapped — the shape of
   *  linking a new bank at SimpleFin (Robinhood Gold, 2026-08-13) without
   *  touching the addon. */
  const seedWithUnmapped = (extra: Partial<any> = {}): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [
      {
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
        'balance-date': 1700000000, transactions: [],
      },
      {
        id: 'sfin-new', name: 'Robinhood Gold Card', currency: 'USD', balance: '-25.00',
        'balance-date': 1700000000,
        transactions: [
          { id: 'tx-new', posted: 1700000000, amount: '-25.00', description: 'COFFEE' },
        ],
        ...extra,
      },
    ] },
    mapping: { 'sfin-1': 'wf-a' },
    existing: new Map([['wf-a', [{
      id: 'sb', accountId: 'wf-a', activityType: 'DEPOSIT', date: '2020-01-01',
      amount: 100, comment: 'Starting balance · sfin-1', sourceGroupId: null,
    }]]]),
  });

  it('names the unmapped account instead of skipping it silently', async () => {
    // The silent `continue` this covers made a newly-linked bank sync
    // "successfully" while none of its transactions ever appeared, with
    // nothing anywhere explaining why.
    const { host, store } = createFakeHost(seedWithUnmapped());
    const result = await runSyncCore(host, store, {});

    expect(result.unmappedAccounts).toEqual([
      { sfinAccountId: 'sfin-new', accountName: 'Robinhood Gold Card' },
    ]);
    // Reported, NOT imported: mapping is still the only thing that authorises
    // writing another account's transactions into Wealthfolio.
    expect(result.imported).toBe(0);
    expect(result.errors).toEqual([]);
  });

  it('carries the institution name when SimpleFin supplies one', async () => {
    const { host, store } = createFakeHost(
      seedWithUnmapped({ org: { name: 'Robinhood', domain: 'robinhood.com' } }),
    );
    const result = await runSyncCore(host, store, {});
    expect(result.unmappedAccounts![0].orgName).toBe('Robinhood');
  });

  it('omits orgName when the org carries no name', async () => {
    // The protocol allows an org with only a domain/url. Emitting
    // `orgName: undefined` would render as an empty parenthetical downstream.
    const { host, store } = createFakeHost(
      seedWithUnmapped({ org: { domain: 'robinhood.com' } }),
    );
    const result = await runSyncCore(host, store, {});
    expect(result.unmappedAccounts![0]).not.toHaveProperty('orgName');
  });

  it('leaves out accounts the user has chosen not to sync', async () => {
    // Being unmapped is not always a mistake. Filtering here rather than in
    // each consumer silences the Overview banner AND the companion's Telegram
    // notice from one place — they cannot disagree about what is ignored.
    const { host, store } = createFakeHost(seedWithUnmapped());
    (store as any).getIgnoredAccounts = async () => ['sfin-new'];

    const result = await runSyncCore(host, store, {});
    expect(result.unmappedAccounts).toEqual([]);
    // Ignored means "stop reminding me", never "import it": still unmapped, so
    // still not imported.
    expect(result.imported).toBe(0);
  });

  it('still reports an unmapped account that is not on the ignore list', async () => {
    const { host, store } = createFakeHost(seedWithUnmapped());
    (store as any).getIgnoredAccounts = async () => ['sfin-something-else'];
    const result = await runSyncCore(host, store, {});
    expect(result.unmappedAccounts!.map((a) => a.sfinAccountId)).toEqual(['sfin-new']);
  });

  it('reports null — not an empty list — for a run that never read the feed', async () => {
    // `[]` would claim "the feed was read and everything is mapped". The
    // companion's once-only notice ledger keys off that distinction: fed `[]`
    // it clears the ledger, so an interval-skipped startup sync (this
    // container is restarted by hand often) would re-announce the same
    // account on the next real run, forever.
    const { host, store } = createFakeHost(seedWithUnmapped());
    await runSyncCore(host, store, {});

    const skipped = await runSyncCore(host, store, {});
    expect(skipped.errors).toEqual([INTERVAL_SKIP_MESSAGE]);
    expect(skipped.unmappedAccounts).toBeNull();
  });

  it('is empty when every account in the feed is mapped', async () => {
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100.00',
        'balance-date': 1700000000, transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      existing: new Map([['wf-a', []]]),
    });
    const result = await runSyncCore(host, store, {});
    expect(result.unmappedAccounts).toEqual([]);
  });
});

describe('runSyncCore carries a rule-assigned subtype', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 3;
  });

  /** The date the feed derives for the fixture transaction below. Computed, not
   *  hard-coded, so a seeded existing row lines up with the feed in every
   *  timezone — a mismatch here would plan an update for the wrong reason and
   *  make the no-churn test pass or fail by accident. */
  const TX_DATE = new Date(1700000000 * 1000).toISOString().split('T')[0];

  /** One CASH account holding a single Venmo payback, plus the rule that types it
   *  CREDIT + REIMBURSEMENT — the case the whole feature exists for: upstream
   *  books a CASH CREDIT with a refund subtype against spending, while a bare
   *  CREDIT is Ignored and a DEPOSIT would be income. */
  const paybackSeed = (): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
      transactions: [{
        id: 'tx-venmo', posted: 1700000000, amount: '42.00', description: 'VENMO CASHOUT',
      }],
    }] },
    mapping: { 'sfin-1': 'wf-a' },
    accountTypes: { 'wf-a': 'CASH' },
    mappingRules: [{
      pattern: 'VENMO', matchType: 'contains', activityType: 'CREDIT', subtype: 'REIMBURSEMENT',
    }],
  });

  it('sends the rule subtype on the create', async () => {
    const { host, store, saved } = createFakeHost(paybackSeed());
    const result = await runSyncCore(host, store, {});
    expect(result.imported).toBe(1);
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('CREDIT');
    expect(create.subtype).toBe('REIMBURSEMENT');
  });

  it('omits the subtype KEY entirely on a row no rule subtyped', async () => {
    // Not `''`: the field is patch-shaped, so an explicit empty string CLEARS
    // whatever subtype Wealthfolio (or the user) set for its own reasons, on
    // every sync, forever. Absent means "no opinion".
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-1', posted: 1700000000, amount: '-12.50', description: 'Coffee',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, {});
    const create = saved[0].creates![0];
    expect(Object.prototype.hasOwnProperty.call(create, 'subtype')).toBe(false);
  });

  it('leaves an already-subtyped row alone (the stored subtype reaches ExistingRow)', async () => {
    // The no-churn test for this field, and the only one that pins BOTH halves of
    // the comparison: `changed()` measures the feed's subtype against the stored
    // one, so if either side is dropped the row differs on every sync and gets
    // rewritten forever.
    const { host, store, saved } = createFakeHost({
      ...paybackSeed(),
      existing: new Map([['wf-a', [{
        id: 'wf-row-1', accountId: 'wf-a', activityType: 'CREDIT', date: TX_DATE,
        amount: 42, comment: 'VENMO CASHOUT · tx-venmo', sourceGroupId: null,
        subtype: 'REIMBURSEMENT',
      }]]]),
    });
    const result = await runSyncCore(host, store, {});
    expect(saved).toEqual([]);
    expect(result.imported).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it('updates a row in place when the rule newly assigns a subtype', async () => {
    // The retro-fit path: the row was imported before the rule existed, so the
    // host reports no subtype. Nothing else about it moved, which is why the
    // subtype has to be part of `changed()` for this update to be planned at all.
    const { host, store, saved, activities } = createFakeHost({
      ...paybackSeed(),
      existing: new Map([['wf-a', [{
        id: 'wf-row-1', accountId: 'wf-a', activityType: 'CREDIT', date: TX_DATE,
        amount: 42, comment: 'VENMO CASHOUT · tx-venmo', sourceGroupId: null,
        subtype: null,
      }]]]),
    });
    await runSyncCore(host, store, {});
    const update = saved.flatMap((s) => s.updates ?? []).find((u) => u.id === 'wf-row-1');
    expect(update).toBeTruthy();
    expect(update!.subtype).toBe('REIMBURSEMENT');
    expect(update!.activityType).toBe('CREDIT');
    // In place — the row keeps its id, and its user-assigned category with it.
    expect(activities.get('wf-a')).toHaveLength(1);
    expect(saved.flatMap((s) => s.creates ?? [])).toEqual([]);
  });

  it('never puts a subtype on a balance-adjustment plug, however broadly a rule matches', async () => {
    // The plug is spending-neutral precisely BECAUSE it is a bare CREDIT: give it
    // a refund subtype and upstream books it against spending, so the row that
    // exists only to reconcile a balance starts moving the Spending page. The plug
    // is built by importAdjustmentActivity, which never consults the rules — this
    // pins that, with a regex rule that matches every possible description.
    const { host, store, imported } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'C', currency: 'USD', balance: '100.00', 'balance-date': 1,
        transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      valuations: new Map([['wf-a', 0]]),
      autoHeal: true,
      autoAdjust: true,
      mappingRules: [{
        pattern: '.*', matchType: 'regex', activityType: 'CREDIT', subtype: 'REIMBURSEMENT',
      }],
    });
    await runSyncCore(host, store, { heal: true });
    const plug = imported.flat().find((r) => r.comment.startsWith('Balance adjustment'))!;
    expect(plug).toBeTruthy();
    expect(plug.activityType).toBe('CREDIT');
    expect(Object.prototype.hasOwnProperty.call(plug, 'subtype')).toBe(false);
  });

  it('does not re-update an already-subtyped row on a second sync over an unchanged feed', async () => {
    // The regression net for a churn path the unit-level reconcile.test.ts
    // cannot see: it goes through the REAL saveMany -> listActivities round
    // trip via the fake host, not a hand-seeded `existing` row. Sync 1 creates
    // the row WITH a subtype; if the host "forgets" it on read-back (as
    // fake-host.ts's toHostActivity used to), sync 2 sees a row with no
    // subtype and treats the still-unruled-looking row as a fresh backfill —
    // re-issuing the identical update every single sync, forever, on a row
    // that already agrees with the feed.
    const { host, store, saved } = createFakeHost(paybackSeed());
    await runSyncCore(host, store, {});
    expect(saved[0].creates).toHaveLength(1);
    expect(saved[0].creates![0].subtype).toBe('REIMBURSEMENT');

    saved.length = 0;
    const second = await runSyncCore(host, store, { force: true });
    expect(saved.flatMap((s) => s.updates ?? [])).toEqual([]);
    expect(second.imported).toBe(0);
  });

  it('never lets an in-transit placeholder inherit the subtype of the rule that typed it', async () => {
    // A rule-typed transfer leg is excluded from pair detection outright
    // (transfers.ts drops `ruleTyped` candidates), so it can NEVER pair and it
    // ALWAYS reaches the placeholder branch while it is young. The placeholder's
    // whole point is a bare CREDIT that moves cash without touching spending, so
    // carrying the rule's REIMBURSEMENT here would book a balance-holding
    // placeholder against a spending category.
    const recentEpoch = Math.floor(Date.now() / 1000) - 3600;
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-move', posted: recentEpoch, amount: '42.00', description: 'VENMO CASHOUT',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      mappingRules: [{
        pattern: 'VENMO', matchType: 'contains', activityType: 'TRANSFER_IN',
        subtype: 'REIMBURSEMENT',
      }],
    });
    await runSyncCore(host, store, {});
    const create = saved[0].creates![0];
    expect(create.comment).toContain(IN_TRANSIT_COMMENT_PREFIX);
    expect(create.activityType).toBe('CREDIT');
    expect(Object.prototype.hasOwnProperty.call(create, 'subtype')).toBe(false);
  });

  it('drops the rule\'s subtype on an EXPIRED in-transit leg too, not just a young one', async () => {
    // The other end of the same branch. A rule-typed transfer leg can never pair,
    // so it reaches the young branch above first and is stored as a bare
    // placeholder; once it is older than the timeout the sync gives up waiting and
    // re-types it as an ordinary DEPOSIT. That is not a refund of anything, and
    // carrying REIMBURSEMENT into it would ADD a subtype to a row created without
    // one — an update the add-only reconciliation could never take back, booking a
    // former transfer leg against a spending category for good.
    const staleEpoch = Math.floor(Date.now() / 1000) - (IN_TRANSIT_TIMEOUT_SECONDS + 3600);
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-move', posted: staleEpoch, amount: '42.00', description: 'VENMO CASHOUT',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      mappingRules: [{
        pattern: 'VENMO', matchType: 'contains', activityType: 'TRANSFER_IN',
        subtype: 'REIMBURSEMENT',
      }],
    });
    await runSyncCore(host, store, {});
    const create = saved[0].creates![0];
    // Given up on, so no placeholder marker and no placeholder shape.
    expect(create.comment).not.toContain(IN_TRANSIT_COMMENT_PREFIX);
    expect(create.activityType).toBe('DEPOSIT');
    expect(Object.prototype.hasOwnProperty.call(create, 'subtype')).toBe(false);
  });
});

describe('imported transactions carry direction', () => {
  it('says which way each imported row moved, placeholders included', async () => {
    const staleDiscover = {
      id: 'sfin-2', name: 'Discover Card', currency: 'USD', balance: '-500',
      'balance-date': 1, transactions: [],
    };
    const { host, store } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0',
        'balance-date': Math.floor(Date.now() / 1000),
        transactions: [
          { id: 'tx-dep', posted: Math.floor(Date.now() / 1000) - 3600, amount: '16000.00', description: 'PNC BANK DEPOSIT' },
          { id: 'tx-wd', posted: Math.floor(Date.now() / 1000) - 3600, amount: '-12.50', description: 'Coffee' },
          // A keyword-typed transfer leg young enough to import as an
          // in-transit placeholder: a bare TRANSFER_OUT (v1.49) — the one row
          // whose stored type says nothing about whether it paired.
          { id: 'tx-pay', posted: Math.floor(Date.now() / 1000) - 3600, amount: '-87.26', description: 'Payment to Discover Bank Credit Card Payments' },
        ],
      }, staleDiscover] },
      mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
      accountTypes: { 'wf-a': 'CASH', 'wf-b': 'CREDIT_CARD' },
    });
    const result = await runSyncCore(host, store, { force: true });
    const byTx = new Map(result.importedTransactions.map((t) => [t.txId, t]));
    expect(byTx.get('tx-dep')?.direction).toBe('in');
    expect(byTx.get('tx-wd')?.direction).toBe('out');
    expect(byTx.get('tx-pay')?.direction).toBe('out'); // money LEFT, whatever the placeholder type says
  });
});

describe('legacy fee-side placeholders (pre-v1.49 CREDIT amount 0 / fee X)', () => {
  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 1;
  });
  // Wealthfolio 3.8 made `amount` the final cash and the fee informational, so
  // every outflow placeholder the sync wrote before v1.49 — a CREDIT with the
  // money in `fee` — books ZERO cash there, and its one-shot migration keeps
  // the amount at 0 and flags the row "Needs review". The sync rewrites its
  // own rows to the shape that moves cash on both 3.7 and 3.8.
  const seed = (rows: HostActivity[]): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0',
      'balance-date': Math.floor(Date.now() / 1000),
      transactions: [],
    }] },
    // 'sfin-2' is mapped but absent from the download: a feed with no life at all, so it holds the aged placeholder(s) below (1.65 A would otherwise settle them).
    mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
    accountTypes: { 'wf-a': 'CASH' },
    existing: new Map([['wf-a', rows]]),
  });
  const plug: HostActivity = {
    id: 'plug-1', accountId: 'wf-a', activityType: 'CREDIT', date: '2026-06-12',
    amount: '0', fee: '80', comment: 'Balance adjustment · sfin-1 · 2026-06-12',
    sourceGroupId: null, subtype: null,
  };
  const agedPlaceholder: HostActivity = {
    // An in-transit leg that aged out of the fetch window with its feed dead —
    // reconciliation never sees it again, so only this pass can fix it.
    id: 'ph-1', accountId: 'wf-a', activityType: 'CREDIT', date: '2026-05-02',
    amount: '0', fee: '429.71', comment: '↔️ In-transit transfer · PAYMENT TO CARD · tx-old',
    sourceGroupId: null, subtype: null,
  };

  it('rewrites a drift plug and an aged placeholder to TRANSFER_OUT with the real amount', async () => {
    const { host, store, saved, activities } = createFakeHost(seed([plug, agedPlaceholder]));
    await runSyncCore(host, store, { force: true });
    const updates = saved.flatMap((r) => r.updates ?? []);
    const byId = new Map(updates.map((u) => [u.id, u]));
    expect(byId.get('plug-1')).toMatchObject({
      activityType: 'TRANSFER_OUT', amount: 80, fee: 0,
      comment: 'Balance adjustment · sfin-1 · 2026-06-12',
      // The 3.8 migration flags these rows; the rewrite attests they are fine.
      needsReview: false,
    });
    expect(byId.get('ph-1')).toMatchObject({ activityType: 'TRANSFER_OUT', amount: 429.71, fee: 0, needsReview: false });
    // Real cash: no asset on a transfer leg.
    expect(byId.get('plug-1')!.symbol).toBeUndefined();
    const stored = activities.get('wf-a')!;
    expect(stored.find((r) => r.id === 'plug-1')).toMatchObject({ activityType: 'TRANSFER_OUT', amount: 80 });
  });

  it('restates a card placeholder as a WITHDRAWAL, the outflow a card accepts', async () => {
    // TRANSFER_OUT is refused on a card (Wealthfolio 3.8); the bulk call would
    // fail and the row would keep booking $0 forever.
    const s = seed([plug]);
    s.accountTypes = { 'wf-a': 'CREDIT_CARD' };
    const { host, store, activities } = createFakeHost(s);
    const result = await runSyncCore(host, store, { force: true });
    expect(result.errors.filter((e) => e.includes('legacy'))).toEqual([]);
    expect(activities.get('wf-a')!.find((r) => r.id === 'plug-1')).toMatchObject({ activityType: 'WITHDRAWAL', amount: 80 });
  });

  it('is idempotent: rows already in the new shape, or with no fee, are left alone', async () => {
    const already: HostActivity = { ...plug, id: 'done', activityType: 'TRANSFER_OUT', amount: '80', fee: '0' };
    const inflowPlug: HostActivity = { ...plug, id: 'in', activityType: 'CREDIT', amount: '250', fee: '0' };
    const userRow: HostActivity = { ...plug, id: 'user', comment: 'Wire fee', amount: '0', fee: '25' };
    const { host, store, saved } = createFakeHost(seed([already, inflowPlug, userRow]));
    await runSyncCore(host, store, { force: true });
    expect(saved.flatMap((r) => r.updates ?? [])).toEqual([]);
  });

  it('a placeholder still in the feed is rewritten once, not twice', async () => {
    const posted = Math.floor(Date.now() / 1000) - 3600;
    // Rule-typed as a transfer leg (a mapping rule), so the feed side
    // is a young placeholder too and the only difference is the legacy shape.
    const s = seed([{ ...agedPlaceholder, id: 'ph-live', comment: '↔️ In-transit transfer · Online Transfer to Savings · tx-live', date: new Date(posted * 1000).toISOString().slice(0, 10) }]);
    s.accountSet!.accounts[0].transactions = [{
      id: 'tx-live', posted, amount: '-429.71', description: 'Online Transfer to Savings',
    }];
    // 1.65 B: generic wording alone no longer makes money out a transfer; the rule keeps this leg transfer-typed.
    s.mappingRules = [{ pattern: 'Online Transfer to Savings', matchType: 'contains' as const, activityType: 'TRANSFER_OUT' as const }];
    const { host, store, saved } = createFakeHost(s);
    await runSyncCore(host, store, { force: true });
    const updates = saved.flatMap((r) => r.updates ?? []).filter((u) => u.id === 'ph-live');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ activityType: 'TRANSFER_OUT', amount: 429.71, fee: 0 });
  });
});

describe('an expired unpaired leg is flagged rather than silently classified', () => {
  const staleEpoch = () => Math.floor(Date.now() / 1000) - (IN_TRANSIT_TIMEOUT_SECONDS + 3600);

  it('flags an expired INFLOW too, which books as income', async () => {
    // The direction that cost real money: $1,900 of savings→spending transfers
    // expired into DEPOSIT and inflated income, which inflates the sustainable
    // weekly figure and tells the user to spend more than they have. Income is
    // still the honest default for money that arrived from nowhere provable,
    // but it must arrive flagged.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{
          id: 'tx-in', posted: staleEpoch(), amount: '1300.00',
          description: 'Online Transfer from Savings',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, { force: true });
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('DEPOSIT');
    expect(create.needsReview).toBe(true);
  });

  it('does not flag an ordinary purchase', async () => {
    // Only a leg the mapper believed was a transfer can reach the expiry
    // decision, so nothing else should ever be flagged.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{ id: 'tx-1', posted: staleEpoch(), amount: '-12.50', description: 'Coffee' }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, { force: true });
    const create = saved[0].creates![0];
    expect(create.activityType).toBe('WITHDRAWAL');
    expect(create.needsReview).toBeUndefined();
  });

  it('types a Capital One ACH transfer as a transfer in both directions', async () => {
    // The descriptor that defaulted to DEPOSIT, typed by the direction-aware
    // keyword branch rather than a mapping rule — a rule returns its type
    // whichever way the money moved.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [
          { id: 'tx-in', posted: Math.floor(Date.now() / 1000) - 3600, amount: '1300.00', description: 'CAPITAL ONE TRANSFER ACH WEB PAYMENT RT0CF95' },
          { id: 'tx-out', posted: Math.floor(Date.now() / 1000) - 3600, amount: '-600.00', description: 'CAPITAL ONE TRANSFER ACH WEB PAYMENT RT0D911' },
        ],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      // Present so the starting-balance pass has a figure and never polls for
      // one; without it the run waits out VALUATION_POLL.
      valuations: new Map([['wf-a', 700]]),
    });
    await runSyncCore(host, store, { force: true });
    const byTx = new Map(saved.flatMap((r) => r.creates ?? []).map((c) => [txIdFromComment(c.comment), c]));
    // Young and unpaired, so both are spending-neutral placeholders — the point
    // is that neither defaulted to DEPOSIT/WITHDRAWAL.
    expect(byTx.get('tx-in')!.comment).toContain(IN_TRANSIT_COMMENT_PREFIX);
    expect(byTx.get('tx-out')!.comment).toContain(IN_TRANSIT_COMMENT_PREFIX);
  });
});

describe('startingBalanceFields', () => {
  // The question this answers, asked directly: does making an opening balance
  // neutral change the account's balance? No. Cash movement and classification
  // are independent in Wealthfolio — `type_directed_cash_effect` adds the
  // amount for CREDIT exactly as for DEPOSIT — so only the label moves.
  it('keeps the amount identical whatever shape it chooses', () => {
    for (const accountType of ['CASH', 'CREDIT_CARD', 'SECURITIES', '']) {
      for (const starting of [1012.5, -1012.5, 0.01]) {
        expect(startingBalanceFields(accountType, starting).amount).toBeCloseTo(Math.abs(starting), 2);
      }
    }
  });

  it('makes a positive cash baseline neutral instead of income', () => {
    // A bare CREDIT on a cash account is `Ignored` — neither spending nor
    // income. An opening balance is not earnings, and left as a DEPOSIT it
    // inflated Wealthfolio's own income view by every account's whole opening
    // balance ($11,224.68 across two accounts, live).
    expect(startingBalanceFields('CASH', 1169.56)).toEqual({ activityType: 'CREDIT', amount: 1169.56 });
  });

  it('leaves a NEGATIVE cash baseline as a WITHDRAWAL, because no neutral outflow exists', () => {
    // WITHDRAWAL, TRANSFER_OUT, FEE and TAX all classify as Expense on a cash
    // account; only a LINKED transfer escapes that, and a baseline has nothing
    // to link to. Rare enough not to be worth a worse shape.
    expect(startingBalanceFields('CASH', -50).activityType).toBe('WITHDRAWAL');
  });

  it('gives a card only types Wealthfolio accepts on a card', () => {
    // DEPOSIT and TRANSFER_OUT are both refused on a card. A credit opening is
    // a neutral TRANSFER_IN; an opening DEBT has no neutral option, so it is a
    // WITHDRAWAL (see neutralAdjustmentFields).
    expect(startingBalanceFields('CREDIT_CARD', 235.4).activityType).toBe('TRANSFER_IN');
    expect(startingBalanceFields('CREDIT_CARD', -235.4).activityType).toBe('WITHDRAWAL');
  });

  it('leaves investment-style accounts on the simple pair', () => {
    // Every type is Ignored on an investment account, so nothing is gained by
    // complicating it.
    expect(startingBalanceFields('SECURITIES', 200).activityType).toBe('DEPOSIT');
    expect(startingBalanceFields('SECURITIES', -200).activityType).toBe('WITHDRAWAL');
  });
});

describe('a credit card can finally get its opening balance', () => {
  // The bug that started the 2026-09-12 audit: Wealthfolio reports valuations
  // for CASH accounts only, the starting-balance correction needs that figure,
  // so a card's ledger silently began at zero on its first synced transaction.
  // One card was $235.40 short of its true opening balance for five months.
  const cardSeed = () => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-c', name: 'Card', currency: 'USD', balance: '-500.00', 'balance-date': 1,
      transactions: [{
        id: 'tx-1', posted: Math.floor(Date.now() / 1000) - 3600, amount: '-100.00', description: 'Coffee',
      }],
    }] },
    mapping: { 'sfin-c': 'wf-card' } as Record<string, string>,
    accountTypes: { 'wf-card': 'CREDIT_CARD' } as Record<string, string>,
  });

  it('uses the ledger balance when the valuations API reports nothing', async () => {
    const seed: FakeHostSeed = {
      ...cardSeed(),
      // Empty, exactly as Wealthfolio answers for a card...
      valuations: new Map(),
      // ...so the ledger answers instead. Already at −300 before this run.
      ledgerBalances: new Map([['wf-card', -300]]),
    };
    const { host, store, imported } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    // SimpleFin says −500, the run itself books −100, the ledger held −300:
    // the opening gap is −100.
    const correction = imported.flat().find((r) => r.comment.startsWith('Starting balance · '));
    expect(correction).toBeTruthy();
    expect(correction!.amount).toBe(100);
    // WITHDRAWAL: the only outflow a card accepts that is not a fee or
    // interest. TRANSFER_OUT and DEPOSIT are refused outright on a card.
    expect(correction!.activityType).toBe('WITHDRAWAL');
  });

  it('writes nothing when the host has no ledger fallback', async () => {
    // An account with no balance from EITHER source falls through to the
    // same-run second pass, which polls for a valuation that will never appear.
    // Shrunk so the test measures the outcome rather than the wait.
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 2;
    // The addon's shape — no database to sum. Skipping is the old, conservative
    // behaviour, and is still far better than guessing zero: treating a missing
    // balance as 0 once created full-balance duplicate corrections.
    const { host, store, imported } = createFakeHost({ ...cardSeed(), valuations: new Map() });
    await runSyncCore(host, store, { force: true });
    expect(imported.flat().find((r) => r.comment.startsWith('Starting balance · '))).toBeUndefined();
  });

  it('prefers the valuation where one exists', async () => {
    // A cash account has a real valuation; the ledger sum must not override it.
    const seed: FakeHostSeed = {
      ...cardSeed(),
      valuations: new Map([['wf-card', -400]]),
      ledgerBalances: new Map([['wf-card', -9999]]),
    };
    const { host, store, imported } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    const correction = imported.flat().find((r) => r.comment.startsWith('Starting balance · '));
    // −500 target, −100 booked this run, −400 already there: nothing is missing.
    expect(correction).toBeUndefined();
  });
});

describe('holdings snapshots for investment accounts', () => {
  // SimpleFin publishes a `holdings` array for brokerage accounts. Until v1.50
  // the sync dropped it, so an investment account got its cash balance and its
  // transactions and no positions at all.
  const brokerageSeed = (): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-b', name: 'Robinhood', currency: 'USD', balance: '512.34',
      // Noon UTC: the snapshot takes the LOCAL day of this instant (9d194d6),
      // and noon is 2026-09-12 in every zone from UTC−11 to UTC+11. Midnight
      // UTC was the 11th anywhere west of Greenwich.
      'balance-date': 1789214400, // 2026-09-12T12:00Z
      transactions: [],
      holdings: [
        { symbol: 'VTI', shares: '2.5', purchase_price: '210.11' },
        { symbol: '', shares: '9' },
      ],
    }] },
    mapping: { 'sfin-b': 'wf-b' },
    accountTypes: { 'wf-b': 'SECURITIES' },
  });

  it('hands the mapped account one snapshot, with the unusable holding dropped', async () => {
    const { host, store, holdings } = createFakeHost(brokerageSeed());
    const result = await runSyncCore(host, store, { force: true });
    expect(holdings).toEqual([
      {
        wfAccountId: 'wf-b',
        snapshot: {
          date: '2026-09-12',
          positions: [{ symbol: 'VTI', quantity: '2.5', avgCost: '210.11', currency: 'USD' }],
          cashBalances: { USD: '512.34' },
        },
        // The feed gives VTI no market value, so there is no price to offer.
        prices: [],
        // From the Wealthfolio account id, never the account's name.
        scope: { tag: 'WFB' },
      },
    ]);
    expect(result.holdingsSnapshots).toEqual({ imported: 1, skipped: 0, unresolvedSymbols: [] });
  });

  it('offers the host each holding’s price from its market value, and reports what it priced', async () => {
    // A holding Wealthfolio cannot price (a basket reported as one holding)
    // showed $0.
    const seed = brokerageSeed();
    seed.accountSet!.accounts[0].name = 'Individual (ABCD)';
    seed.accountSet!.accounts[0].holdings = [
      { symbol: 'MODEL BASKET', shares: '400.5', market_value: '50000.00' },
    ];
    seed.holdingsOutcome = { imported: 1, skipped: 0, unresolvedSymbols: [], pricedFromFeed: ['MODEL BASKET'] };
    const { host, store, holdings } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { force: true });
    expect(holdings[0].prices).toEqual([{ symbol: 'MODEL BASKET', price: '124.84394507', currency: 'USD' }]);
    // The name's "(ABCD)" is not used: the tag is the Wealthfolio account id's.
    expect(holdings[0].scope).toEqual({ tag: 'WFB' });
    expect(result.holdingsSnapshots.pricedFromFeed).toEqual(['MODEL BASKET']);
  });

  it('reports the symbols Wealthfolio could not resolve, without failing the sync', async () => {
    // An unresolved ticker is still imported — dropping it would silently shrink
    // the account — but a bare BTC gets priced against whatever listing matches,
    // so the run has to say so.
    const seed = brokerageSeed();
    seed.holdingsOutcome = { imported: 1, skipped: 0, unresolvedSymbols: ['BTC'] };
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { force: true });
    expect(result.holdingsSnapshots.unresolvedSymbols).toEqual(['BTC']);
    expect(result.errors).toEqual([]);
  });

  it('asks for the cost of a holding whose shares went up with none sent', async () => {
    const seed = brokerageSeed();
    seed.accountSet!.accounts[0].name = 'Individual (ABCD)';
    seed.holdingsOutcome = { imported: 1, skipped: 0, unresolvedSymbols: [], costUnknown: ['VOO'] };
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { force: true });
    expect(result.errors).toEqual([
      'No cost basis for VOO (Individual (ABCD)): SimpleFin sent no cost, and its share count changed in a way the sync cannot cost (a purchase with no single price, or a change of 1.5× or more either way, which may be a split). Enter the cost on the holding in Wealthfolio, or gains for the account stay unknown.',
    ]);
  });

  it('says when a hand-entered price could not be put back after the holdings were saved', async () => {
    const seed = brokerageSeed();
    seed.holdingsOutcome = { imported: 1, skipped: 0, unresolvedSymbols: [], priceNotRestored: ['PLAN FUND'] };
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { force: true });
    expect(result.errors).toEqual([
      "Couldn't put back the price of PLAN FUND after saving its holdings. It shows at its cost until its next price.",
    ]);
  });

  it('dates the holdings pass on a host that can write snapshots', async () => {
    const { host, store } = createFakeHost(brokerageSeed());
    const setHoldingsPassAt = vi.fn(async (_at: Date) => {});
    Object.assign(store, { setHoldingsPassAt });
    await runSyncCore(host, store, { force: true });
    expect(setHoldingsPassAt).toHaveBeenCalledTimes(1);
  });

  it('dates the holdings pass even when a later step throws', async () => {
    // Dated after the run instead, a run failing late kept the catch-up
    // downloading every hour.
    const { host, store } = createFakeHost(brokerageSeed());
    const setHoldingsPassAt = vi.fn(async (_at: Date) => {});
    Object.assign(store, {
      setHoldingsPassAt,
      setLastSyncAt: async () => { throw new Error('secret write failed'); },
    });
    await runSyncCore(host, store, { force: true }).catch(() => {});
    expect(setHoldingsPassAt).toHaveBeenCalledTimes(1);
  });

  it('does not date the holdings pass on a run the minimum interval stopped', async () => {
    const { host, store } = createFakeHost(brokerageSeed());
    const setHoldingsPassAt = vi.fn(async (_at: Date) => {});
    Object.assign(store, { setHoldingsPassAt });
    await store.setLastSyncAt(new Date());
    await runSyncCore(host, store, {});
    expect(setHoldingsPassAt).not.toHaveBeenCalled();
  });

  it('a catch-up run passes the minimum interval but keeps the usual download window', async () => {
    const lastSync = new Date(Date.now() - 10 * 60_000);
    const { host, store } = createFakeHost(brokerageSeed());
    await store.setLastSyncAt(lastSync);
    const since: Date[] = [];
    const fetch = host.fetchSimplefin.bind(host);
    host.fetchSimplefin = async (url, start, key) => { since.push(start); return fetch(url, start, key); };
    await runSyncCore(host, store, { catchUp: true });
    expect(since).toHaveLength(1);
    // The overlap window behind the last sync, not the 30 days `force` asks for.
    expect(since[0].getTime()).toBeGreaterThan(Date.now() - 20 * 24 * 60 * 60_000);
    expect(since[0].getTime()).toBeLessThan(lastSync.getTime());
  });

  const sbRows = (imported: ImportRow[][]) =>
    imported.flat().filter((r) => r.comment === 'Starting balance · sfin-b');

  it('gives a CASH account Wealthfolio tracks by transactions no snapshot', async () => {
    // A cash account whose feed lists a money market fund: Wealthfolio builds
    // its snapshots from its activities.
    const seed = brokerageSeed();
    seed.accountTypes = { 'wf-b': 'CASH' };
    seed.trackingModes = { 'wf-b': 'TRANSACTIONS' };
    const { host, store, holdings } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { force: true });
    expect(holdings).toEqual([]);
    expect(result.holdingsSnapshots).toEqual({ imported: 0, skipped: 0, unresolvedSymbols: [] });
    expect(result.errors).toEqual([]);
  });

  it.each([
    ['SECURITIES', 'TRANSACTIONS'], // what the add-on creates an investment account as
    ['SECURITIES', 'HOLDINGS'],
    ['SECURITIES', 'NOT_SET'],
    ['CASH', 'NOT_SET'],
    ['CASH', 'HOLDINGS'],
  ])('still gives a %s account tracked as %s its snapshot', async (type, mode) => {
    const seed = brokerageSeed();
    seed.accountTypes = { 'wf-b': type };
    seed.trackingModes = { 'wf-b': mode };
    const { host, store, holdings } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    expect(holdings.map((h) => h.wfAccountId)).toEqual(['wf-b']);
  });

  it('still gives the account its snapshot when the account list cannot be read', async () => {
    const seed = brokerageSeed();
    seed.accountTypes = { 'wf-b': 'CASH' };
    seed.trackingModes = { 'wf-b': 'TRANSACTIONS' };
    const { host, store, holdings } = createFakeHost(seed);
    host.listAccounts = async () => { throw new Error('unreachable'); };
    await runSyncCore(host, store, { force: true });
    expect(holdings.map((h) => h.wfAccountId)).toEqual(['wf-b']);
  });

  it.each(['TRANSACTIONS', 'HOLDINGS', 'NOT_SET', undefined])('books no starting balance on a CRYPTOCURRENCY account with positions tracked as %s', async (mode) => {
    // Its positions get snapshots too, so the same cash credit would double it.
    const seed = brokerageSeed();
    seed.accountTypes = { 'wf-b': 'CRYPTOCURRENCY' };
    if (mode) seed.trackingModes = { 'wf-b': mode };
    seed.valuations = new Map([['wf-b', 0]]);
    const { host, store, imported } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    expect(sbRows(imported)).toEqual([]);
    expect(await store.getBalanceInitialized()).not.toContain('sfin-b');
  });

  it.each(['HOLDINGS', 'TRANSACTIONS', 'NOT_SET', undefined])(
    'books no starting balance on a SECURITIES account with positions tracked as %s, and leaves it undecided',
    async (mode) => {
      // Its value is its positions: with no valuation row the balance read
      // falls back to its cash activities, and the whole value would be booked
      // as a cash credit that counts as income.
      const seed = brokerageSeed();
      if (mode) seed.trackingModes = { 'wf-b': mode };
      seed.valuations = new Map([['wf-b', 0]]);
      const { host, store, imported } = createFakeHost(seed);
      await runSyncCore(host, store, { force: true });
      expect(sbRows(imported)).toEqual([]);
      // Not marked done, so a later switch of mode or feed decides it afresh.
      expect(await store.getBalanceInitialized()).not.toContain('sfin-b');
    },
  );

  it('books none on a HOLDINGS account even without positions in the feed', async () => {
    const seed = brokerageSeed();
    seed.accountSet!.accounts[0].holdings = [];
    seed.accountTypes = { 'wf-b': 'CASH' };
    seed.trackingModes = { 'wf-b': 'HOLDINGS' };
    seed.valuations = new Map([['wf-b', 0]]);
    const { host, store, imported } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    expect(sbRows(imported)).toEqual([]);
  });

  it('still books one on an investment account whose holdings make no snapshot', async () => {
    // No symbol and no share count: nothing for the holdings step to write.
    const seed = brokerageSeed();
    seed.accountSet!.accounts[0].holdings = [{ symbol: '', shares: '9' }];
    seed.accountTypes = { 'wf-b': 'CRYPTOCURRENCY' };
    seed.trackingModes = { 'wf-b': 'TRANSACTIONS' };
    seed.valuations = new Map([['wf-b', 0]]);
    const { host, store, imported } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    expect(sbRows(imported)).toHaveLength(1);
  });

  it.each([
    ['CRYPTOCURRENCY', 'TRANSACTIONS', []],
    ['SECURITIES', 'TRANSACTIONS', []],
    ['CASH', 'TRANSACTIONS', undefined], // keeps its money market fund
    ['CASH', 'NOT_SET', undefined],
  ])('still books one on a %s account tracked as %s whose value is not positions', async (type, mode, holdings) => {
    const seed = brokerageSeed();
    if (holdings) seed.accountSet!.accounts[0].holdings = holdings;
    seed.accountTypes = { 'wf-b': type };
    seed.trackingModes = { 'wf-b': mode };
    seed.valuations = new Map([['wf-b', 0]]);
    const { host, store, imported } = createFakeHost(seed);
    await runSyncCore(host, store, { force: true });
    expect(sbRows(imported)).toHaveLength(1);
    expect(await store.getBalanceInitialized()).toContain('sfin-b');
  });

  it('waits for a readable account list before booking a starting balance', async () => {
    // Without the list there is no type or mode to tell a positions account
    // from a cash one; the next run that can read it decides.
    const seed = brokerageSeed();
    seed.accountSet!.accounts[0].holdings = [];
    seed.accountTypes = { 'wf-b': 'CASH' };
    seed.trackingModes = { 'wf-b': 'TRANSACTIONS' };
    seed.valuations = new Map([['wf-b', 0]]);
    const { host, store, imported } = createFakeHost(seed);
    const realList = host.listAccounts.bind(host);
    host.listAccounts = async () => { throw new Error('unreachable'); };
    await runSyncCore(host, store, { force: true });
    expect(sbRows(imported)).toEqual([]);
    expect(await store.getBalanceInitialized()).not.toContain('sfin-b');

    host.listAccounts = realList;
    await runSyncCore(host, store, { force: true });
    expect(sbRows(imported)).toHaveLength(1);
  });

  it('skips the account when the host cannot import snapshots at all', async () => {
    // The companion's REST host has no snapshot endpoint to call, so the
    // capability is optional and its absence is not an error.
    const seed = brokerageSeed();
    seed.noHoldingsSupport = true;
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { force: true });
    expect(result.holdingsSnapshots).toEqual({ imported: 0, skipped: 0, unresolvedSymbols: [] });
    expect(result.errors).toEqual([]);
  });

  it('does not date the holdings pass on a host that cannot write snapshots (the companion)', async () => {
    const seed = brokerageSeed();
    seed.noHoldingsSupport = true;
    const { host, store } = createFakeHost(seed);
    const setHoldingsPassAt = vi.fn(async (_at: Date) => {});
    Object.assign(store, { setHoldingsPassAt });
    await runSyncCore(host, store, { force: true });
    expect(setHoldingsPassAt).not.toHaveBeenCalled();
  });

  it('a failing snapshot import is reported, and never stops the transaction sync', async () => {
    const seed = brokerageSeed();
    seed.accountSet!.accounts[0].transactions = [
      { id: 'tx-1', posted: Math.floor(Date.now() / 1000) - 3600, amount: '-12.50', description: 'Coffee' },
    ];
    seed.holdingsThrows = 'snapshot rejected: unknown asset';
    const { host, store } = createFakeHost(seed);
    const result = await runSyncCore(host, store, { force: true });
    expect(result.imported).toBe(1);
    expect(result.errors.some((e) => /snapshot rejected/.test(e))).toBe(true);
  });

  it('leaves a cash account alone', async () => {
    // No `holdings` key at all, which is every bank and card account.
    const { host, store, holdings } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '100', 'balance-date': 1,
        transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
    });
    await runSyncCore(host, store, { force: true });
    expect(holdings).toEqual([]);
  });
});

describe('the starting balance stays the OLDEST row (v1.54)', () => {
  // The baseline stands for everything before the account's first synced row.
  // Dated after older history, Wealthfolio replays that history first and the
  // account's early balance goes negative — its Health page then reports "cash
  // account had a negative balance" (live: Savings −$1,300 from 2026-04-23 with
  // the baseline on 2026-06-19; Spend −$440.50 from 2026-05-03, baseline 06-14).
  const baselineRow = (over: Partial<HostActivity> = {}): HostActivity => ({
    id: 'act-start', accountId: 'wf-a', activityType: 'CREDIT',
    date: '2026-06-18', amount: 4500.38, comment: 'Starting balance · sfin-1',
    sourceGroupId: null, subtype: null, ...over,
  });

  it('moves the baseline to the day before older history it just netted out', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'C', currency: 'USD', balance: '3200.38', 'balance-date': 1,
        transactions: [{
          id: 'tx-old', posted: Math.floor(Date.parse('2026-04-23T12:00:00Z') / 1000),
          amount: '-1300.00', description: 'ACH Withdrawal',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      existing: new Map([['wf-a', [baselineRow()]]]),
    });
    await runSyncCore(host, store, {});
    const updates = saved.flatMap((s) => s.updates ?? []).filter((u) => u.id === 'act-start');
    expect(updates.at(-1)).toMatchObject({ activityDate: '2026-04-22T12:00:00Z', activityType: 'CREDIT' });
    expect(updates.at(-1)!.amount).toBeCloseTo(5800.38, 2);
  });

  it('re-dates a baseline already sitting after older rows, without touching its amount', async () => {
    // Nick's ledger today: the netting happened on an earlier version, so no
    // new row arrives to trigger it — the sync has to notice on its own.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'C', currency: 'USD', balance: '0', 'balance-date': 1, transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      existing: new Map([['wf-a', [
        baselineRow(),
        { id: 'old', accountId: 'wf-a', activityType: 'WITHDRAWAL', date: '2026-04-23', amount: 1300,
          comment: 'ACH Withdrawal · tx-old', sourceGroupId: null, subtype: null },
      ]]]),
    });
    await runSyncCore(host, store, { force: true });
    const updates = saved.flatMap((s) => s.updates ?? []).filter((u) => u.id === 'act-start');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ activityDate: '2026-04-22T12:00:00Z', activityType: 'CREDIT', amount: 4500.38 });
    // Omitted, so the stored asset is left exactly as it is.
    expect(updates[0].symbol).toBeUndefined();
  });

  it('leaves a baseline that is already the oldest row alone', async () => {
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'C', currency: 'USD', balance: '0', 'balance-date': 1, transactions: [],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      existing: new Map([['wf-a', [
        baselineRow({ date: '2026-04-01' }),
        { id: 'later', accountId: 'wf-a', activityType: 'WITHDRAWAL', date: '2026-04-23', amount: 1300,
          comment: 'ACH Withdrawal · tx-old', sourceGroupId: null, subtype: null },
      ]]]),
    });
    await runSyncCore(host, store, { force: true });
    expect(saved.flatMap((s) => s.updates ?? []).filter((u) => u.id === 'act-start')).toEqual([]);
  });

  it("reads a card baseline's TRANSFER_OUT as money owed when netting older charges", async () => {
    // A card opening balance of $500 owed, stored as TRANSFER_OUT (v1.51's shape,
    // accepted only before Wealthfolio 3.8).
    // Read back as +$500, netting a recovered $50 charge produced +$550 — the
    // opening DEBT flipped into a $550 credit.
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Card', currency: 'USD', balance: '-500', 'balance-date': 1,
        transactions: [{
          id: 'tx-old', posted: Math.floor(Date.parse('2026-04-23T12:00:00Z') / 1000),
          amount: '-50.00', description: 'COFFEE SHOP',
        }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CREDIT_CARD' },
      existing: new Map([['wf-a', [baselineRow({ activityType: 'TRANSFER_OUT', amount: 500 })]]]),
    });
    await runSyncCore(host, store, {});
    const update = saved.flatMap((s) => s.updates ?? []).filter((u) => u.id === 'act-start').at(-1)!;
    // Rewritten as a WITHDRAWAL: a stored TRANSFER_OUT (possible only from
    // before Wealthfolio 3.8) cannot be written back on a card.
    expect(update).toMatchObject({ activityType: 'WITHDRAWAL', amount: 450, activityDate: '2026-04-22T12:00:00Z' });
  });
});

describe("the sync's own unlinked transfer rows are marked external (v1.54)", () => {
  // Wealthfolio 3.8's Health page reports every posted TRANSFER_IN/OUT that is
  // not one half of a valid pair as an "incomplete transfer" — unless its
  // metadata says `flow.is_external: true` (health/service.rs,
  // invalid_transfer_groups_from_activities). Opening balances, drift plugs and
  // in-transit placeholders are transfer-TYPED only to stay spending-neutral;
  // none has a partner to pair with, so each one was an error there.
  const EXTERNAL = JSON.stringify({ flow: { is_external: true } });
  const seed = (rows: HostActivity[], accountType = 'CREDIT_CARD'): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-1', name: 'Card', currency: 'USD', balance: '0', 'balance-date': 1, transactions: [],
    }] },
    // 'sfin-2' is mapped but absent from the download: a feed with no life at all, so it holds the aged placeholder(s) below (1.65 A would otherwise settle them).
    mapping: { 'sfin-1': 'wf-a', 'sfin-2': 'wf-b' },
    accountTypes: { 'wf-a': accountType },
    existing: new Map([['wf-a', rows]]),
  });
  const row = (over: Partial<HostActivity>): HostActivity => ({
    id: 'r', accountId: 'wf-a', activityType: 'TRANSFER_IN', date: '2026-04-18', amount: '235.4',
    comment: 'Starting balance · sfin-1', sourceGroupId: null, subtype: null, metadata: null, ...over,
  });

  it('stamps an opening balance, a plug and an aged placeholder', async () => {
    const { host, store, saved, activities } = createFakeHost(seed([
      row({ id: 'sb' }),
      row({ id: 'plug', date: '2026-06-12', amount: '80', comment: 'Balance adjustment · sfin-1 · 2026-06-12' }),
      row({ id: 'ph', date: '2026-05-02', amount: '700', comment: '↔️ In-transit transfer · AUTOPAY · tx-z' }),
    ]));
    await runSyncCore(host, store, { force: true });
    const byId = new Map(saved.flatMap((s) => s.updates ?? []).map((u) => [u.id, u]));
    expect(byId.get('sb')).toMatchObject({ metadata: EXTERNAL, activityType: 'TRANSFER_IN', amount: 235.4, activityDate: '2026-04-18T12:00:00Z', comment: 'Starting balance · sfin-1' });
    expect(byId.get('plug')).toMatchObject({ metadata: EXTERNAL, activityType: 'TRANSFER_IN', amount: 80 });
    expect(byId.get('ph')).toMatchObject({ metadata: EXTERNAL, activityType: 'TRANSFER_IN', amount: 700 });
    for (const id of ['sb', 'plug', 'ph']) expect(byId.get(id)!.symbol).toBeUndefined();
    // And it holds: a second run has nothing left to stamp.
    saved.length = 0;
    await runSyncCore(host, store, { force: true });
    expect(saved.flatMap((s) => s.updates ?? []).filter((u) => u.metadata === EXTERNAL)).toEqual([]);
    expect(activities.get('wf-a')!.find((a) => a.id === 'sb')!.metadata).toBe(EXTERNAL);
  });

  it('never touches a linked leg, a user transfer, a non-transfer row, or a row whose metadata the host cannot report', async () => {
    const { host, store, saved } = createFakeHost(seed([
      // Linked: the link stamps is_external:false, and marking one leg of a
      // pair external makes Wealthfolio report the PAIR as conflicting.
      row({ id: 'linked', comment: '↔️ In-transit transfer · PAYMENT · tx-p', metadata: JSON.stringify({ flow: { is_external: false } }), sourceGroupId: 'wf-transfer-1' }),
      row({ id: 'grouped', comment: '↔️ In-transit transfer · PAYMENT · tx-q', sourceGroupId: 'wf-transfer-2' }),
      row({ id: 'user', comment: 'Transfer from Savings · tx-u' }),
      row({ id: 'credit', activityType: 'CREDIT', comment: 'Balance adjustment · sfin-1 · 2026-06-12' }),
      row({ id: 'unknown', metadata: undefined }),
      row({ id: 'done', metadata: EXTERNAL }),
      row({ id: 'object', metadata: { flow: { is_external: true } } as unknown as string }),
    ]));
    await runSyncCore(host, store, { force: true });
    expect(saved.flatMap((s) => s.updates ?? []).filter((u) => u.metadata !== undefined)).toEqual([]);
  });

  it('writes a new in-transit transfer placeholder with the marker already on', async () => {
    const posted = Math.floor(Date.now() / 1000) - 3600;
    const s = seed([], 'CASH');
    s.accountSet!.accounts[0].transactions = [{
      id: 'tx-live', posted, amount: '-429.71', description: 'Online Transfer to Savings',
    }];
    // 1.65 B: generic wording alone no longer makes money out a transfer; the rule keeps this leg transfer-typed.
    s.mappingRules = [{ pattern: 'Online Transfer to Savings', matchType: 'contains' as const, activityType: 'TRANSFER_OUT' as const }];
    const { host, store, saved } = createFakeHost(s);
    await runSyncCore(host, store, { force: true });
    const create = saved.flatMap((r) => r.creates ?? []).find((c) => c.comment.includes('tx-live'))!;
    expect(create).toMatchObject({ activityType: 'TRANSFER_OUT', metadata: EXTERNAL });
  });
});

describe('an update never marks a linked leg external (v1.54)', () => {
  it('drops the marker when the stored row is grouped', async () => {
    const posted = Math.floor(Date.now() / 1000) - 3600;
    const day = new Date(posted * 1000).toISOString().slice(0, 10);
    const { host, store, saved } = createFakeHost({
      accountSet: { errors: [], accounts: [{
        id: 'sfin-1', name: 'Checking', currency: 'USD', balance: '0', 'balance-date': 1,
        transactions: [{ id: 'tx-live', posted, amount: '-430.00', description: 'Online Transfer to Savings' }],
      }] },
      mapping: { 'sfin-1': 'wf-a' },
      accountTypes: { 'wf-a': 'CASH' },
      // Linked earlier; the bank has since revised the amount, which is the one
      // change a linked leg is still updated for (its type and date are kept as
      // stored — see keepLinkedLegAsStored). That update must not carry the
      // external marker.
      existing: new Map([['wf-a', [{
        id: 'leg', accountId: 'wf-a', activityType: 'TRANSFER_OUT', date: day, amount: '429.71',
        comment: 'Online Transfer to Savings · tx-live', sourceGroupId: 'wf-transfer-9', subtype: null,
        metadata: JSON.stringify({ flow: { is_external: false } }),
      }]]]),
    });
    await runSyncCore(host, store, { force: true });
    const u = saved.flatMap((r) => r.updates ?? []).find((x) => x.id === 'leg');
    expect(u).toBeTruthy();
    expect(u!.amount).toBe(430);
    expect(u!.activityType).toBe('TRANSFER_OUT');
    expect(u!.comment).not.toContain('In-transit');
    expect(u!.metadata).toBeUndefined();
  });
});

describe('planAmazonLateLabels', () => {
  const row = (over: Partial<{ txId: string; type: string; comment: string; pending: boolean; sourceGroupId: string | null }> = {}) => ({
    wfId: 'act-amz', wfAccountId: 'wf-a', txId: 'tx-amz', absCents: 2118, type: 'WITHDRAWAL',
    date: '2026-08-06', pending: false, comment: 'AMAZON.COM*MB3T81 · tx-amz', sourceGroupId: null,
    ...over,
  });
  const labelled = new Map([['tx-amz', {
    bare: 'AMAZON.COM*MB3T81', enriched: 'AMAZON.COM*MB3T81 · Amazon: Lawn & Garden',
  }]]);

  it('labels the sync\'s own note and passes everything else through unchanged', () => {
    expect(planAmazonLateLabels([row()], labelled, 'USD')).toEqual([{
      id: 'act-amz', accountId: 'wf-a', activityType: 'WITHDRAWAL', activityDate: '2026-08-06T12:00:00Z',
      amount: 21.18, currency: 'USD', comment: 'AMAZON.COM*MB3T81 · Amazon: Lawn & Garden · tx-amz',
    }]);
  });

  it('leaves a note someone edited alone', () => {
    expect(planAmazonLateLabels([row({ comment: 'Garden hose · tx-amz' })], labelled, 'USD')).toEqual([]);
  });

  it('never touches half of a linked transfer', () => {
    // Wealthfolio copies an updated linked leg's note onto its partner.
    expect(planAmazonLateLabels([row({ sourceGroupId: 'grp-1' })], labelled, 'USD')).toEqual([]);
  });

  it('never touches a transfer-typed row, even on a host that cannot report links', () => {
    // The addon host never reads sourceGroupId (readsSourceGroupId: false), so a
    // linked leg arrives there with sourceGroupId null. Only transfer-typed rows
    // are ever linked, so the type is the guard that holds on both writers.
    expect(planAmazonLateLabels([row({ type: 'TRANSFER_OUT' })], labelled, 'USD')).toEqual([]);
  });

  it('leaves a pending charge to the update that posts it', () => {
    expect(planAmazonLateLabels(
      [row({ pending: true, comment: 'AMAZON.COM*MB3T81 · tx-amz · pending' })], labelled, 'USD',
    )).toEqual([]);
  });

  it('never rewrites a note that already carries the label', () => {
    // Idempotent across syncs and across the two writers (addon + companion).
    expect(planAmazonLateLabels(
      [row({ comment: 'AMAZON.COM*MB3T81 · Amazon: Lawn & Garden · tx-amz' })], labelled, 'USD',
    )).toEqual([]);
  });

  it('ignores rows no order matched', () => {
    expect(planAmazonLateLabels([row({ txId: 'tx-other', comment: 'AMAZON.COM*X · tx-other' })], labelled, 'USD'))
      .toEqual([]);
  });
});

describe('holdings cash: a balance that lags the holdings', () => {
  // Live: a brokerage listed a new purchase among the holdings before its
  // balance counted it. The balance, now under the holdings, was read as cash
  // alone and the whole account value was written as cash: the account doubled.
  const DAY = 86400;
  const seed = (balance: string, days: Record<string, string[]> = {}, at = 1789214400): FakeHostSeed => ({
    accountSet: { errors: [], accounts: [{
      id: 'sfin-b', name: 'Brokerage', currency: 'USD', balance, 'balance-date': at, transactions: [],
      holdings: [
        { symbol: 'VTI', shares: '40', market_value: '9900.00' },
        { symbol: 'ABCXX', shares: '100', market_value: '100.00' },
      ],
    }] },
    mapping: { 'sfin-b': 'wf-b' },
    accountTypes: { 'wf-b': 'SECURITIES' },
    balanceTotalDays: days,
  });
  const learned = { 'sfin-b': ['2026-09-01', '2026-09-02', '2026-09-03'] };

  it('learns a total-reporting balance only after matching on three different days', async () => {
    let days: Record<string, string[]> = {};
    for (const [i, at] of [1789214400, 1789214400, 1789214400 + DAY, 1789214400 + 2 * DAY].entries()) {
      const { host, store, holdings } = createFakeHost(seed('10000.00', days, at));
      await runSyncCore(host, store, { force: true });
      expect(holdings[0].snapshot.cashBalances).toEqual({ USD: '0' });
      days = await store.getBalanceTotalDays!();
      // Two runs on one day count once.
      expect(days['sfin-b']).toHaveLength([1, 1, 2, 3][i]);
    }
    const lag = createFakeHost(seed('9850.00', days));
    await runSyncCore(lag.host, lag.store, { force: true });
    expect(lag.holdings[0].snapshot.cashBalances).toEqual({ USD: '0' });
  });

  it('two matching days are not enough: a lower balance is still cash', async () => {
    const { host, store, holdings } = createFakeHost(seed('9850.00', { 'sfin-b': ['2026-09-01', '2026-09-02'] }));
    await runSyncCore(host, store, { force: true });
    expect(holdings[0].snapshot.cashBalances).toEqual({ USD: '9850.00' });
  });

  it('writes no cash for a lagging balance on a learned account', async () => {
    const { host, store, holdings } = createFakeHost(seed('9850.00', learned));
    await runSyncCore(host, store, { force: true });
    expect(holdings[0].snapshot.cashBalances).toEqual({ USD: '0' });
  });

  it('keeps a lower balance as cash on an account never seen matching, and learns nothing', async () => {
    const { host, store, holdings } = createFakeHost(seed('9850.00'));
    await runSyncCore(host, store, { force: true });
    expect(holdings[0].snapshot.cashBalances).toEqual({ USD: '9850.00' });
    expect(await store.getBalanceTotalDays!()).toEqual({});
  });

  it('a balance above the holdings proves nothing', async () => {
    const { host, store, holdings } = createFakeHost(seed('10250.00'));
    await runSyncCore(host, store, { force: true });
    expect(holdings[0].snapshot.cashBalances).toEqual({ USD: '250.00' });
    expect(await store.getBalanceTotalDays!()).toEqual({});
  });

  it('a store that cannot read what it learned syncs as before', async () => {
    const { host, store, holdings } = createFakeHost(seed('9850.00', learned));
    store.getBalanceTotalDays = async () => { throw new Error('secret read failed'); };
    const result = await runSyncCore(host, store, { force: true });
    expect(holdings[0].snapshot.cashBalances).toEqual({ USD: '9850.00' });
    expect(result.errors).toEqual([]);
  });

  it('a refused write of a match costs nothing else', async () => {
    const { host, store, holdings } = createFakeHost(seed('10000.00'));
    store.addBalanceTotalDays = async () => { throw new Error('refused'); };
    const result = await runSyncCore(host, store, { force: true });
    expect(holdings[0].snapshot.cashBalances).toEqual({ USD: '0' });
    expect(result.errors).toEqual([]);
  });
});
