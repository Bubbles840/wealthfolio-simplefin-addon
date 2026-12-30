import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AmazonItem, AmazonOrderRecord } from './amazon.js';
import {
  amazonItemsByTxKey,
  consumeAmazonMatch,
  matchAmazonCharge,
  matchAmazonCharges,
  mergeAmazonOrders,
  retireCancelledOrders,
  type AmazonLedger,
} from './amazon-ledger.js';
import { createFakeHost } from './fake-host.js';
import { runSyncCore, VALUATION_POLL } from './sync-core.js';
import { emptySyncOverrides, setTxOverride } from './sync-overrides.js';
import { accountTxKey } from './transfers.js';

const DAY = 86_400_000;
const NOV27 = Date.parse('2026-11-27T12:00:00Z');
const epoch = (iso: string) => Date.parse(iso) / 1000;

const TOWELS: AmazonItem = { title: 'Paper Towels 12-Pack', quantity: 1, unitCents: 2499 };
const BAGS: AmazonItem = { title: 'Compostable Trash Bags', quantity: 1, unitCents: 1800 };
const SOAP: AmazonItem = { title: 'Foaming Hand Soap Refill', quantity: 2, unitCents: 750 };

function shipment(over: Partial<AmazonOrderRecord> = {}): AmazonOrderRecord {
  const items = over.items ?? [TOWELS, BAGS];
  return {
    orderId: '111-1000001-1000001',
    kind: 'shipped',
    totalCents: 4689, // 2499 + 1800 = 4299 subtotal, ~9.07% tax -> 2726 + 1963 = 4689
    itemCount: items.reduce((s, i) => s + i.quantity, 0),
    labels: [],
    items,
    ...over,
  };
}

function ledgerOf(entries: Array<[AmazonOrderRecord, string]>): AmazonLedger {
  let ledger: AmazonLedger = {};
  for (const [rec, date] of entries) ledger = mergeAmazonOrders(ledger, [rec], date).ledger;
  return ledger;
}

describe('matchAmazonCharge — per-item Subscribe & Save shipments (#101)', () => {
  it('matches each separately billed item of a taxed multi-item shipment and persists across JSON reload', () => {
    let ledger = ledgerOf([[shipment(), '2026-11-27']]);
    const tx1 = accountTxKey('sfin-1', 'TRN-1');
    const tx2 = accountTxKey('sfin-1', 'TRN-2');

    const hit1 = matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*AA11', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    });
    expect(hit1).not.toBeNull();
    expect(hit1!.items).toEqual([TOWELS]);
    expect(hit1!.labels).toEqual([]);

    ledger = JSON.parse(JSON.stringify(consumeAmazonMatch(ledger, hit1!, tx1)));
    expect(ledger['111-1000001-1000001|shipped|4689'].consumedBy).toBeUndefined();
    expect(ledger['111-1000001-1000001|shipped|4689'].consumedItems).toEqual({ '0': tx1 });

    const hit2 = matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*BB22', amountCents: 1963, postedMs: NOV27 + DAY, txKey: tx2,
    });
    expect(hit2).not.toBeNull();
    expect(hit2!.items).toEqual([BAGS]);

    ledger = JSON.parse(JSON.stringify(consumeAmazonMatch(ledger, hit2!, tx2)));
    expect(ledger['111-1000001-1000001|shipped|4689'].consumedItems).toEqual({ '0': tx1, '1': tx2 });

    // Idempotent on re-sync for the same txKeys, refused for a new third charge of the same amount.
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*AA11', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })?.items).toEqual([TOWELS]);
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*CC33', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-3'),
    })).toBeNull();
  });

  it('handles quantity > 1 as a single line charge and 0% tax with exact ±2¢ / ±3¢ boundaries', () => {
    // Subtotal = 2499 + 1800 + (2 * 750) = 5799; 8% tax -> 6263 total.
    // SOAP line = 1500 * 6263 / 5799 = 1620¢.
    const taxed = ledgerOf([[shipment({ totalCents: 6263, items: [TOWELS, BAGS, SOAP] }), '2026-11-27']]);
    expect(matchAmazonCharge(taxed, {
      description: 'AMZN Mktp US*DD44', amountCents: 1620, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-soap'),
    })?.items).toEqual([SOAP]);

    const taxFree = ledgerOf([[shipment({ totalCents: 4299, items: [TOWELS, BAGS] }), '2026-11-27']]);
    expect(matchAmazonCharge(taxFree, {
      description: 'AMAZON.COM*EE55', amountCents: 2499, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })?.items).toEqual([TOWELS]);
    expect(matchAmazonCharge(taxFree, {
      description: 'AMAZON.COM*EE56', amountCents: 1802, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-2'),
    })?.items).toEqual([BAGS]);
    expect(matchAmazonCharge(taxFree, {
      description: 'AMAZON.COM*EE57', amountCents: 1798, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-2b'),
    })?.items).toEqual([BAGS]);
    // 3 cents away exceeds the ±2¢ tolerance.
    expect(matchAmazonCharge(taxFree, {
      description: 'AMAZON.COM*EE58', amountCents: 1803, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-3'),
    })).toBeNull();
    expect(matchAmazonCharge(taxFree, {
      description: 'AMAZON.COM*EE59', amountCents: 1797, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-4'),
    })).toBeNull();
  });

  it('only matches shipped notices per item — ordered confirmations are never split or left as cancelled remainders', () => {
    const orderedOnly = ledgerOf([[shipment({ kind: 'ordered' }), '2026-11-27']]);
    expect(matchAmazonCharge(orderedOnly, {
      description: 'AMAZON MKTPL*ORD1', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();
    // Whole-order exact match on ordered confirmation still works.
    expect(matchAmazonCharge(orderedOnly, {
      description: 'AMAZON MKTPL*ORD2', amountCents: 4689, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-whole'),
    })?.orderId).toBe('111-1000001-1000001');
  });

  it('prevents a late-merged ordered notice from offering the whole shipment after a shipped item was consumed', () => {
    let ledger = ledgerOf([[shipment({ kind: 'shipped' }), '2026-11-27']]);
    const tx1 = accountTxKey('sfin-1', 'TRN-1');
    const hit1 = matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*L1', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })!;
    ledger = JSON.parse(JSON.stringify(consumeAmazonMatch(ledger, hit1, tx1)));

    // Now the matching ordered notice merges into the ledger later.
    ledger = mergeAmazonOrders(ledger, [shipment({ kind: 'ordered' })], '2026-11-26').ledger;

    // Neither a duplicate item charge nor a whole-order charge can claim the order.
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*L2', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-dup'),
    })).toBeNull();
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*L3', amountCents: 4689, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-whole'),
    })).toBeNull();
  });

  it('preserves existing item ownership on re-sync even when a new exact-total rival order arrives', () => {
    let ledger = ledgerOf([[shipment(), '2026-11-27']]);
    const tx1 = accountTxKey('sfin-1', 'TRN-1');
    const hit1 = matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*OWN1', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })!;
    ledger = consumeAmazonMatch(ledger, hit1, tx1);

    // A later mailbox scan adds an unrelated single-item order totaling exactly $27.26.
    const rival: AmazonOrderRecord = {
      orderId: '111-9999999-9999999',
      kind: 'shipped',
      totalCents: 2726,
      itemCount: 1,
      labels: [],
      items: [{ title: 'Desk Lamp', quantity: 1, unitCents: 2500 }],
    };
    ledger = mergeAmazonOrders(ledger, [rival], '2026-11-27').ledger;

    // Replaying tx1 keeps its original item and leaves the rival unconsumed.
    const replay = matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*OWN1', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    });
    expect(replay?.orderId).toBe('111-1000001-1000001');
    expect(replay?.items).toEqual([TOWELS]);
    expect(ledger['111-9999999-9999999|shipped|2726'].consumedBy).toBeUndefined();

    // The rival's real charge can still match the rival order.
    const rivalHit = matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*OWN2', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-rival'),
    });
    expect(rivalHit?.orderId).toBe('111-9999999-9999999');
  });

  it('refuses discounted shipments where totalCents < subtotal so nonuniform coupons cannot swap items', () => {
    // Astra counterexample: A = $10.00, B = $10.50, B had a $0.98 coupon -> total $19.52.
    // Proportional allocation would swap A ($9.52) and B ($10.00) with zero rounding error!
    const couponShipment = shipment({
      totalCents: 1952,
      items: [
        { title: 'Item Alpha', quantity: 1, unitCents: 1000 },
        { title: 'Item Beta', quantity: 1, unitCents: 1050 },
      ],
    });
    const ledger = ledgerOf([[couponShipment, '2026-11-27']]);
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*CP1', amountCents: 1000, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*CP2', amountCents: 952, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-2'),
    })).toBeNull();
  });

  it('refuses mixed tax-exempt collisions in both directions so taxable/exempt items cannot swap', () => {
    // Astra counterexample: A = $10.00 (10% tax -> $11.00), B = $10.49 (exempt -> $10.49), total $21.49.
    // Proportional predicts A = $10.49 and B = $11.00 (swapped!). Both must be rejected.
    const mixedSwap = shipment({
      totalCents: 2149,
      items: [
        { title: 'Taxable Item', quantity: 1, unitCents: 1000 },
        { title: 'Exempt Grocery', quantity: 1, unitCents: 1049 },
      ],
    });
    const ledger = ledgerOf([[mixedSwap, '2026-11-27']]);
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*MX1', amountCents: 1100, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*MX2', amountCents: 1049, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-2'),
    })).toBeNull();
  });

  it('blocks cross-total double consumption between an ordered confirmation and a partial shipped parcel of the same order', () => {
    const ordered60: AmazonOrderRecord = {
      orderId: '111-5555555-5555555',
      kind: 'ordered',
      totalCents: 6000,
      itemCount: 3,
      labels: [],
      items: [
        { title: 'Part A', quantity: 1, unitCents: 1000 },
        { title: 'Part B', quantity: 1, unitCents: 2000 },
        { title: 'Part C', quantity: 1, unitCents: 3000 },
      ],
    };
    const shipped30: AmazonOrderRecord = {
      orderId: '111-5555555-5555555',
      kind: 'shipped',
      totalCents: 3000,
      itemCount: 2,
      labels: [],
      items: [
        { title: 'Part A', quantity: 1, unitCents: 1000 },
        { title: 'Part B', quantity: 1, unitCents: 2000 },
      ],
    };

    // Direction 1: consuming $10 item on shipped30 blocks ordered60 from matching a $60 whole-order charge.
    let l1 = ledgerOf([[ordered60, '2026-11-26'], [shipped30, '2026-11-27']]);
    const tx10 = accountTxKey('sfin-1', 'TRN-10');
    const hit10 = matchAmazonCharge(l1, { description: 'AMAZON MKTPL*A', amountCents: 1000, postedMs: NOV27, txKey: tx10 })!;
    l1 = consumeAmazonMatch(l1, hit10, tx10);
    expect(matchAmazonCharge(l1, {
      description: 'AMAZON MKTPL*W60', amountCents: 6000, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-60'),
    })).toBeNull();

    // Direction 2: consuming ordered60 whole blocks shipped30 from matching either per-item OR whole-parcel.
    let l2 = ledgerOf([[ordered60, '2026-11-26'], [shipped30, '2026-11-27']]);
    const tx60 = accountTxKey('sfin-1', 'TRN-60');
    const hit60 = matchAmazonCharge(l2, { description: 'AMAZON MKTPL*W60', amountCents: 6000, postedMs: NOV27, txKey: tx60 })!;
    l2 = consumeAmazonMatch(l2, hit60, tx60);
    expect(matchAmazonCharge(l2, {
      description: 'AMAZON MKTPL*A', amountCents: 1000, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-10'),
    })).toBeNull();
    expect(matchAmazonCharge(l2, {
      description: 'AMAZON MKTPL*W30', amountCents: 3000, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-30'),
    })).toBeNull();
  });

  it('does not let Pass 1 whole-order ambiguity fall through into Pass 2 in ANY feed order ([A,B,C] or [B,C,A])', () => {
    const o1: AmazonOrderRecord = {
      orderId: '111-1111111-0000001', kind: 'shipped', totalCents: 1000, itemCount: 1, labels: [],
      items: [{ title: 'Single 1', quantity: 1, unitCents: 1000 }],
    };
    const o2: AmazonOrderRecord = {
      orderId: '111-1111111-0000002', kind: 'shipped', totalCents: 1000, itemCount: 1, labels: [],
      items: [{ title: 'Single 2', quantity: 1, unitCents: 1000 }],
    };
    const multi: AmazonOrderRecord = {
      orderId: '111-1111111-0000003', kind: 'shipped', totalCents: 3000, itemCount: 2, labels: [],
      items: [
        { title: 'Multi A', quantity: 1, unitCents: 1000 },
        { title: 'Multi B', quantity: 1, unitCents: 2000 },
      ],
    };
    const ledger = ledgerOf([
      [o1, '2026-11-20'],
      [o2, '2026-11-28'],
      [multi, '2026-11-24'],
    ]);
    const qA = { description: 'AMAZON MKTPL*A', amountCents: 1000, postedMs: Date.parse('2026-11-24T12:00:00Z'), txKey: accountTxKey('sfin-1', 'TRN-A'), direction: 'out' as const };
    const qB = { description: 'AMAZON MKTPL*B', amountCents: 1000, postedMs: Date.parse('2026-11-18T12:00:00Z'), txKey: accountTxKey('sfin-1', 'TRN-B'), direction: 'out' as const };
    const qC = { description: 'AMAZON MKTPL*C', amountCents: 1000, postedMs: Date.parse('2026-11-30T12:00:00Z'), txKey: accountTxKey('sfin-1', 'TRN-C'), direction: 'out' as const };

    for (const batch of [[qA, qB, qC], [qB, qC, qA], [qB, qA, qC]]) {
      const res = matchAmazonCharges(ledger, batch);
      expect(res.matches.has(qA.txKey)).toBe(false);
      expect(res.matches.get(qB.txKey)?.orderId).toBe(o1.orderId);
      expect(res.matches.get(qC.txKey)?.orderId).toBe(o2.orderId);
    }
  });

  it('refuses when two items in the same shipment match, or two distinct parcels match', () => {
    const samePrice: AmazonItem[] = [
      { title: 'Notebook Pack Red', quantity: 1, unitCents: 1200 },
      { title: 'Notebook Pack Blue', quantity: 1, unitCents: 1200 },
    ];
    const dupItem = ledgerOf([[shipment({ totalCents: 2616, items: samePrice }), '2026-11-27']]);
    expect(matchAmazonCharge(dupItem, {
      description: 'AMAZON MKTPL*FF66', amountCents: 1308, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();

    // Two distinct shipped parcels under the SAME orderId both contain Item A ($10).
    const twoParcels = ledgerOf([
      [shipment({
        totalCents: 3000,
        items: [
          { title: 'Widget A', quantity: 1, unitCents: 1000 },
          { title: 'Widget B', quantity: 1, unitCents: 2000 },
        ],
      }), '2026-11-27'],
      [shipment({
        totalCents: 4000,
        items: [
          { title: 'Widget A', quantity: 1, unitCents: 1000 },
          { title: 'Widget C', quantity: 1, unitCents: 3000 },
        ],
      }), '2026-11-27'],
    ]);
    expect(matchAmazonCharge(twoParcels, {
      description: 'AMAZON MKTPL*P2', amountCents: 1000, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();

    // Two distinct orders both have a matching item.
    const twoOrders = ledgerOf([
      [shipment({ orderId: '111-1000001-1000001' }), '2026-11-27'],
      [shipment({ orderId: '111-2000002-2000002' }), '2026-11-28'],
    ]);
    expect(matchAmazonCharge(twoOrders, {
      description: 'AMAZON MKTPL*GG77', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();
  });

  it('rejects a single paid line plus a $0 free sample, incomplete itemCount, missing prices, or legacy labels', () => {
    const freeSample = ledgerOf([[shipment({
      totalCents: 2000,
      items: [
        { title: 'Main Product', quantity: 1, unitCents: 2000 },
        { title: 'Free Sample', quantity: 1, unitCents: 0 },
      ],
    }), '2026-11-27']]);
    expect(matchAmazonCharge(freeSample, {
      description: 'AMAZON MKTPL*FS1', amountCents: 2001, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();

    // Incomplete item list (itemCount says 3, only 2 parsed).
    const incomplete = ledgerOf([[shipment({ itemCount: 3 }), '2026-11-27']]);
    expect(matchAmazonCharge(incomplete, {
      description: 'AMAZON MKTPL*INC', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();

    const missingPrice = ledgerOf([[shipment({ items: [TOWELS, { title: 'Unknown', quantity: 1, unitCents: null }] }), '2026-11-27']]);
    expect(matchAmazonCharge(missingPrice, {
      description: 'AMAZON MKTPL*LL11', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    })).toBeNull();

    const labelled = ledgerOf([[shipment({ labels: ['Household'] }), '2026-11-27']]);
    expect(matchAmazonCharge(labelled, {
      description: 'AMAZON MKTPL*LL33', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-3'),
    })).toBeNull();
  });

  it('refuses refunds (direction = in) on per-item matching', () => {
    const ledger = ledgerOf([[shipment(), '2026-11-27']]);
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*REF', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-ref'), direction: 'in',
    })).toBeNull();
  });

  it('lets an exact whole-order match win and never falls through on whole-order ambiguity', () => {
    const exactOrder: AmazonOrderRecord = {
      orderId: '111-3000003-3000003',
      kind: 'shipped',
      totalCents: 2726,
      itemCount: 1,
      labels: [],
      items: [{ title: 'Desk Organizer', quantity: 1, unitCents: 2500 }],
    };
    const ledger = ledgerOf([
      [shipment(), '2026-11-27'],
      [exactOrder, '2026-11-27'],
    ]);
    const hit = matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*HH88', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'),
    });
    expect(hit?.orderId).toBe('111-3000003-3000003');
    expect(hit?.itemIndexByKey).toBeUndefined();

    const rivalOrder = { ...exactOrder, orderId: '111-4000004-4000004' };
    const ambiguous = ledgerOf([
      [shipment(), '2026-11-27'],
      [exactOrder, '2026-11-27'],
      [rivalOrder, '2026-11-27'],
    ]);
    expect(matchAmazonCharge(ambiguous, {
      description: 'AMAZON MKTPL*HH89', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-2'),
    })).toBeNull();
  });

  it('quarantines malformed consumedItems and omits conflicting owners in both matching and amazonItemsByTxKey', () => {
    const tx1 = accountTxKey('sfin-1', 'TRN-1');
    const tx2 = accountTxKey('sfin-1', 'TRN-2');

    // Non-canonical key "01", out-of-range "99", empty string, non-string, mixed consumedBy + consumedItems.
    const corruptCases: AmazonLedger[] = [
      { '111-1|shipped|4689': { ...shipment({ orderId: '111-1' }), emailDate: '2026-11-27', consumedItems: { '01': tx1 } } },
      { '111-1|shipped|4689': { ...shipment({ orderId: '111-1' }), emailDate: '2026-11-27', consumedItems: { '99': tx1 } } },
      { '111-1|shipped|4689': { ...shipment({ orderId: '111-1' }), emailDate: '2026-11-27', consumedItems: { '0': '' } } },
      { '111-1|shipped|4689': { ...shipment({ orderId: '111-1' }), emailDate: '2026-11-27', consumedItems: { '0': 123 as any } } },
      { '111-1|shipped|4689': { ...shipment({ orderId: '111-1' }), emailDate: '2026-11-27', consumedItems: 'corrupt' as any } },
      { '111-1|shipped|4689': { ...shipment({ orderId: '111-1' }), emailDate: '2026-11-27', consumedBy: tx1, consumedItems: { '0': tx2 } } },
    ];
    for (const corrupt of corruptCases) {
      expect(matchAmazonCharge(corrupt, {
        description: 'AMAZON MKTPL*C1', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-new'),
      })).toBeNull();
      expect(matchAmazonCharge(corrupt, {
        description: 'AMAZON MKTPL*C2', amountCents: 4689, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-whole'),
      })).toBeNull();
      expect(amazonItemsByTxKey(corrupt).size).toBe(0);
    }

    // Conflicting owners across two records: amazonItemsByTxKey fails closed and omits tx1.
    const conflicted: AmazonLedger = {
      '111-1000001-1000001|shipped|4689': {
        ...shipment(),
        emailDate: '2026-11-27',
        consumedItems: { '0': tx1, '1': tx2 },
      },
      '111-9000009-9000009|shipped|2726': {
        orderId: '111-9000009-9000009',
        kind: 'shipped',
        totalCents: 2726,
        itemCount: 2,
        labels: [],
        items: [SOAP],
        emailDate: '2026-11-27',
        consumedBy: tx1,
      },
    };
    const map = amazonItemsByTxKey(conflicted);
    expect(map.has(tx1)).toBe(false);
    expect(map.get(tx2)).toEqual([BAGS]);
    expect(matchAmazonCharge(conflicted, {
      description: 'AMAZON MKTPL*CF', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })).toBeNull();

    // Corrupt record referencing tx1 invalidates tx1 in amazonItemsByTxKey even if another valid record also claims tx1.
    const corruptPlusValid: AmazonLedger = {
      '111-1|shipped|4689': {
        ...shipment({ orderId: '111-1' }),
        emailDate: '2026-11-27',
        consumedItems: { '01': tx1 },
      },
      '111-2|shipped|2726': {
        orderId: '111-2', kind: 'shipped', totalCents: 2726, itemCount: 1, labels: [], items: [TOWELS],
        emailDate: '2026-11-27', consumedBy: tx1,
      },
    };
    expect(amazonItemsByTxKey(corruptPlusValid).has(tx1)).toBe(false);
    expect(matchAmazonCharge(corruptPlusValid, {
      description: 'AMAZON MKTPL*CV', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })).toBeNull();

    // Conflicting whole-order item lists under the same orderId and txKey fail closed in matching too,
    // and identical items claimed by different orders/modes or corrupt arrays fail closed in BOTH matching and filing.
    const conflictingWhole: AmazonLedger = {
      '111-3|ordered|2726': {
        orderId: '111-3', kind: 'ordered', totalCents: 2726, itemCount: 1, labels: [], items: [TOWELS],
        emailDate: '2026-11-26', consumedBy: tx1,
      },
      '111-3|shipped|2726': {
        orderId: '111-3', kind: 'shipped', totalCents: 2726, itemCount: 1, labels: [], items: [BAGS],
        emailDate: '2026-11-27', consumedBy: tx1,
      },
    };
    expect(amazonItemsByTxKey(conflictingWhole).has(tx1)).toBe(false);
    expect(matchAmazonCharge(conflictingWhole, {
      description: 'AMAZON MKTPL*CW', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })).toBeNull();

    // Fresh whole-order notices for the same orderId with conflicting items must not match either.
    const conflictingFreshWhole: AmazonLedger = {
      '111-4|ordered|2726': {
        orderId: '111-4', kind: 'ordered', totalCents: 2726, itemCount: 1, labels: [], items: [TOWELS],
        emailDate: '2026-11-26',
      },
      '111-4|shipped|2726': {
        orderId: '111-4', kind: 'shipped', totalCents: 2726, itemCount: 1, labels: [], items: [BAGS],
        emailDate: '2026-11-27',
      },
    };
    expect(matchAmazonCharge(conflictingFreshWhole, {
      description: 'AMAZON MKTPL*CFW', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })).toBeNull();

    // Same item claimed by two different orders/modes AND corrupt array quarantine.
    const sameItemDiffOrders: AmazonLedger = {
      '111-5|shipped|4689': { ...shipment({ orderId: '111-5' }), emailDate: '2026-11-27', consumedItems: { '0': tx1 } },
      '111-6|shipped|2726': {
        orderId: '111-6', kind: 'shipped', totalCents: 2726, itemCount: 1, labels: [], items: [TOWELS],
        emailDate: '2026-11-27', consumedBy: tx1,
      },
    };
    expect(amazonItemsByTxKey(sameItemDiffOrders).has(tx1)).toBe(false);

    const corruptArray: AmazonLedger = {
      '111-7|shipped|4689': { ...shipment({ orderId: '111-7' }), emailDate: '2026-11-27', consumedItems: [tx1] as any },
      '111-8|shipped|2726': {
        orderId: '111-8', kind: 'shipped', totalCents: 2726, itemCount: 1, labels: [], items: [TOWELS],
        emailDate: '2026-11-27', consumedBy: tx1,
      },
    };
    expect(amazonItemsByTxKey(corruptArray).has(tx1)).toBe(false);
    expect(matchAmazonCharge(corruptArray, {
      description: 'AMAZON MKTPL*CA', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })).toBeNull();

    // Legacy itemless consumedBy on a different order also conflicts with filing.
    const itemlessConflict: AmazonLedger = {
      '111-9|shipped|2726': {
        orderId: '111-9', kind: 'shipped', totalCents: 2726, itemCount: 1, labels: ['Household'],
        emailDate: '2026-11-27', consumedBy: tx1,
      },
      '111-10|shipped|4689': { ...shipment({ orderId: '111-10' }), emailDate: '2026-11-27', consumedItems: { '0': tx1 } },
    };
    expect(amazonItemsByTxKey(itemlessConflict).has(tx1)).toBe(false);
    expect(matchAmazonCharge(itemlessConflict, {
      description: 'AMAZON MKTPL*IC', amountCents: 2726, postedMs: NOV27, txKey: tx1,
    })).toBeNull();
  });

  it('retireCancelledOrders retires unconsumed ordered notices cleanly', () => {
    const ledger = ledgerOf([[shipment({ kind: 'ordered' }), '2026-11-27']]);
    const { ledger: next, removed } = retireCancelledOrders(ledger, ['111-1000001-1000001']);
    expect(removed).toBe(1);
    expect(next).toEqual({});
  });

  it('matchAmazonCharges rejects two competing unmatched charges for the same item slot in one batch', () => {
    const ledger = ledgerOf([[shipment(), '2026-11-27']]);
    const res = matchAmazonCharges(ledger, [
      { description: 'AMAZON MKTPL*A', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-1'), direction: 'out' },
      { description: 'AMAZON MKTPL*B', amountCents: 2726, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-2'), direction: 'out' },
      { description: 'AMAZON MKTPL*C', amountCents: 1963, postedMs: NOV27, txKey: accountTxKey('sfin-1', 'TRN-3'), direction: 'out' },
    ]);
    expect(res.matches.has(accountTxKey('sfin-1', 'TRN-1'))).toBe(false);
    expect(res.matches.has(accountTxKey('sfin-1', 'TRN-2'))).toBe(false);
    expect(res.matches.get(accountTxKey('sfin-1', 'TRN-3'))?.items).toEqual([BAGS]);
  });
});

describe('runSyncCore — Amazon Subscribe & Save per-item charges (#101)', () => {
  const origDelayMs = VALUATION_POLL.delayMs;
  const origAttempts = VALUATION_POLL.attempts;

  beforeEach(() => {
    VALUATION_POLL.delayMs = 1;
    VALUATION_POLL.attempts = 1;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-29T15:00:00Z'));
  });
  afterEach(() => {
    VALUATION_POLL.delayMs = origDelayMs;
    VALUATION_POLL.attempts = origAttempts;
    vi.useRealTimers();
  });

  it('labels both per-item charges from one shipped email and stays idempotent across syncs', async () => {
    const fh = createFakeHost({
      accountSet: {
        errors: [],
        accounts: [{
          id: 'sfin-card',
          name: 'Rewards Card',
          currency: 'USD',
          balance: '-46.89',
          'balance-date': epoch('2026-11-29T12:00:00Z'),
          transactions: [
            { id: 'TRN-1', posted: epoch('2026-11-27T12:00:00Z'), amount: '-27.26', description: 'AMAZON MKTPL*AA11' },
            { id: 'TRN-2', posted: epoch('2026-11-28T12:00:00Z'), amount: '-19.63', description: 'AMAZON MKTPL*BB22' },
          ],
        }],
      },
      mapping: { 'sfin-card': 'wf-card' },
      accountTypes: { 'wf-card': 'CREDIT_CARD' },
      accountNames: { 'wf-card': 'Rewards Card' },
      amazonLedger: ledgerOf([
        // Ordered email 15 days earlier (outside ±5-day window), shipped email at charge time.
        [shipment({ kind: 'ordered' }), '2026-11-12'],
        [shipment({ kind: 'shipped' }), '2026-11-27'],
      ]),
    });

    await runSyncCore(fh.host, fh.store, {});
    const expectedComments = [
      'AMAZON MKTPL*AA11 · Amazon: items — Paper Towels 12-Pack · TRN-1',
      'AMAZON MKTPL*BB22 · Amazon: items — Compostable Trash Bags · TRN-2',
    ];
    expect(fh.activities.get('wf-card')!.map((a) => a.comment).sort()).toEqual(expectedComments);
    expect(fh.amazon()['111-1000001-1000001|shipped|4689'].consumedItems).toEqual({
      '0': accountTxKey('sfin-card', 'TRN-1'),
      '1': accountTxKey('sfin-card', 'TRN-2'),
    });

    // Re-sync is completely idempotent.
    await runSyncCore(fh.host, fh.store, { force: true });
    expect(fh.activities.get('wf-card')!.map((a) => a.comment).sort()).toEqual(expectedComments);
  });

  it('produces identical results in either transaction order: a whole-order charge beats an unrelated per-item charge', async () => {
    const wholeShipment = shipment({
      totalCents: 3000,
      items: [
        { title: 'Item One', quantity: 1, unitCents: 1000 },
        { title: 'Item Two', quantity: 1, unitCents: 2000 },
      ],
    });
    const txs = [
      { id: 'TRN-10', posted: epoch('2026-11-27T12:00:00Z'), amount: '-10.00', description: 'AMAZON MKTPL*UNREL' },
      { id: 'TRN-30', posted: epoch('2026-11-27T12:00:00Z'), amount: '-30.00', description: 'AMAZON MKTPL*WHOLE' },
    ];

    const runOrder = async (orderedTxs: typeof txs) => {
      const fh = createFakeHost({
        accountSet: {
          errors: [],
          accounts: [{
            id: 'sfin-card', name: 'Rewards Card', currency: 'USD', balance: '-40.00',
            'balance-date': epoch('2026-11-29T12:00:00Z'), transactions: orderedTxs,
          }],
        },
        mapping: { 'sfin-card': 'wf-card' },
        accountTypes: { 'wf-card': 'CREDIT_CARD' },
        accountNames: { 'wf-card': 'Rewards Card' },
        amazonLedger: ledgerOf([[wholeShipment, '2026-11-27']]),
      });
      await runSyncCore(fh.host, fh.store, {});
      return {
        comments: fh.activities.get('wf-card')!.map((a) => a.comment).sort(),
        rec: fh.amazon()['111-1000001-1000001|shipped|3000'],
      };
    };

    const forward = await runOrder(txs);
    const reversed = await runOrder([...txs].reverse());
    expect(forward.comments).toEqual([
      'AMAZON MKTPL*UNREL · TRN-10',
      'AMAZON MKTPL*WHOLE · Amazon: items — Item One + Item Two · TRN-30',
    ]);
    expect(reversed.comments).toEqual(forward.comments);
    expect(forward.rec.consumedBy).toBe(accountTxKey('sfin-card', 'TRN-30'));
    expect(forward.rec.consumedItems).toBeUndefined();
    expect(reversed.rec).toEqual(forward.rec);
  });

  it('lets a purchase own the item and ignores a same-amount Amazon refund in either order', async () => {
    const txs = [
      { id: 'TRN-REF', posted: epoch('2026-11-27T12:00:00Z'), amount: '27.26', description: 'AMAZON MKTPL*REFUND' },
      { id: 'TRN-BUY', posted: epoch('2026-11-27T12:00:00Z'), amount: '-27.26', description: 'AMAZON MKTPL*PURCH' },
    ];
    for (const ordered of [txs, [...txs].reverse()]) {
      const fh = createFakeHost({
        accountSet: {
          errors: [],
          accounts: [{
            id: 'sfin-card', name: 'Rewards Card', currency: 'USD', balance: '0.00',
            'balance-date': epoch('2026-11-29T12:00:00Z'), transactions: ordered,
          }],
        },
        mapping: { 'sfin-card': 'wf-card' },
        accountTypes: { 'wf-card': 'CREDIT_CARD' },
        accountNames: { 'wf-card': 'Rewards Card' },
        amazonLedger: ledgerOf([[shipment(), '2026-11-27']]),
      });
      await runSyncCore(fh.host, fh.store, {});
      expect(fh.activities.get('wf-card')!.map((a) => a.comment).sort()).toEqual([
        'AMAZON MKTPL*PURCH · Amazon: items — Paper Towels 12-Pack · TRN-BUY',
        'AMAZON MKTPL*REFUND · TRN-REF',
      ]);
    }
  });

  it('applies late labels when the shipped email arrives after bare charges were imported, and respects noAmazonLabel per sibling', async () => {
    const k1 = accountTxKey('sfin-card', 'TRN-1');
    const fh = createFakeHost({
      accountSet: {
        errors: [],
        accounts: [{
          id: 'sfin-card', name: 'Rewards Card', currency: 'USD', balance: '-46.89',
          'balance-date': epoch('2026-11-29T12:00:00Z'),
          transactions: [
            { id: 'TRN-1', posted: epoch('2026-11-27T12:00:00Z'), amount: '-27.26', description: 'AMAZON MKTPL*AA11' },
            { id: 'TRN-2', posted: epoch('2026-11-28T12:00:00Z'), amount: '-19.63', description: 'AMAZON MKTPL*BB22' },
          ],
        }],
      },
      mapping: { 'sfin-card': 'wf-card' },
      accountTypes: { 'wf-card': 'CREDIT_CARD' },
      accountNames: { 'wf-card': 'Rewards Card' },
      existing: new Map([['wf-card', [
        { id: 'act-1', accountId: 'wf-card', activityType: 'WITHDRAWAL', date: '2026-11-27', amount: 27.26, comment: 'AMAZON MKTPL*AA11 · TRN-1', sourceGroupId: null },
        { id: 'act-2', accountId: 'wf-card', activityType: 'WITHDRAWAL', date: '2026-11-28', amount: 19.63, comment: 'AMAZON MKTPL*BB22 · TRN-2', sourceGroupId: null },
      ]]]),
      amazonLedger: ledgerOf([[shipment(), '2026-11-27']]),
      syncOverrides: setTxOverride(emptySyncOverrides(), k1, 'noAmazonLabel', new Date('2026-11-29T15:00:00Z')),
    });

    await runSyncCore(fh.host, fh.store, {});
    expect(fh.activities.get('wf-card')!.map((a) => a.comment).sort()).toEqual([
      'AMAZON MKTPL*AA11 · TRN-1',
      'AMAZON MKTPL*BB22 · Amazon: items — Compostable Trash Bags · TRN-2',
    ]);
    // Both items are consumed even though TRN-1 had noAmazonLabel.
    expect(fh.amazon()['111-1000001-1000001|shipped|4689'].consumedItems).toEqual({
      '0': k1,
      '1': accountTxKey('sfin-card', 'TRN-2'),
    });
  });
});
