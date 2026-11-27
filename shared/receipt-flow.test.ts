import { describe, it, expect } from 'vitest';
import {
  CHARGE_WINDOW_DAYS, DATE_CHECK_DAYS, dateLooksWrong, dayOf, DEFAULT_RECEIPT_MODEL, droppedByPrune, giftCardAccounts, modelHostUrlProblem, modelProblem, parseReceiptHostStatus, RECEIPT_LIMITS, confirmedFilings, giftAccountKey, giftCardWrite, matchingCharges,
  moveItem, newProposal, parseReceiptReaderConfig, parseReceiptState, parseReceiptTap, proposalRows, proposalRowsByPayment,
  pruneReceiptState, receiptFingerprint, receiptReaderConfigForEditing, renderCategoryPicker, renderGiftAccountPicker,
  renderChargePicker, renderItemPicker, renderProposal, splitLines, undoKeyboard, fullyCategorized, NO_CATEGORY,
  type ReceiptCategory, type ReceiptProposal, type ReceiptState,
  sameModelHost, storedReceiptReaderConfig,
} from './receipt-flow.js';
import { buildReceipt, type Receipt } from './receipt.js';
import type { SpendRow } from './wf-spending.js';
import { PENDING_SUFFIX } from './sync-core.js';

const NOW = new Date('2027-03-15T15:00:00Z');
const DAY = 86_400_000;
const UUID = (n: number) => `${String(n).padStart(8, '0')}-1111-2222-3333-444444444444`;

const CATS: ReceiptCategory[] = [
  { id: UUID(1), name: 'Groceries', parentId: null },
  { id: UUID(2), name: 'Home', parentId: null },
  { id: UUID(3), name: 'Lamps & Lighting', parentId: UUID(2) },
  { id: UUID(4), name: 'Gifts & Donations', parentId: null },
];

const receipt = (): Receipt => {
  const r = buildReceipt({
    store: 'Corner Market', date: '2027-03-14',
    lines: [
      { kind: 'item', text: 'BREAD', amount: '10.00' },
      { kind: 'item', text: 'LAMP', amount: '100.00', flag: 'A' },
      { kind: 'item', text: 'VASE', amount: '20.00', flag: 'A' },
    ],
    subtotal: '130.00', tax: '12.00', total: '102.00',
    taxLines: [{ flag: 'A', rate: '10%', amount: '12.00' }],
    payments: [{ label: 'Store gift card', amount: '40.00', kind: 'gift_card' }, { label: 'VISA', amount: '102.00' }],
  });
  if (!r.ok) throw new Error(r.problem);
  return r.receipt;
};
const proposal = (): ReceiptProposal => newProposal('abcd1234', receipt(), [UUID(1), UUID(3), UUID(4)], NOW);

describe('settings', () => {
  it('counts the reader as set up only when switched on with a host, trimming the host', () => {
    expect(parseReceiptReaderConfig(JSON.stringify({ enabled: true, url: ' http://mac.local:11434/ ', model: '' })))
      .toEqual({ enabled: true, url: 'http://mac.local:11434', provider: 'ollama', apiKey: '', model: DEFAULT_RECEIPT_MODEL });
    expect(parseReceiptReaderConfig(JSON.stringify({ enabled: false, url: 'http://x' }))).toBeNull();
    expect(parseReceiptReaderConfig(JSON.stringify({ url: ' ' }))).toBeNull();
    expect(receiptReaderConfigForEditing('not json')).toEqual({ enabled: true, url: '', provider: 'ollama', apiKey: '', model: DEFAULT_RECEIPT_MODEL });
  });
});

describe('the host check', () => {
  it('finds the model in the host\'s list, with or without a tag', () => {
    const tags = { models: [{ name: 'qwen2.5vl:32b' }, { name: 'llava:latest' }] };
    expect([modelProblem(tags, 'qwen2.5vl:32b'), modelProblem(tags, 'llava')]).toEqual([null, null]);
    expect(modelProblem(tags, 'qwen2.5vl:7b')).toMatch(/isn't installed.*ollama pull qwen2.5vl:7b/);
    expect(modelProblem('junk', 'm')).toMatch(/isn't installed/);
  });

  it('reads the stored status, and nothing from a damaged one', () => {
    expect(parseReceiptHostStatus(JSON.stringify({ checkedAt: 'x', error: null }))).toEqual({ checkedAt: 'x', error: null });
    expect(parseReceiptHostStatus('{')).toBeNull();
  });
});

describe('state', () => {
  it('reads a damaged secret as empty and drops malformed entries', () => {
    expect(parseReceiptState('{').queue).toEqual([]);
    const s = parseReceiptState(JSON.stringify({ queue: [{ fileId: 'f' }, { nope: 1 }], rates: [850, -1, 'x'], giftAccounts: [] }));
    expect([s.queue.length, s.rates, s.giftAccounts]).toEqual([1, [850], {}]);
  });

  it('forgets a week-old photo or proposal, keeps the newest of each list, and keeps what it learned', () => {
    const old = new Date(NOW.getTime() - 8 * DAY).toISOString();
    const s: ReceiptState = {
      ...parseReceiptState(null),
      queue: [{ fileId: 'a', fileUniqueId: 'a', receivedAt: old }, { fileId: 'b', fileUniqueId: 'b', receivedAt: NOW.toISOString() }],
      rates: Array.from({ length: RECEIPT_LIMITS.rates + 3 }, (_, n) => 100 + n),
      giftAccounts: { store: 'acct' },
    };
    const p = pruneReceiptState(s, NOW);
    expect(p.queue.map((q) => q.fileId)).toEqual(['b']);
    expect(p.rates).toHaveLength(RECEIPT_LIMITS.rates);
    expect(p.rates.at(-1)).toBe(100 + RECEIPT_LIMITS.rates + 2);
    expect(p.giftAccounts).toEqual({ store: 'acct' });
  });

  it('fingerprints a purchase by day, total and payments, in any order', () => {
    const a = receiptFingerprint({ date: '2027-03-14', payments: [{ kind: 'gift_card', label: 'x', cents: 1 }, { kind: 'card', label: 'y', cents: 2 }] });
    const b = receiptFingerprint({ date: '2027-03-14', payments: [{ kind: 'card', label: 'z', cents: 2 }, { kind: 'gift_card', label: 'w', cents: 1 }] });
    expect(a).toBe(b);
  });

  it('remembers a gift card account by store, or by the card name when no store was printed', () => {
    expect(giftAccountKey({ store: 'Corner  Market!', payments: [] })).toBe('corner market');
    expect(giftAccountKey({ store: '', payments: [{ kind: 'gift_card', label: 'Store Gift Card', cents: 1 }] })).toBe('store gift card');
  });
});

describe('the proposal', () => {
  it('carries each item with its tax, so the rows add up to what was paid', () => {
    const p = proposal();
    expect(p.items.map((i) => i.cents)).toEqual([1000, 11000, 2200]);
    expect(proposalRows(p).reduce((s, r) => s + r.cents, 0)).toBe(14200);
  });

  it('shows rows, payments and the tax basis, with Confirm, Change and Cancel', () => {
    const { text, keyboard } = renderProposal(proposal(), CATS, { duplicateOf: true });
    expect(text).toContain('*Home / Lamps & Lighting* — $110.00');
    expect(text).toContain('$40.00 by Store gift card → rows in the account that tracks it');
    expect(renderProposal(proposal(), CATS, { giftAccountName: 'Gift card cash' }).text).toContain('rows in Gift card cash');
    expect(text).toContain('from the rate printed');
    expect(text).toContain('same date, total and payments');
    expect(keyboard.inline_keyboard[0].map((b) => b.text)).toEqual(['✓ Confirm', '✎ Change', '✕ Cancel']);
  });

  it('leaves out whole rows, never half a line, past Telegram\'s limit', () => {
    const many = Array.from({ length: 80 }, (_, n): ReceiptCategory => ({ id: `cat-${n}`, name: `Category number ${n} with a long name`, parentId: null }));
    const p = { ...proposal(), items: many.map((c, n) => ({ text: `ITEM ${n} *SALE*`, cents: 100, categoryId: c.id })) };
    const { text } = renderProposal(p, many);
    expect(text.length).toBeLessThanOrEqual(3500);
    expect(text).toMatch(/…and \d+ more categories/);
    expect(text).toContain('Tax:');
  });

  it('moves one item and leaves the rest', () => {
    const moved = moveItem(proposal(), 2, UUID(1));
    expect(proposalRows(moved).map((r) => [r.categoryId, r.cents])).toEqual([[UUID(1), 3200], [UUID(3), 11000]]);
  });

  it('marks an item with no category and holds Confirm until it has one', () => {
    const p = moveItem(proposal(), 0, NO_CATEGORY);
    expect(renderProposal(p, CATS).text).toContain('*Needs a category* — $10.00');
    expect([fullyCategorized(p), fullyCategorized(proposal())]).toEqual([false, true]);
  });

  it('remembers what was confirmed, item by item, and which receipt taught it', () => {
    expect(confirmedFilings(proposal())[1]).toEqual({ text: 'LAMP', categoryId: UUID(3), receiptId: 'abcd1234' });
  });
});

describe('the buttons', () => {
  const p = proposal();
  const screens = [
    renderProposal(p, CATS),
    renderItemPicker(p, CATS, 0),
    renderCategoryPicker(p, 1, CATS, null),
    renderCategoryPicker(p, 1, CATS, UUID(2)),
    renderGiftAccountPicker(p, [{ id: UUID(9), name: 'Gift card cash' }]),
    renderChargePicker(p, [{ id: UUID(7), date: '2027-03-15T12:00:00+00:00', accountName: 'Card', absCents: 10200 } as SpendRow]),
    { keyboard: undoKeyboard(p.id) },
  ];
  const all = screens.flatMap((s) => s.keyboard.inline_keyboard.flat());

  it('fit Telegram\'s 64-byte limit and every one parses back', () => {
    for (const b of all) {
      expect(new TextEncoder().encode(b.callback_data).length).toBeLessThanOrEqual(64);
      expect(parseReceiptTap(b.callback_data)).not.toBeNull();
    }
  });

  it('open a parent that has subcategories, and offer the parent itself there', () => {
    const top = renderCategoryPicker(p, 1, CATS, null).keyboard.inline_keyboard.flat().map((b) => b.text);
    expect(top).toEqual(['Groceries', 'Home ›', 'Gifts & Donations', '« Back']);
    expect(parseReceiptTap(`cz:rc:pa:${p.id}:1:${UUID(2)}`)).toEqual({ kind: 'parent', id: p.id, n: 1, categoryId: UUID(2) });
    const home = renderCategoryPicker(p, 1, CATS, UUID(2)).keyboard.inline_keyboard.flat().map((b) => b.text);
    expect(home).toEqual(['Just Home', 'Lamps & Lighting', '« Back']);
  });

  it('page through a long receipt', () => {
    const many = { ...p, items: Array.from({ length: 10 }, (_, n) => ({ text: `ITEM ${n}`, cents: 100, categoryId: UUID(1) })) };
    const first = renderItemPicker(many, CATS, 0).keyboard.inline_keyboard;
    expect(first.at(-1)!.map((b) => b.text)).toEqual(['« Back', 'Next ›']);
    expect(renderItemPicker(many, CATS, 1).keyboard.inline_keyboard).toHaveLength(3);
  });

  it('refuses data that is not this flow\'s or is damaged', () => {
    expect(['cz:ok:x', 'cz:rc:', 'cz:rc:ok:', 'cz:rc:ch:id:x', 'cz:rc:set:id:1', 'cz:rc:zz:id'].map(parseReceiptTap)).toEqual([null, null, null, null, null, null]);
  });
});

describe('a date far from the day the photo was sent', () => {
  const at = (date: string, sentDay?: string) => ({ ...proposal(), date, ...(sentDay ? { sentDay } : {}) });

  it('is questioned only more than a day after the sent day or more than the window before it', () => {
    expect(DATE_CHECK_DAYS).toBe(30);
    expect([
      dateLooksWrong(at('2027-03-15', '2027-03-15')),
      dateLooksWrong(at('2027-02-13', '2027-03-15')),
      dateLooksWrong(at('2027-02-12', '2027-03-15')),
      dateLooksWrong(at('2027-03-16', '2027-03-15')),
      dateLooksWrong(at('2027-03-17', '2027-03-15')),
      dateLooksWrong(at('2024-03-12', '2027-03-15')),
      dateLooksWrong(at('2024-03-12')),
    ]).toEqual([false, false, true, false, true, true, false]);
  });

  it('shows a warning and a button for the sent day, and neither once the date fits', () => {
    const wrong = renderProposal(at('2024-03-12', '2027-03-15'), CATS);
    expect(wrong.text).toContain('⚠️ I read the date as 2024-03-12, but the photo was sent on 2027-03-15.');
    expect(wrong.keyboard.inline_keyboard[0]).toEqual([{ text: '📅 Use 2027-03-15', callback_data: 'cz:rc:sd:abcd1234' }]);
    expect(parseReceiptTap('cz:rc:sd:abcd1234')).toEqual({ kind: 'sent-day', id: 'abcd1234' });
    const fine = renderProposal(at('2027-03-14', '2027-03-15'), CATS);
    expect(fine.text).not.toContain('⚠️');
    expect(fine.keyboard.inline_keyboard).toHaveLength(1);
  });

  it('keeps the day the photo was sent on a new proposal, in the local calendar', () => {
    expect(newProposal('a', receipt(), [UUID(1), UUID(3), UUID(4)], NOW, '2027-03-15').sentDay).toBe('2027-03-15');
    expect(proposal()).not.toHaveProperty('sentDay');
    expect(dayOf(new Date(2027, 0, 5, 23, 59))).toBe('2027-01-05');
  });
});

describe('the writes', () => {
  const row = (over: Partial<SpendRow>): SpendRow => ({
    id: 'a1', date: '2027-03-15T12:00:00+00:00', accountId: 'card', accountName: 'Card', accountType: 'CREDIT_CARD',
    type: 'WITHDRAWAL', subtype: '', groupId: '', absCents: 10200, notes: '', filings: [], splits: [], ...over,
  });

  it('matches the card charge by amount, account and date, and skips one already split', () => {
    const rows = [
      row({}),
      row({ id: 'late', date: `2027-03-${14 + CHARGE_WINDOW_DAYS + 1}T12:00:00+00:00` }),
      row({ id: 'split', splits: [{ categoryId: 'c', absCents: 10200 }] }),
      row({ id: 'other-amount', absCents: 10201 }),
      row({ id: 'deposit', type: 'DEPOSIT' }),
      row({ id: 'brokerage', accountType: 'SECURITIES' }),
      row({ id: 'not-spending', accountId: 'elsewhere' }),
      row({ id: 'pending', notes: `CORNER MARKET${PENDING_SUFFIX}` }),
    ];
    expect(matchingCharges(rows, 10200, '2027-03-14', ['card', 'elsewhere']).map((r) => r.id)).toEqual(['a1', 'not-spending']);
    expect(matchingCharges(rows, 10200, '2027-03-14', ['card']).map((r) => r.id)).toEqual(['a1']);
    // Spending off: Wealthfolio refuses a split on every account, so nothing matches.
    expect(matchingCharges(rows, 10200, '2027-03-14', [])).toEqual([]);
  });

  it('offers a gift card only cash accounts the Spending page reads and no bank feed fills', () => {
    const accounts = [{ id: 'gift' }, { id: 'checking' }, { id: 'not-spending' }];
    expect(giftCardAccounts(accounts, ['gift', 'checking'], ['checking']).map((a) => a.id)).toEqual(['gift']);
  });

  it('splits the card payment into exact decimal lines that add up to the charge', () => {
    const [, card] = proposalRowsByPayment(proposal());
    const lines = splitLines(card);
    expect(lines.reduce((s, l) => s + Math.round(Number(l.amount) * 100), 0)).toBe(10200);
    expect(lines.every((l) => /^\d+\.\d{2}$/.test(l.amount) && l.taxonomyId === 'spending_categories')).toBe(true);
    expect(lines[0].note).toBe('BREAD');
  });

  it('adds one withdrawal for what the gift card paid, dated on the receipt', () => {
    const [gift] = proposalRowsByPayment(proposal());
    const write = giftCardWrite(proposal(), gift, 'gift-acct', 'USD');
    expect(Math.round((write.amount ?? 0) * 100)).toBe(4000);
    expect(write).toMatchObject({ accountId: 'gift-acct', activityType: 'WITHDRAWAL', symbol: { symbol: '$CASH-USD' }, currency: 'USD' });
    expect(write.comment).toMatch(/^Corner Market: BREAD/);
    expect(write.activityDate.startsWith('2027-03-14')).toBe(true);
  });
});

describe('modelHostUrlProblem', () => {
  it('accepts an http or https address with a host, and says what is wrong otherwise', () => {
    expect(modelHostUrlProblem('http://192.168.1.20:11434')).toBeNull();
    expect(modelHostUrlProblem(' https://models.example.test ')).toBeNull();
    expect(modelHostUrlProblem('192.168.1.20:11434')).toMatch(/http:\/\/ or https:\/\//);
    expect(modelHostUrlProblem('htp//192.168.1.20')).toMatch(/full address/);
    expect(modelHostUrlProblem('ftp://192.168.1.20')).toMatch(/must start with/);
  });
});

describe('droppedByPrune', () => {
  it('lists the photos and waiting receipts a prune dropped, not the ones it kept', () => {
    const old = new Date(NOW.getTime() - 8 * DAY).toISOString();
    const s = parseReceiptState(JSON.stringify({
      queue: [{ fileId: 'f1', fileUniqueId: 'old', receivedAt: old }, { fileId: 'f2', fileUniqueId: 'new', receivedAt: NOW.toISOString() }],
      waiting: [{ id: 'w-old', items: [], createdAt: old, confirmedAt: old }, { id: 'w-new', items: [], createdAt: old, confirmedAt: NOW.toISOString() }],
    }));
    const d = droppedByPrune(s, pruneReceiptState(s, NOW));
    expect([d.queue.map((q) => q.fileUniqueId), d.waiting.map((p) => p.id)]).toEqual([['old'], ['w-old']]);
  });
});

describe('settings: OpenAI-compatible host', () => {
  it('reads a saved config without a provider as Ollama, with no key', () => {
    expect(receiptReaderConfigForEditing(JSON.stringify({ url: 'http://192.168.1.20:11434', model: '' })))
      .toEqual({ enabled: true, url: 'http://192.168.1.20:11434', provider: 'ollama', apiKey: '', model: DEFAULT_RECEIPT_MODEL });
    expect(receiptReaderConfigForEditing('not json'))
      .toEqual({ enabled: true, url: '', provider: 'ollama', apiKey: '', model: DEFAULT_RECEIPT_MODEL });
  });

  it('keeps an OpenAI host with its key, trimmed, and reads any other provider as Ollama', () => {
    expect(receiptReaderConfigForEditing(JSON.stringify({ url: 'http://192.168.1.20:8000', provider: 'openai', model: 'example-vl-model', apiKey: ' test-key-123 ' })))
      .toEqual({ enabled: true, url: 'http://192.168.1.20:8000', provider: 'openai', apiKey: 'test-key-123', model: 'example-vl-model' });
    expect(receiptReaderConfigForEditing(JSON.stringify({ provider: 'mistral' })).provider).toBe('ollama');
    expect(receiptReaderConfigForEditing(JSON.stringify({ provider: 'openai', apiKey: 42 })).apiKey).toBe('');
  });

  it('needs a model on an OpenAI host, but fills in the Ollama default', () => {
    expect(parseReceiptReaderConfig(JSON.stringify({ url: 'http://192.168.1.20:8000', provider: 'openai', model: '   ' }))).toBeNull();
    expect(parseReceiptReaderConfig(JSON.stringify({ url: 'http://192.168.1.20:11434', model: '' })))
      .toEqual({ enabled: true, url: 'http://192.168.1.20:11434', provider: 'ollama', apiKey: '', model: DEFAULT_RECEIPT_MODEL });
  });

  it('strips a pasted /v1 from an OpenAI host, not from an Ollama one', () => {
    expect(parseReceiptReaderConfig(JSON.stringify({ url: 'https://host:8000/v1/', provider: 'openai', model: 'example-vl-model' }))?.url).toBe('https://host:8000');
    expect(parseReceiptReaderConfig(JSON.stringify({ url: 'https://host:8000/v1', provider: 'openai', model: 'example-vl-model' }))?.url).toBe('https://host:8000');
    expect(parseReceiptReaderConfig(JSON.stringify({ url: 'http://192.168.1.20:11434/v1', provider: 'openai', model: 'example-vl-model' }))?.url).toBe('http://192.168.1.20:11434');
    expect(parseReceiptReaderConfig(JSON.stringify({ url: 'http://192.168.1.20:11434/v1', model: 'm' }))?.url).toBe('http://192.168.1.20:11434/v1');
  });

  it('checks the OpenAI model list by exact id, and a missing or odd list as empty', () => {
    const models = { data: [{ id: 'example-vl-model' }, { id: 'gpt-4o' }] };
    expect(modelProblem(models, 'example-vl-model', 'openai')).toBeNull();
    expect(modelProblem(models, 'example-vl:32b', 'openai')).toBe("example-vl:32b isn't available on the model host");
    expect([modelProblem({ data: [] }, 'm', 'openai'), modelProblem('junk', 'm', 'openai'), modelProblem({ data: 'nope' }, 'm', 'openai')]).toEqual([
      "m isn't available on the model host",
      "m isn't available on the model host",
      "m isn't available on the model host",
    ]);
  });

  it('still checks the Ollama list by name and tag with the two-argument call', () => {
    const tags = { models: [{ name: 'qwen2.5vl:32b' }] };
    expect(modelProblem(tags, 'qwen2.5vl:32b')).toBeNull();
    expect(modelProblem(tags, 'llava')).toMatch(/isn't installed.*ollama pull llava/);
  });
});

describe('the saved key stays with its address', () => {
  const prev = JSON.stringify({ enabled: true, provider: 'openai', url: 'http://192.168.1.20:8000', model: 'm', apiKey: 'test-key-123' });
  const settings = (url: string) => ({ enabled: true, provider: 'openai' as const, url, model: 'm' });
  const keyOf = (json: string) => (JSON.parse(json) as { apiKey: string }).apiKey;

  it('keeps the key for the same address, written with or without a trailing slash or /v1', () => {
    for (const url of ['http://192.168.1.20:8000', ' http://192.168.1.20:8000/ ', 'http://192.168.1.20:8000/v1', 'HTTP://192.168.1.20:8000/v1/']) {
      expect(keyOf(storedReceiptReaderConfig(settings(url), { kind: 'keep' }, prev))).toBe('test-key-123');
    }
  });

  it('drops a kept key when the address names another host, port or scheme', () => {
    for (const url of ['http://192.168.1.21:8000', 'http://192.168.1.20:8001', 'https://192.168.1.20:8000', 'http://192.168.1.20:8000/other']) {
      expect(keyOf(storedReceiptReaderConfig(settings(url), { kind: 'keep' }, prev))).toBe('');
    }
  });

  it('a key typed with the new address is saved for it', () => {
    expect(keyOf(storedReceiptReaderConfig(settings('http://192.168.1.21:8000'), { kind: 'set', key: 'test-key-456' }, prev))).toBe('test-key-456');
  });

  it('sameModelHost compares addresses as the companion calls them', () => {
    expect(sameModelHost('http://a:8000/v1/', 'http://A:8000')).toBe(true);
    expect(sameModelHost('http://a:8000', 'http://b:8000')).toBe(false);
  });
});

describe('an address with a user name or password', () => {
  it('is refused by the card and never used by the companion', () => {
    expect(modelHostUrlProblem('http://user:secret@192.168.1.20:8000')).toMatch(/user name and password/);
    expect(modelHostUrlProblem('http://user@192.168.1.20:8000')).toMatch(/user name and password/);
    expect(parseReceiptReaderConfig(JSON.stringify({ enabled: true, url: 'http://user:secret@192.168.1.20:11434', model: 'm' }))).toBeNull();
    expect(parseReceiptReaderConfig(JSON.stringify({ enabled: true, url: 'http://192.168.1.20:11434', model: 'm' }))).not.toBeNull();
  });
});
