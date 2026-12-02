# Amazon charges from item names — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Amazon's November 2026 emails name no category. Read their item titles, quantities and unit prices instead, write
the titles into the matched charge's note, and (with the receipt reader's model) file the charge under its items'
categories, split by price when they differ — announced in Telegram with a Change button, logged, and undoable.

**Architecture:** `shared/amazon.ts` gains an item reader that runs after the old category reader; item records flow
through the ledger into `amazonDescription`'s new `· Amazon: items — …` note, which both hosts' sync already writes. A
new companion sweep (`companion/src/amazon-items-filing.ts`) runs after the label filer, takes each charge's items from
its consumed ledger record, resolves categories (remembered corrections, then the receipt host's new `categorizeItems`),
and assigns or splits; a new menu (`companion/src/amazon-items-menu.ts`) sends the notice and handles Change, and a new
change kind `amazon-items-filed` is undone by the shared runner with companion-only split operations.

**Tech Stack:** TypeScript (strict), vitest (root: jsdom + `src/test-setup.ts`; companion: node), React 18 add-on,
Node companion, node:sqlite.

**Spec:** `docs/superpowers/specs/2026-12-01-amazon-item-names-design.md` (commit ab02610)

---

## Global Constraints

- Note marker text: ` · Amazon: items — ` (label part `items — `); a note lists at most **3** titles, each cut at a word
  boundary to **60** characters, then `+ N more`.
- In a note title, `·`, `|`, line breaks and control characters (`\u0000-\u001f`, `\u007f`) become `-`.
- A ledger record's item title is capped at **150** characters (`AMAZON_ITEM_TITLE_MAX`).
- Usable prices for a split: every item has a price and `0.75 × charge ≤ Σ unitCents × quantity ≤ charge`
  (`USABLE_PRICE_FLOOR = 0.75`, the cap is 100%). Otherwise one `assign` to the most expensive line's category
  (`unitCents × quantity`; the first item when no price is readable).
- **3** unusable model answers per charge (`AMAZON_ITEM_MAX_ATTEMPTS`), then the charge is left for the person.
- Secrets: `amazon_item_filings` (`ItemFiling[]`, newest **200** kept; written by Telegram Change and Undo/Redo, read by
  the filer) and `amazon_item_attempts` (`Record<txKey, number>`; written only by the filer, pruned to the tx keys seen
  in the current sweep).
- `AmazonMailConfig.itemCategoriesFromModel?: boolean`, default **true** (absent = on).
- `AMAZON_ITEMS_SINCE = '1.80.0'` in `shared/version.ts`; `SIMPLEFIN_SYNC_VERSION` stays `1.79.0` (no release here).
- Change kind `amazon-items-filed`; `ChangeActor` is `'auto' | 'you'`; `before`/`after` are filing shapes
  `{ categoryId, categoryName }` | `{ lines: [{ categoryId, categoryName, cents }] }` | none
  (`{ categoryId: null, categoryName: null }`).
- Redaction stand-ins: greeting `Jordan,`; delivery line `Jordan - SPRINGFIELD, IL`; order numbers
  `111-0000001-0000001`, `111-0000002-0000002`, … in order of appearance, shared across one message's subject, plain and
  HTML copies.
- Telegram: callbacks under `cz:ai:` (the categorize prefix `cz:` + `ai:`); at most **5** Change buttons; **50**
  sessions (oldest dropped); category pages of **8** (`RECEIPT_PAGE_SIZE`); stale tap answer
  `That notice has expired — change it in Wealthfolio`.
- Every commit message ends with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Code in `shared/` and `src/` targets ES2020 (no `replaceAll`, `.at()`, `Object.hasOwn`). `shared/` and `src/` tests
  are type-checked by `npm run type-check`; companion tests are not, but keep them typed.
- **Machine load (hard rule):** Nick's M4 overheats. Every vitest run is `nice npx vitest run --maxWorkers=2 <files>`
  (companion runs from `companion/`, never with `--root`); `tsc`/builds run under `nice`. Run only the task's test
  files during steps; the full suites once, at the end.
- **Gates (end of plan):** `nice npx vitest run --maxWorkers=2` (root) · `(cd companion && nice npx vitest run
  --maxWorkers=2)` · `nice npm run type-check` · `nice npm --prefix companion run build`. Then every new or changed
  test file once more with the date forced to 2027 (a throwaway setup file, see Task 12 Step 6).

## Review Focus

Inputs the spec implies but a happy-path test would miss. Each is pinned by the named test.

1. **An item line before the first `Order #`** voids the reading (nothing can say which order it belongs to) — Task 3,
   `voids the reading when an item comes before the first order number`.
2. **A title containing `|` or `·`** is kept whole in the ledger (only a trailing ` | ...` is dropped), and becomes `-`
   in the note so the CLI fallback's `|` split and the ` · ` note separators survive — Task 3 `keeps a "|" or "·" inside
   a title`, Task 4 `turns "·", "|", line breaks and control characters into "-"`.
3. **Prices summing above the charge** (a discount on an unknown item: `$63.90` against `$59.54`) file the whole charge
   under the biggest item's category, never a split — Task 7 `falls back to the biggest item when the prices come to
   more than the charge`.
4. **The model host going down mid-sweep** is `down`, not "unusable": the charge waits, no attempt is counted, and the
   sweep asks nothing more — Task 5 `is 'down', not unusable, when the host goes away mid-answer`, Task 7 `leaves
   charges for the next sync while the model is down, counting no attempt and asking only once`.
5. **A charge whose ledger record was pruned** (or that has no tx key) is left alone: no model call, no attempt, no
   write — Task 7 `leaves a charge whose ledger record is gone, or that has no tx key`.

## Verified counts

Every task was applied in order on a scratch clone of `feat/amazon-items` (2026-12-02): each Step 2 failed for the
stated reason and each Step 4 passed with the stated counts (they are in the steps).

| Gate | Before (after minus the new tests; not re-run, per the machine-load rule) | After Task 12 |
|---|---|---|
| Root `nice npx vitest run --maxWorkers=2` | 219 files / 4912 tests | 220 files / 4973 tests, all passed |
| Companion `(cd companion && nice npx vitest run --maxWorkers=2)` | 79 files / 1794 tests | 81 files / 1836 tests, all passed |
| `nice npm run type-check` | clean | clean |
| `nice npm --prefix companion run build` | clean | clean |
| Changed files with the date forced to 2027 (Task 12 Step 6) | — | root 13 files / 422, companion 8 files / 631, all passed |

New tests: 61 root (T1 9, T3 21, T4 9, T6 4, T7 4, T8 8, T11 6), 42 companion (T2 2, T4 1, T5 6, T7 18, T8 3, T9 9,
T10 3).

---

## Task 1: Redact the new emails' greeting, delivery line and order numbers

**Files:**
- Modify: `shared/amazon-sample.ts`
- Test: `shared/amazon-sample.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: `redactAmazonText(text: string, orders?: Map<string, string>): string` (the map carries order-number
  stand-ins across calls); `toAmazonMailSample` shares one map across subject → plain → HTML.

- [ ] **Step 1: Write the failing tests** (append inside `describe('redactAmazonText', …)` and
  `describe('toAmazonMailSample', …)`):

```ts
  it('replaces the first name in a "<name>, your…" greeting', () => {
    expect(redactAmazonText('Alex, your Black Friday Deals package is on the way!'))
      .toBe('Jordan, your Black Friday Deals package is on the way!');
    expect(redactAmazonText('Alex Rivera, you scored some great Cyber Monday Deals!'))
      .toBe('Jordan, you scored some great Cyber Monday Deals!');
    // The old form keeps its greeting word.
    expect(redactAmazonText('  Hello Alex, your refund is on its way')).toBe('  Hello Jordan, your refund is on its way');
  });

  // Why #96's delivery line slipped through is unknown (the sample removed it), so each candidate cause is covered.
  it.each([
    ['a no-break space', 'Alex\u00a0- LOUISVILLE, KY'],
    ['an en dash', 'Alex – LOUISVILLE, KY'],
    ['an em dash', 'Alex — LOUISVILLE, KY'],
    ['a trailing link', 'Alex - LOUISVILLE, KY<https://www.amazon.com/gp/r.html?ref=x>'],
    ['a trailing country', 'Alex - LOUISVILLE, KY United States'],
    ['a ZIP and a country', 'Alex Rivera - Louisville, KY 40202, United States'],
  ])('finds a delivery line with %s', (_name, line) => {
    expect(redactAmazonText(`Arriving tomorrow\n${line}\nOrder #`)).toBe('Arriving tomorrow\nJordan - SPRINGFIELD, IL\nOrder #');
  });

  it('replaces each order number with a numbered stand-in, the same one each time it appears', () => {
    expect(redactAmazonText('Order # 113-1234567-7654321\nOrder # 114-7654321-1234567\nsee 113-1234567-7654321'))
      .toBe('Order # 111-0000001-0000001\nOrder # 111-0000002-0000002\nsee 111-0000001-0000001');
  });
```

```ts
  it('gives an order number one stand-in across the subject and both copies', () => {
    const s = toAmazonMailSample({ date: 'd', parts: {
      subject: 'Your order 113-2222222-3333333',
      plain: 'Order # 114-4444444-5555555\nOrder # 113-2222222-3333333',
      html: 'Order #\n114-4444444-5555555',
    } });
    expect([s.subject, s.plain, s.html]).toEqual([
      'Your order 111-0000001-0000001',
      'Order # 111-0000002-0000002\nOrder # 111-0000001-0000001',
      'Order #\n111-0000002-0000002',
    ]);
  });
```

- [ ] **Step 2: Run and see them fail.** `nice npx vitest run --maxWorkers=2 shared/amazon-sample.test.ts`
  Expected: FAIL — 9 failed | 11 passed (the greeting keeps `Alex`, none of the six delivery lines match, order numbers
  are untouched).

- [ ] **Step 3: Implement** in `shared/amazon-sample.ts`:
  - Normalise U+00A0 to a space right after `INVISIBLE_MARKS`.
  - `DELIVERY_LINE` accepts an en or em dash and an optional tail:
    `/^(\s*)\S[^\n]{0,60}? [-–—] [^\n,]{2,40}, [A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?(?:,?[ \t]+[A-Za-z][A-Za-z .]{1,30})?[ \t]*(?:<[^>\n]*>?)?[ \t]*$/gm`
  - New `NAME_GREETING = /^([ \t]*)(?![ \t])(?!(?:Hello|Hi|Dear)\s)[^,\n]{1,40}(?=,[ \t]*your?\b)/gim`, replaced with
    `'$1Jordan'` after `GREETING`.
  - New `ORDER_NUMBER = /\b\d{3}-\d{7}-\d{7}\b/g`, replaced last:
```ts
    .replace(ORDER_NUMBER, (id) => {
      let standIn = orders.get(id);
      if (!standIn) {
        const n = String(orders.size + 1).padStart(7, '0');
        standIn = `111-${n}-${n}`;
        orders.set(id, standIn);
      }
      return standIn;
    });
```
  - `redactAmazonText(text: string, orders: Map<string, string> = new Map())`.
  - `toAmazonMailSample` makes one `Map`, redacts the subject first, then plain, then HTML with it.
  - Rewrite the module comment's last paragraph: order numbers are replaced by numbered stand-ins that stay the same
    across one message's subject and copies, so a pasted sample still parses as one order.

- [ ] **Step 4: Run and see them pass.**
  `nice npx vitest run --maxWorkers=2 shared/amazon-sample.test.ts shared/venmo.test.ts`
  Expected: PASS — 42 passed: amazon-sample 20, venmo 22 (it redacts through the same function; unchanged).

- [ ] **Step 5: Commit.**
  `git add shared/amazon-sample.ts shared/amazon-sample.test.ts`
  `git commit -m "Amazon samples: redact the new greeting, delivery line variants and order numbers (#96)"`

---

## Task 2: `htmlToText` writes each image's alt text as a `[alt]` line

**Files:**
- Modify: `companion/src/amazon-mail.ts` (`htmlToText`)
- Test: `companion/src/amazon-mail.test.ts`

**Interfaces:**
- Produces: `htmlToText(html)` emits `\n[<alt>]\n` for every `<img>` with a non-empty `alt` (double or single quoted,
  whitespace collapsed, entities decoded with the rest); no line for an empty or missing alt.

- [ ] **Step 1: Write the failing tests** (inside `describe('htmlToText', …)`):

```ts
  it("writes an image's alt text as its own [bracketed] line, as Outlook's text copy does", () => {
    // #96: only the product image's alt text carries the whole title; the visible line is cut short.
    const html = '<tr><td><a href="https://www.amazon.com/gp/r.html?x=1"><img src="https://m.media-amazon.com/i.jpg" '
      + 'alt="Lands&#39; End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium" width="90"></a></td>'
      + '<td><a href="https://www.amazon.com/gp/r.html?x=2">Lands&#39; End Waterproof Insulated W...</a><br>Quantity: 1<br>'
      + '<span>$</span><span>50</span><span>98</span></td></tr>';
    expect(htmlToText(html).split('\n').map((l) => l.trim()).filter(Boolean)).toEqual([
      "[Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium]",
      "Lands' End Waterproof Insulated W...",
      'Quantity: 1',
      '$', '50', '98',
    ]);
  });

  it('writes no line for an image without alt text, and reads single-quoted alts', () => {
    const html = '<img src="spacer.gif" alt=""><img src="logo.png"><img alt=\'Box &amp; Bag\' src="b.jpg"><p>Order #</p>';
    expect(htmlToText(html).split('\n').map((l) => l.trim()).filter(Boolean)).toEqual(['[Box & Bag]', 'Order #']);
  });
```

- [ ] **Step 2: Run and see them fail.** `cd companion && nice npx vitest run --maxWorkers=2 src/amazon-mail.test.ts`
  Expected: FAIL — 2 failed | 23 passed (no bracketed lines are written).

- [ ] **Step 3: Implement** before the generic tag replace in `htmlToText`:

```ts
/** `<img … alt="…">`; group 1 or 2 is the alt text. */
const IMG_ALT = /<img\b[^>]*?\salt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
// in htmlToText, after the script/style replace:
    .replace(IMG_ALT, (_m, dq?: string, sq?: string) => {
      const alt = (dq ?? sq ?? '').replace(/\s+/g, ' ').trim();
      return alt ? `\n[${alt}]\n` : '\n';
    })
```
  Extend the doc comment: Outlook's own text copy writes alts this way and #96's titles live only there.

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS — 25 passed.

- [ ] **Step 5: Commit.**
  `git add companion/src/amazon-mail.ts companion/src/amazon-mail.test.ts`
  `git commit -m "Amazon mail: write each image's alt text as a [alt] line (#96)"`

---

## Task 3: Read the new layout — items, quantities, unit prices, the total

**Files:**
- Modify: `shared/amazon.ts`
- Create: `shared/__fixtures__/amazon-emails/2026-11-27-shipped-boots-outlook.json`,
  `shared/__fixtures__/amazon-emails/2026-11-27-shipped-boots-html.json`,
  `shared/__fixtures__/amazon-emails/2026-11-30-ordered-totes-outlook.json`,
  `shared/__fixtures__/amazon-emails/2026-11-30-ordered-totes-html.json`
- Test: `shared/amazon.test.ts`, `shared/amazon-fixtures.test.ts` (unchanged; it picks the new files up)

**Interfaces:**
- Produces:
  ```ts
  export interface AmazonItem { title: string; quantity: number; unitCents: number | null }
  export const AMAZON_ITEM_TITLE_MAX = 150;
  // AmazonOrderRecord gains: items?: AmazonItem[]   (labels: [] and itemCount = Σ quantity for such a record)
  ```
  `parseAmazonEmail`/`classifyAmazonEmail` return item records (`status: 'orders'`) for the new layout; the old reader
  runs first and wins whenever a copy has a category line.

- [ ] **Step 1: Write the failing tests.** Add `classifyAmazonEmail` to the existing import if missing, then append:

```ts
describe('the November 2026 layout: item titles and no category line (#96)', () => {
  // Since ~2026-11-17 the emails name no category. They still carry the order
  // number, each item's title (whole only in the image's alt text), its
  // quantity and unit price, and the total.
  const BOOTS = "Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium";
  const SHIPPED = [
    'Jordan, your Black Friday Deals package is on the way!',
    'Order # 111-0000001-0000001',
    'Track package<https://www.amazon.com/gp/r.html',
    `[${BOOTS}]<https://www.amazon.com/gp/r.html`,
    'Quantity: 1',
    '$5098',
    'Total   $55.62',
  ];
  const read = (lines: string[], subject = 'Shipped: "Lands\' End Waterproof..."') => parseAmazonEmail({ subject, plain: lines.join('\n') });

  it('reads the order, the full title from the bracketed line, the quantity and the unit price', () => {
    expect(read(SHIPPED)).toEqual([{
      orderId: '111-0000001-0000001', kind: 'shipped', totalCents: 5562, itemCount: 1, labels: [],
      items: [{ title: BOOTS, quantity: 1, unitCents: 5098 }],
    }]);
  });

  it('counts every unit of every item, and drops a trailing " | ..." from a title', () => {
    const [order] = read([
      'Order # 111-0000001-0000001',
      '[SCOUT Bagette Market Tote - Large Reusable Grocery Bag - Nantucket Navy | ...]<https://www.amazon.com/gp/r.html',
      'Quantity: 3', '$2450',
      '[SCOUT 3 Boys Zip Tote - Large Utility Tote, Zips Shut- Montauk Mint | ...]<https://www.amazon.com/gp/r.html',
      'Quantity: 1', '$4830',
      'Grand Total:    $132.89',
    ], 'Ordered: "SCOUT 3 Boys Zip Tote -..." and 3 more items');
    expect(order).toMatchObject({ kind: 'ordered', totalCents: 13289, itemCount: 4, labels: [] });
    expect(order.items).toEqual([
      { title: 'SCOUT Bagette Market Tote - Large Reusable Grocery Bag - Nantucket Navy', quantity: 3, unitCents: 2450 },
      { title: 'SCOUT 3 Boys Zip Tote - Large Utility Tote, Zips Shut- Montauk Mint', quantity: 1, unitCents: 4830 },
    ]);
  });

  it('keeps a "|" or "·" inside a title', () => {
    const [order] = read(['Order # 111-0000001-0000001', '[Anker | 3-Pack · USB-C Cable]', 'Quantity: 1', '$1299', 'Total $13.99']);
    expect(order.items![0].title).toBe('Anker | 3-Pack · USB-C Cable');
  });

  it.each([
    ['$50.98', ['$50.98']],
    ['50.98 USD', ['50.98 USD']],
    ['three lines, as the HTML writes it', ['$', '50', '98']],
  ])('reads a unit price written as %s', (_name, price) => {
    expect(read([...SHIPPED.slice(0, 5), ...price, 'Total $55.62'])[0].items![0].unitCents).toBe(5098);
  });

  it('reads no price from three lines whose last is not exactly two digits, nor from past the total', () => {
    expect(read([...SHIPPED.slice(0, 5), '$', '50', '9', 'Total $55.62'])[0].items![0].unitCents).toBeNull();
    // The Sept layout puts the total's amount on the line after `Grand Total:`.
    expect(read([...SHIPPED.slice(0, 5), 'Grand Total:', '$55.62'])[0].items![0].unitCents).toBeNull();
  });

  it("falls back to the visible title line, without its link and its '...', when there is no bracketed line", () => {
    const [order] = read([
      'Order # 111-0000001-0000001', 'Track package<https://www.amazon.com/gp/r.html',
      "Lands' End Waterproof Insulated W...<https://www.amazon.com/gp/r.html", 'Quantity: 1', '$5098', 'Total $55.62',
    ]);
    expect(order.items![0].title).toBe("Lands' End Waterproof Insulated W");
  });

  it("never takes the shipment tracker's brackets for a title", () => {
    const [order] = read([
      'Order # 111-0000001-0000001', '[Header for shipment tracker]', '[Completed] Ordered  [Pending] Shipped', '[Pending]',
      'SCOUT Tote...', 'Quantity: 1', '$4830', 'Total $52.00',
    ]);
    expect(order.items![0].title).toBe('SCOUT Tote');
  });

  it('takes no title from above the order number', () => {
    expect(classifyAmazonEmail({
      subject: 'Shipped: "x"', plain: ['[Boots]', 'Order # 111-0000001-0000001', 'Quantity: 1', '$5098', 'Total $55.62'].join('\n'),
    }).status).toBe('unrecognised');
  });

  it('voids the reading when an item comes before the first order number', () => {
    expect(classifyAmazonEmail({
      subject: 'Shipped: "x"', plain: ['[Boots]', 'Quantity: 1', '$5098', ...SHIPPED.slice(1)].join('\n'),
    }).status).toBe('unrecognised');
  });

  it('caps a title at 150 characters', () => {
    const [order] = read(['Order # 111-0000001-0000001', `[${'x'.repeat(200)}]`, 'Quantity: 1', '$100', 'Total $1.07']);
    expect(order.items![0].title).toBe('x'.repeat(150));
  });

  it('refuses an email whose copies state different totals', () => {
    expect(classifyAmazonEmail({
      subject: 'Shipped: "x"', plain: SHIPPED.join('\n'), html: 'Order #\n111-0000001-0000001\nTotal\n$56.62',
    }).status).toBe('unrecognised');
  });

  it('reads each order of a two-order email, each with its own total', () => {
    const orders = read([
      'Order # 111-0000001-0000001', '[Boots]', 'Quantity: 1', '$5098', 'Total $55.62',
      'Order # 111-0000002-0000002', '[Socks]', 'Quantity: 2', '$999', 'Total $21.38',
    ]);
    expect(orders.map((o) => [o.orderId, o.totalCents, o.items!.map((i) => i.title)])).toEqual([
      ['111-0000001-0000001', 5562, ['Boots']], ['111-0000002-0000002', 2138, ['Socks']],
    ]);
  });

  it('reads nothing from a two-order email when one order states no total', () => {
    expect(read([
      'Order # 111-0000001-0000001', '[Boots]', 'Quantity: 1', '$5098', 'Total $55.62',
      'Order # 111-0000002-0000002', '[Socks]', 'Quantity: 2', '$999',
    ])).toEqual([]);
  });

  it('leaves the old layout to the old reader: a category line wins', () => {
    expect(parseAmazonEmail({
      subject: 'Shipped 1 item: Hair Care',
      html: ['1 Hair Care item', 'Order # 113-2704312-9904237', '[Shampoo]', 'Quantity: 1', '$1080', 'Total $10.80'].join('\n'),
    })).toEqual([{ orderId: '113-2704312-9904237', kind: 'shipped', totalCents: 1080, itemCount: 1, labels: ['Hair Care'] }]);
  });

  it('reports such an email as orders, so it is marked read', () => {
    expect(classifyAmazonEmail({ subject: 'Shipped: "Lands\' End Waterproof..."', plain: SHIPPED.join('\n') }).status).toBe('orders');
  });
});
```

  Fixtures (the reporter's two samples, already scrubbed, as the redactor now writes them — each as its Outlook plain
  copy and as a synthetic HTML-as-text copy built the way `htmlToText` now reads Amazon's HTML):

  `2026-11-27-shipped-boots-outlook.json`
```json
{
  "note": "Issue #96 (InvestorGadget), Outlook.com-forwarded plain copy of a Shipped notice, redacted as the card now redacts. Since ~2026-11-17: no category line; the title is whole only in the bracketed image alt; the unit price has no decimal point.",
  "subject": "Shipped: \"Lands' End Waterproof...\"",
  "plain": [
    "From: Amazon.com <shipment-tracking@amazon.com>",
    "Subject: Shipped: \"Lands' End Waterproof...\"",
    "Jordan, your Black Friday Deals package is on the way!",
    "Arriving tomorrow",
    "Jordan - SPRINGFIELD, IL",
    "Order # 111-0000001-0000001",
    "Track package<https://www.amazon.com/gp/r.html",
    "[Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium]<https://www.amazon.com/gp/r.html",
    "Quantity: 1",
    "$5098",
    "Total   $55.62"
  ],
  "html": [],
  "expect": {
    "status": "orders",
    "orders": [{
      "orderId": "111-0000001-0000001", "kind": "shipped", "totalCents": 5562, "itemCount": 1, "labels": [],
      "items": [{ "title": "Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium", "quantity": 1, "unitCents": 5098 }]
    }]
  }
}
```

  `2026-11-27-shipped-boots-html.json`: the same `subject` and `expect`, `"plain": []`, and
```json
  "html": [
    "[Amazon]", "Your Orders", "Your Account", "Buy Again",
    "Jordan, your Black Friday Deals package is on the way!",
    "[Completed]", "Ordered", "[Completed]", "Shipped", "[Pending]", "Out for delivery", "[Pending]", "Delivered",
    "Arriving tomorrow", "Jordan - SPRINGFIELD, IL",
    "Order #", "111-0000001-0000001", "Track package",
    "[Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium]",
    "Lands' End Waterproof Insulated W...",
    "Quantity: 1", "$", "50", "98",
    "Total", "$55.62",
    "View related transactions in", "Your Transactions", "."
  ]
```
  with `"note": "Synthetic HTML-as-text copy of issue #96's Shipped notice, built as htmlToText now reads Amazon's HTML: [alt] lines, the price in three nodes, the visible title cut short."`

  `2026-11-30-ordered-totes-outlook.json`
```json
{
  "note": "Issue #96 (InvestorGadget), Outlook.com-forwarded plain copy of an order confirmation, redacted as the card now redacts. Four items (3 + 1), no category line; the Grand Total covers every package, so no single charge matches it.",
  "subject": "Ordered: \"SCOUT 3 Boys Zip Tote -...\" and 3 more items",
  "plain": [
    "From: Amazon.com <auto-confirm@amazon.com>",
    "Subject: Ordered: \"SCOUT 3 Boys Zip Tote -...\" and 3 more items",
    "[Header for shipment tracker]",
    "Jordan, you scored some great Cyber Monday Deals!",
    "[Completed] Ordered  [Pending] Shipped  [Pending] Out for delivery  [Pending] Delivered",
    "Arriving Wednesday",
    "Jordan - SPRINGFIELD, IL",
    "Order # 111-0000001-0000001",
    "View or edit order<https://www.amazon.com/gp/r.html",
    "[SCOUT Bagette Market Tote - Large Reusable Grocery Bag - Nantucket Navy | ...]<https://www.amazon.com/gp/r.html",
    "SCOUT Bagette Market Tote - Large...<https://www.amazon.com/gp/r.html",
    "Quantity: 3",
    "$2450",
    "[SCOUT 3 Boys Zip Tote - Large Utility Tote, Zips Shut- Montauk Mint | ...]<https://www.amazon.com/gp/r.html",
    "SCOUT 3 Boys Zip Tote - Large Uti...<https://www.amazon.com/gp/r.html",
    "Quantity: 1",
    "$4830",
    "Grand Total:    $132.89"
  ],
  "html": [],
  "expect": {
    "status": "orders",
    "orders": [{
      "orderId": "111-0000001-0000001", "kind": "ordered", "totalCents": 13289, "itemCount": 4, "labels": [],
      "items": [
        { "title": "SCOUT Bagette Market Tote - Large Reusable Grocery Bag - Nantucket Navy", "quantity": 3, "unitCents": 2450 },
        { "title": "SCOUT 3 Boys Zip Tote - Large Utility Tote, Zips Shut- Montauk Mint", "quantity": 1, "unitCents": 4830 }
      ]
    }]
  }
}
```

  `2026-11-30-ordered-totes-html.json`: the same `subject` and `expect`, `"plain": []`, and
```json
  "html": [
    "[Amazon]", "Your Orders", "Your Account", "Buy Again",
    "Jordan, you scored some great Cyber Monday Deals!",
    "[Header for shipment tracker]",
    "[Completed]", "Ordered", "[Pending]", "Shipped", "[Pending]", "Out for delivery", "[Pending]", "Delivered",
    "Arriving Wednesday", "Jordan - SPRINGFIELD, IL",
    "Order #", "111-0000001-0000001", "View or edit order",
    "[SCOUT Bagette Market Tote - Large Reusable Grocery Bag - Nantucket Navy | ...]",
    "SCOUT Bagette Market Tote - Large...",
    "Quantity: 3", "$", "24", "50",
    "[SCOUT 3 Boys Zip Tote - Large Utility Tote, Zips Shut- Montauk Mint | ...]",
    "SCOUT 3 Boys Zip Tote - Large Uti...",
    "Quantity: 1", "$", "48", "30",
    "Grand Total:", "$132.89"
  ]
```
  with `"note": "Synthetic HTML-as-text copy of issue #96's order confirmation: [alt] lines, prices in three nodes, the visible titles cut short."`

- [ ] **Step 2: Run and see them fail.**
  `nice npx vitest run --maxWorkers=2 shared/amazon.test.ts shared/amazon-fixtures.test.ts`
  Expected: FAIL — 16 failed | 56 passed: the 4 new fixtures and 12 of the 17 new tests (nothing is read). The five
  refusals (`takes no title from above the order number`, `voids the reading…`, `refuses … different totals`,
  `reads nothing … no total`, `leaves the old layout…`) already hold and pin the reader against regressions.

- [ ] **Step 3: Implement** in `shared/amazon.ts`. Update the module comment (titles are back since Nov 2026; still no
  category) and the `labels` doc (`[]` for an order read from its items). Then:

```ts
// parseAmazonEmail, last line:
  const old = ids.length === 1 ? singleOrder(ids[0], kind, subject, bodies) : severalOrders(kind, bodies);
  return old.length > 0 ? old : itemOrders(kind, bodies);

const QUANTITY_LINE = /^Quantity:\s*(\d+)$/i;
/** `[title]`, alone or with Outlook's `<link>` after it. */
const BRACKETED_LINE = /^\[(.+)\](?:<[^>]*>?)?$/;
/** The shipment tracker's images: never a product. */
const TRACKER_LINE = /^\[(?:Completed|Pending|Header for shipment tracker)\]/i;
/** `$5098`: with no decimal point the last two digits are cents. */
const PRICE_WHOLE = /^\$\s*(\d+)$/;
const PRICE_DECIMAL = /^(?:\$\s*([\d,]+\.\d+)|([\d,]+\.\d+)\s*USD)$/i;
const isPriceLine = (l: string) => l === '$' || PRICE_WHOLE.test(l) || PRICE_DECIMAL.test(l);

/** The first copy (HTML first) whose items read, checked against every other copy's total. */
function itemOrders(kind: AmazonOrderRecord['kind'], bodies: string[]): AmazonOrderRecord[] {
  for (let i = 0; i < bodies.length; i++) {
    if (findItemLine(bodies[i], 'first')) continue; // a category line: the old reader's copy
    const records = readItemCopy(bodies[i], kind);
    if (records.length === 0) continue;
    const others = bodies.filter((_, j) => j !== i);
    const agreed = records.length === 1
      ? others.every((b) => { const t = copyTotal(b); return t === null || t === records[0].totalCents; })
      : others.map(totalsByOrder).every((t) => records.every((r) => !t.has(r.orderId) || t.get(r.orderId) === r.totalCents));
    return agreed ? records : [];
  }
  return [];
}

function readItemCopy(text: string, kind: AmazonOrderRecord['kind']): AmazonOrderRecord[] {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const starts = lines.flatMap((l, i) => (/Order\s*#/.test(l) ? [i] : []));
  if (starts.length === 0) return [];
  // An item above every order number belongs to no order: nothing here can be trusted.
  if (lines.slice(0, starts[0]).some((l) => QUANTITY_LINE.test(l))) return [];
  const records: AmazonOrderRecord[] = [];
  for (let k = 0; k < starts.length; k++) {
    const chunk = lines.slice(starts[k], starts[k + 1] ?? lines.length);
    const items = chunkItems(chunk);
    if (items === null) return [];
    if (items.length === 0) continue;
    const joined = chunk.join('\n');
    const orderId = ORDER_ID.exec(joined)?.[1];
    const total = copyTotal(joined);
    // Each order needs its own number and total; an order without one voids the copy.
    if (!orderId || typeof total !== 'number' || records.some((r) => r.orderId === orderId)) return [];
    records.push({ orderId, kind, totalCents: total, itemCount: items.reduce((s, i) => s + i.quantity, 0), labels: [], items });
  }
  return records;
}

/** Each `Quantity:` line ends an item; its title is above it, after the order line or the previous item. Null: an item with no title. */
function chunkItems(chunk: readonly string[]): AmazonItem[] | null {
  const items: AmazonItem[] = [];
  let from = 1;
  for (let i = 1; i < chunk.length; i++) {
    const q = QUANTITY_LINE.exec(chunk[i]);
    if (!q) continue;
    const title = itemTitle(chunk.slice(from, i));
    if (!title) return null;
    items.push({ title, quantity: Number(q[1]), unitCents: unitPrice(chunk.slice(i + 1)) });
    from = i + 1;
  }
  return items;
}

function itemTitle(stretch: readonly string[]): string | null {
  for (let i = stretch.length - 1; i >= 0; i--) {
    if (TRACKER_LINE.test(stretch[i])) continue;
    const b = BRACKETED_LINE.exec(stretch[i]);
    if (b) return cleanTitle(b[1].replace(/\s+\|\s*(?:\.\.\.|…)$/, ''));
  }
  for (let i = stretch.length - 1; i >= 0; i--) {
    const l = stretch[i];
    if (l.startsWith('[') || isPriceLine(l) || !/[a-z]/i.test(l)) continue;
    return cleanTitle(l.replace(/<https?:[^>]*>?/gi, ''));
  }
  return null;
}

function cleanTitle(t: string): string | null {
  return t.replace(/\s*(?:\.\.\.|…)$/, '').trim().slice(0, AMAZON_ITEM_TITLE_MAX).trim() || null;
}

/** The first price after an item's quantity, before the next item or any total. */
function unitPrice(after: readonly string[]): number | null {
  for (let i = 0; i < after.length; i++) {
    const l = after[i];
    if (QUANTITY_LINE.test(l) || l.startsWith('[') || /\btotal\b/i.test(l)) return null;
    const whole = PRICE_WHOLE.exec(l);
    if (whole) return Number(whole[1]);
    const dec = PRICE_DECIMAL.exec(l);
    if (dec) return Math.round(parseFloat((dec[1] ?? dec[2]).replace(/,/g, '')) * 100);
    if (l === '$') {
      const dollars = after[i + 1] ?? '';
      const cents = after[i + 2] ?? '';
      return /^[\d,]+$/.test(dollars) && /^\d{2}$/.test(cents) ? Number(dollars.replace(/,/g, '')) * 100 + Number(cents) : null;
    }
  }
  return null;
}
```

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS — 72 passed: amazon.test.ts 62, amazon-fixtures
  10 (the five old fixtures unchanged).

- [ ] **Step 5: Commit.**
  `git add shared/amazon.ts shared/amazon.test.ts shared/__fixtures__/amazon-emails/2026-11-27-shipped-boots-outlook.json shared/__fixtures__/amazon-emails/2026-11-27-shipped-boots-html.json shared/__fixtures__/amazon-emails/2026-11-30-ordered-totes-outlook.json shared/__fixtures__/amazon-emails/2026-11-30-ordered-totes-html.json`
  `git commit -m "Amazon: read the new layout's items, quantities and unit prices (#96)"`

---

## Task 4: Items through the ledger into the note; the label filer leaves them alone

**Files:**
- Modify: `shared/amazon-ledger.ts`, `shared/sync-core.ts` (the `amazonDescription` call, ~line 2889),
  `shared/change-entries.ts` (`amazonLabelChange` summary), `companion/src/amazon-filing.ts`
- Test: `shared/amazon-ledger.test.ts`, `shared/change-entries.test.ts`, `shared/sync-core-change-log.test.ts`,
  `companion/src/amazon-filing.test.ts`

**Interfaces:**
- Consumes: `AmazonItem` (Task 3).
- Produces (all in `shared/amazon-ledger.ts`):
  ```ts
  export const AMAZON_ITEMS_LABEL_PREFIX = 'items — ';
  export const AMAZON_ITEMS_NOTE_MARK = ' · Amazon: items — ';
  export const AMAZON_NOTE_TITLE_CHARS = 60;
  export const AMAZON_NOTE_TITLES = 3;
  export const isAmazonItemsLabel = (label: string): boolean => label.startsWith(AMAZON_ITEMS_LABEL_PREFIX);
  export function amazonNoteTitle(title: string): string;
  export function amazonItemsNote(items: ReadonlyArray<Pick<AmazonItem, 'title'>>): string;
  // AmazonMatch gains: items?: AmazonItem[]
  export function amazonDescription(description: string, labels: string[], partial?: boolean, items?: readonly AmazonItem[]): string;
  ```

- [ ] **Step 1: Write the failing tests.**

  `shared/amazon-ledger.test.ts` (import `amazonItemsNote`, `amazonNoteTitle` too):
```ts
describe('the items note (#96)', () => {
  const boots = { title: "Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium", quantity: 1, unitCents: 5098 };
  const t = (title: string) => ({ title, quantity: 1, unitCents: 100 });

  it('writes the titles after "Amazon: items —" when an order has items and no labels', () => {
    expect(amazonDescription('AMAZON MKTPL*BB1', [], false, [boots]))
      .toBe("AMAZON MKTPL*BB1 · Amazon: items — Lands' End Waterproof Insulated Womens Snow Boots, Winter");
  });

  it('lists at most three titles, then "+ N more"', () => {
    expect(amazonItemsNote([t('A'), t('B'), t('C'), t('D'), t('E')])).toBe('A + B + C + 2 more');
    expect(amazonItemsNote([t('A'), t('B')])).toBe('A + B');
  });

  it('turns "·", "|", line breaks and control characters into "-", so the note keeps its shape', () => {
    expect(amazonNoteTitle('Anker | 3-Pack · USB-C\nCable\u0007Gray')).toBe('Anker - 3-Pack - USB-C-Cable-Gray');
  });

  it('cuts a long title at a word boundary, and a word with no break at 60 characters', () => {
    expect(amazonNoteTitle('SCOUT Bagette Market Tote - Large Reusable Grocery Bag - Nantucket Navy'))
      .toBe('SCOUT Bagette Market Tote - Large Reusable Grocery Bag');
    expect(amazonNoteTitle('x'.repeat(80))).toBe('x'.repeat(60));
  });

  it('lets labels win: an order with labels never lists items', () => {
    expect(amazonDescription('AMAZON.COM*MB3T81', ['Lawn & Garden'], false, [boots])).toBe('AMAZON.COM*MB3T81 · Amazon: Lawn & Garden');
  });

  it('carries the items through a match', () => {
    const ledger = ledgerOf([[order({ labels: [], items: [boots], totalCents: 5562 }), '2026-08-04']]);
    expect(matchAmazonCharge(ledger, {
      description: 'AMAZON MKTPL*BB1', amountCents: 5562, postedMs: APR + DAY, txKey: 'acct TRN-1',
    })?.items).toEqual([boots]);
  });
});
```

  `shared/change-entries.test.ts` (inside `describe('summaries', …)`'s neighbourhood, as its own `it`):
```ts
  it('words a late items note as items, not as a label', () => {
    expect(amazonLabelChange({
      account: CARD, txKey: KEY, activityId: 'act-3', description: 'AMAZON MKTPL*BB1', amountCents: -5562, date: '2026-11-28',
      beforeNote: 'AMAZON MKTPL*BB1 · TRN-1', afterNote: 'AMAZON MKTPL*BB1 · Amazon: items — Boots · TRN-1', label: 'items — Boots',
    }).summary).toBe('Added the Amazon items "Boots" to AMAZON MKTPL*BB1');
  });
```

  `shared/sync-core-change-log.test.ts` (inside `describe('runSyncCore — change log', …)`):
```ts
  const itemsLedger = {
    '111-0000001-0000001|shipped|2118': {
      orderId: '111-0000001-0000001', kind: 'shipped' as const, totalCents: 2118, itemCount: 1, labels: [],
      items: [{ title: 'Boots', quantity: 1, unitCents: 1980 }], emailDate: '2026-08-04',
    },
  };

  it('writes the item titles into a new charge\'s note (#96)', async () => {
    const { host, store, activities } = createFakeHost({
      ...checking([{ id: 'tx-amz', posted: epoch('2026-08-06T00:00:00Z'), amount: '-21.18', description: 'AMAZON.COM*MB3T81' }]),
      amazonLedger: itemsLedger,
    });
    await runSyncCore(host, store, { changeLog: capture() });
    // `toContain`: a first sync also writes the account's starting balance.
    expect(activities.get('wf-a')!.map((r) => r.comment)).toContain('AMAZON.COM*MB3T81 · Amazon: items — Boots · tx-amz');
  });

  it('records a late items note, worded as items (#96)', async () => {
    const { host, store } = createFakeHost({
      ...checking([{ id: 'tx-amz', posted: epoch('2026-08-06T00:00:00Z'), amount: '-21.18', description: 'AMAZON.COM*MB3T81' }]),
      existing: new Map([['wf-a', [{
        id: 'act-amz', accountId: 'wf-a', activityType: 'WITHDRAWAL', date: '2026-08-06', amount: 21.18,
        comment: 'AMAZON.COM*MB3T81 · tx-amz', sourceGroupId: null,
      }]]]),
      amazonLedger: itemsLedger,
    });
    const log = capture();
    await runSyncCore(host, store, { changeLog: log });
    expect(log.batches[0]).toEqual([expect.objectContaining({
      kind: 'amazon-label', summary: 'Added the Amazon items "Boots" to AMAZON.COM*MB3T81',
      after: { comment: 'AMAZON.COM*MB3T81 · Amazon: items — Boots · tx-amz', label: 'items — Boots' },
    })]);
  });
```

  `companion/src/amazon-filing.test.ts` (inside `describe('fileAmazonCharges', …)`):
```ts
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
```

- [ ] **Step 2: Run and see them fail.**
  `nice npx vitest run --maxWorkers=2 shared/amazon-ledger.test.ts shared/change-entries.test.ts shared/sync-core-change-log.test.ts`
  then `cd companion && nice npx vitest run --maxWorkers=2 src/amazon-filing.test.ts`.
  Expected: FAIL — shared 8 failed | 97 passed: 5 ledger tests (`amazonItemsNote`/`amazonNoteTitle` are not exported;
  no items reach the note — `lets labels win` already holds), the items wording, both sync-core tests (the note stays
  bare); companion 1 failed | 26 passed (the filer assigns `cat-pet`).

- [ ] **Step 3: Implement.**
  - `shared/amazon-ledger.ts`: the constants and functions above.
    ```ts
    export function amazonNoteTitle(title: string): string {
      const clean = title.replace(/[·|\u0000-\u001f\u007f]/g, '-').replace(/\s+/g, ' ').trim();
      if (clean.length <= AMAZON_NOTE_TITLE_CHARS) return clean;
      const space = clean.slice(0, AMAZON_NOTE_TITLE_CHARS + 1).lastIndexOf(' ');
      return (space > 0 ? clean.slice(0, space) : clean.slice(0, AMAZON_NOTE_TITLE_CHARS)).replace(/[\s,;:-]+$/, '');
    }
    export function amazonItemsNote(items: ReadonlyArray<Pick<AmazonItem, 'title'>>): string {
      const shown = items.slice(0, AMAZON_NOTE_TITLES).map((i) => amazonNoteTitle(i.title));
      const more = items.length - shown.length;
      return [...shown, ...(more > 0 ? [`${more} more`] : [])].join(' + ');
    }
    ```
    `matchAmazonCharge` keeps the first record's `items` per order (`seen.items ??= rec.items`) and returns
    `...(hit.items?.length ? { items: hit.items } : {})`. `amazonDescription` with no labels returns
    `items.length ? \`${description}${AMAZON_ITEMS_NOTE_MARK}${amazonItemsNote(items)}\` : description`. Extend its doc
    comment: why `items —` follows `mixed —` (no single-label rule can match; the five readers of ` · Amazon: ` keep
    working) and why `|`/`·` are replaced (the CLI fallback splits rows on `|`, the note on ` · `).
  - `shared/sync-core.ts`: `description = amazonDescription(description, hit.labels, hit.partial, hit.items);`
  - `shared/change-entries.ts` `amazonLabelChange`: summary
    `isAmazonItemsLabel(f.label) ? \`Added the Amazon items "${f.label.slice(AMAZON_ITEMS_LABEL_PREFIX.length)}" to ${what(f.description)}\` : <today's>`.
  - `companion/src/amazon-filing.ts`: in `fileAmazonCharges`, filter
    `x.label !== null && !isAmazonItemsLabel(x.label)`, with a comment that an items note is
    `amazon-items-filing.ts`'s and its titles would fire the label rules' substring patterns.

- [ ] **Step 4: Run and see them pass.** Same commands. Expected: PASS — shared 105 passed (amazon-ledger 28,
  change-entries 56, sync-core-change-log 21); companion amazon-filing 27 passed. `nice npm run type-check` is clean
  (`change-entries.ts` now imports from `amazon-ledger.ts`; no cycle).

- [ ] **Step 5: Commit.**
  `git add shared/amazon-ledger.ts shared/amazon-ledger.test.ts shared/sync-core.ts shared/sync-core-change-log.test.ts shared/change-entries.ts shared/change-entries.test.ts companion/src/amazon-filing.ts companion/src/amazon-filing.test.ts`
  `git commit -m "Amazon: write item titles into the charge's note; the label filer leaves them (#96)"`

---

## Task 5: `categorizeItems` on the receipt host

**Files:**
- Modify: `companion/src/receipt-host.ts`
- Test: `companion/src/receipt-host.test.ts`

**Interfaces:**
- Consumes: the host's internal `readConfig`, `reachable`, `readState`, `categorize` (minimal diff: PR #94 rewrites
  those internals; whoever merges second switches to `hostState` with `refused` → `down`).
- Produces (on the object `createReceiptHost` returns):
  ```ts
  export interface ItemCategoriesAnswer { state: 'off' | 'down' | 'ok'; ids: string[] }
  categorizeItems(store: string, titles: string[], extraFilings: readonly ItemFiling[]): Promise<ItemCategoriesAnswer>
  ```
  `ids` has one entry per title in `ok`, `NO_CATEGORY` (`''`) for an item the model answered unusably; `[]` otherwise.

- [ ] **Step 1: Write the failing tests** (import `createReceiptHost` is already there; add):

```ts
describe('categorizeItems (Amazon items, #96)', () => {
  it("is 'off' without the reader's settings, and asks nothing", async () => {
    const h = harness();
    h.secrets.delete(RECEIPT_CONFIG_SECRET_KEY);
    expect(await h.host.categorizeItems('Amazon', ['Purina Cat Food'], [])).toEqual({ state: 'off', ids: [] });
    expect(h.calls).toEqual([]);
  });

  it("is 'off' when the reader is switched off", async () => {
    const h = harness();
    h.secrets.set(RECEIPT_CONFIG_SECRET_KEY, JSON.stringify({ enabled: false, url: 'http://mac:11434', model: 'm' }));
    expect((await h.host.categorizeItems('Amazon', ['x'], [])).state).toBe('off');
  });

  it("is 'down' when the model host can't be reached", async () => {
    const h = harness();
    h.set({ online: false });
    expect(await h.host.categorizeItems('Amazon', ['x'], [])).toEqual({ state: 'down', ids: [] });
  });

  it('asks the model about the titles at Amazon, with the extra filings as examples', async () => {
    const h = harness();
    h.set({ categories: ['home_lamps_lighting', 'groceries'] });
    const bodies: any[] = [];
    const host = createReceiptHost({ ...h.deps, fetchImpl: (async (url: string, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return h.deps.fetchImpl(url, init);
    }) as unknown as typeof fetch });
    expect(await host.categorizeItems('Amazon', ['Desk Lamp', 'Bread'], [{ text: 'Reading Lamp', categoryId: 'c-lamps' }]))
      .toEqual({ state: 'ok', ids: ['c-lamps', 'c-gro'] });
    const prompt = String(bodies[0].messages[0].content);
    expect(prompt).toContain('These items were bought at Amazon.');
    expect(prompt).toContain('1. Desk Lamp');
    expect(prompt).toContain('- Reading Lamp → Home / Lamps & Lighting');
  });

  it("is 'down', not unusable, when the host goes away mid-answer", async () => {
    const h = harness();
    const host = createReceiptHost({ ...h.deps, fetchImpl: (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/chat')) {
        h.set({ online: false });
        throw new Error('timeout');
      }
      return h.deps.fetchImpl(url, init);
    }) as unknown as typeof fetch });
    expect(await host.categorizeItems('Amazon', ['Desk Lamp'], [])).toEqual({ state: 'down', ids: [] });
  });

  it("is 'ok' with no category for an item the model answered unusably", async () => {
    const h = harness();
    h.set({ categories: ['not_a_key'] });
    expect(await h.host.categorizeItems('Amazon', ['Desk Lamp'], [])).toEqual({ state: 'ok', ids: [NO_CATEGORY] });
  });
});
```

- [ ] **Step 2: Run and see them fail.** `cd companion && nice npx vitest run --maxWorkers=2 src/receipt-host.test.ts`
  Expected: FAIL — 6 failed | 37 passed: the 6 new tests (`host.categorizeItems is not a function`).

- [ ] **Step 3: Implement** inside `createReceiptHost`, and add it to the returned object:

```ts
  /** Categories for Amazon item titles (#96), through the reader's own check and model call. */
  async function categorizeItems(store: string, titles: string[], extraFilings: readonly ItemFiling[]): Promise<ItemCategoriesAnswer> {
    const config = await readConfig();
    if (!config) return { state: 'off', ids: [] };
    if (!(await reachable(config))) return { state: 'down', ids: [] };
    const state = await readState();
    const ids = await categorize(config, store, titles, { ...state, filings: [...state.filings, ...extraFilings] });
    // `categorize` swallows a failed call: a host that went away is down, not an unusable answer.
    if (ids.some((id) => id === NO_CATEGORY) && !(await reachable(config))) return { state: 'down', ids: [] };
    return { state: 'ok', ids };
  }
```
  (`import { …, type ItemFiling } from '../../shared/receipt-categories.js'`; `ReceiptFiling` accepts an `ItemFiling`
  as it carries `receiptId?`.)

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS — receipt-host 43 passed;
  `(cd companion && nice npx tsc --noEmit)` clean.

- [ ] **Step 5: Commit.**
  `git add companion/src/receipt-host.ts companion/src/receipt-host.test.ts`
  `git commit -m "Receipt reader: categorizeItems for Amazon item titles (#96)"`

---

## Task 6: The `amazon-items-filed` change entry

**Files:**
- Modify: `shared/change-entries.ts`, `shared/change-view.ts`
- Test: `shared/change-entries.test.ts`, `shared/change-view.test.ts`

**Interfaces:**
- Produces (`shared/change-entries.ts`):
  ```ts
  // ChangeKind and CHANGE_KINDS gain 'amazon-items-filed' (after 'payback-filed')
  export type ItemFilingSide =
    | { categoryId: string; categoryName: string }
    | { lines: Array<{ categoryId: string; categoryName: string; cents: number }> }
    | null;
  export interface AmazonItemsFiledFacts {
    actor: ChangeActor; account?: ChangeAccount; txKey: string; activityId: string;
    /** The bank's own text. */ description: string;
    /** Signed, money out negative. */ amountCents: number;
    date?: string;
    /** `amazonItemsNote(items)`. */ itemsNote: string;
    before: ItemFilingSide;
    after: Exclude<ItemFilingSide, null>;
    /** A Telegram Change: the correction it stored; its Undo forgets it. */
    correction?: { text: string; categoryId: string };
  }
  export function amazonItemsFiledChange(f: AmazonItemsFiledFacts): ChangeDraft;
  ```
  Entry: `kind 'amazon-items-filed'`, `subject { txKeys: [txKey], activityIds: [activityId], description, amountCents,
  date?, categoryName? (one category only) }`, `why: 'Amazon: items — ' + itemsNote`, `before`/`after` the side shapes
  (none = `{ categoryId: null, categoryName: null }`), `after.correction` when given, `undoable: true`.
  `shared/change-view.ts`: group `categories`; before → after words `Shopping → Split: Clothing $55.62, Health $31.79`.

- [ ] **Step 1: Write the failing tests.**

  `shared/change-entries.test.ts`: import `amazonItemsFiledChange`; change `'lists every kind once'` to `.toBe(23)`;
  add to the summary cases table:
```ts
    ['amazon-items-filed (one category)', amazonItemsFiledChange({
      actor: 'auto', account: CARD, txKey: KEY, activityId: 'act-8', description: 'AMAZON MKTPL*BB1', amountCents: -5562,
      itemsNote: "Lands' End Waterproof Insulated Womens Snow Boots, Winter", before: null,
      after: { categoryId: 'cat-clo', categoryName: 'Clothing' },
    }), 'Filed AMAZON MKTPL*BB1 under Clothing (Amazon items)'],
    ['amazon-items-filed (split)', amazonItemsFiledChange({
      actor: 'auto', account: CARD, txKey: KEY, activityId: 'act-9', description: 'AMAZON MKTPL*CC2', amountCents: -8741,
      itemsNote: 'Boots + Fish Oil', before: null,
      after: { lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 }] },
    }), 'Split AMAZON MKTPL*CC2 $87.41: Clothing $55.62, Health $31.79'],
```
  and:
```ts
  it('an Amazon item filing records both sides as filing shapes, and a Change its correction', () => {
    const split = { lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 }] };
    const facts = {
      actor: 'you' as const, account: CARD, txKey: KEY, activityId: 'act-9', description: 'AMAZON MKTPL*CC2', amountCents: -8741,
      date: '2026-11-28', itemsNote: 'Boots + Fish Oil', before: split, after: { categoryId: 'cat-clo', categoryName: 'Clothing' },
      correction: { text: 'Fish Oil 1000mg', categoryId: 'cat-clo' },
    };
    expect(amazonItemsFiledChange(facts)).toMatchObject({
      actor: 'you', kind: 'amazon-items-filed', undoable: true, why: 'Amazon: items — Boots + Fish Oil',
      subject: { txKeys: [KEY], activityIds: ['act-9'], description: 'AMAZON MKTPL*CC2', amountCents: -8741, date: '2026-11-28', categoryName: 'Clothing' },
      before: split,
      after: { categoryId: 'cat-clo', categoryName: 'Clothing', correction: { text: 'Fish Oil 1000mg', categoryId: 'cat-clo' } },
    });
    expect(amazonItemsFiledChange({ ...facts, before: null }).before).toEqual({ categoryId: null, categoryName: null });
  });
```

  `shared/change-view.test.ts`: import `amazonItemsFiledChange`; add to `'puts every kind in one of the six groups'`
  `expect(changeGroupOf('amazon-items-filed')).toBe('categories');`, and to the before → after table:
```ts
    ['an Amazon item split', amazonItemsFiledChange({
      actor: 'auto', account: CARD, txKey: 'k', activityId: 'a', description: 'AMAZON', amountCents: -8741, itemsNote: 'Boots + Fish Oil',
      before: { categoryId: 's', categoryName: 'Shopping' },
      after: { lines: [{ categoryId: 'c', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'h', categoryName: 'Health', cents: 3179 }] },
    }), 'Shopping → Split: Clothing $55.62, Health $31.79'],
```

- [ ] **Step 2: Run and see them fail.**
  `nice npx vitest run --maxWorkers=2 shared/change-entries.test.ts shared/change-view.test.ts`
  Expected: FAIL — both files fail to collect (`TypeError: amazonItemsFiledChange is not a function`: the `it.each`
  tables call it while the suite is built).

- [ ] **Step 3: Implement.** In `shared/change-entries.ts`, the kind in `ChangeKind` and `CHANGE_KINDS`, the types
  above, and:
```ts
const itemSide = (s: ItemFilingSide) => (s === null
  ? { categoryId: null, categoryName: null }
  : 'lines' in s ? { lines: s.lines.map((l) => ({ categoryId: l.categoryId, categoryName: l.categoryName, cents: l.cents })) }
    : { categoryId: s.categoryId, categoryName: s.categoryName });

/** An Amazon charge filed from its item names (#96), automatically or by a Telegram Change. Undo (R2): `before` back,
 *  `noAutoFile`, and a Change's correction forgotten. */
export function amazonItemsFiledChange(f: AmazonItemsFiledFacts): ChangeDraft {
  const desc = what(f.description);
  return {
    actor: f.actor,
    kind: 'amazon-items-filed',
    ...(f.account ? { account: f.account } : {}),
    subject: {
      txKeys: [f.txKey], activityIds: [f.activityId], description: f.description, amountCents: f.amountCents,
      ...(f.date ? { date: f.date } : {}),
      ...('lines' in f.after ? {} : { categoryName: f.after.categoryName }),
    },
    summary: 'lines' in f.after
      ? `Split ${desc} ${changeMoney(Math.abs(f.amountCents))}: ${f.after.lines.map((l) => `${l.categoryName} ${changeMoney(l.cents)}`).join(', ')}`
      : `Filed ${desc} under ${f.after.categoryName} (Amazon items)`,
    why: `Amazon: items — ${f.itemsNote}`,
    before: itemSide(f.before),
    after: { ...itemSide(f.after), ...(f.correction ? { correction: { text: f.correction.text, categoryId: f.correction.categoryId } } : {}) },
    undoable: true,
  };
}
```
  Add the header bullet "an Amazon item filing: both sides as
  filing shapes, and a Change's correction". In `shared/change-view.ts`: `'amazon-items-filed': 'categories'` in
  `GROUP_OF`, and in `changeBeforeAfter`:
```ts
    case 'amazon-items-filed': {
      const side = (s: unknown) => {
        if (!isRecord(s)) return 'No category';
        if (Array.isArray(s.lines)) {
          return `Split: ${s.lines.filter(isRecord).map((l) => `${str(l.categoryName) ?? '?'} ${changeMoney(num(l.cents) ?? 0)}`).join(', ')}`;
        }
        return str(s.categoryName) ?? 'No category';
      };
      return `${side(before)} → ${side(after)}`;
    }
```

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS — 80 passed: change-entries 59, change-view 21.
  `nice npm run type-check` clean.

- [ ] **Step 5: Commit.**
  `git add shared/change-entries.ts shared/change-entries.test.ts shared/change-view.ts shared/change-view.test.ts`
  `git commit -m "Change log: the amazon-items-filed entry (#96)"`

---

## Task 7: The item filer — remembered choices, the model, shares and fallbacks

**Files:**
- Create: `shared/amazon-item-filings.ts`, `shared/amazon-item-filings.test.ts`,
  `companion/src/amazon-items-filing.ts`, `companion/src/amazon-items-filing.test.ts`
- Modify: `shared/amazon-config.ts` (`AmazonMailConfig.itemCategoriesFromModel`)

**Interfaces:**
- Consumes: `AmazonItem` (T3); `AMAZON_ITEMS_NOTE_MARK`, `amazonItemsNote`, `AmazonLedger` (T4);
  `categorizeItems`'s answer shape (T5); `amazonItemsFiledChange`, `ItemFilingSide` (T6); `rememberedCategory`,
  `ItemFiling` (`shared/receipt-categories.ts`); `shareCents` (`shared/receipt.ts`); `splitLines`, `SplitLine`
  (`shared/receipt-flow.ts`); `AmazonFilingRow` (`companion/src/amazon-filing.ts`).
- Produces:
  ```ts
  // shared/amazon-config.ts
  //   AmazonMailConfig.itemCategoriesFromModel?: boolean  — absent or true: the receipt reader's model may pick
  // shared/amazon-item-filings.ts
  export const AMAZON_ITEM_FILINGS_SECRET_KEY = 'amazon_item_filings';
  export const AMAZON_ITEM_ATTEMPTS_SECRET_KEY = 'amazon_item_attempts';
  export const AMAZON_ITEM_FILINGS_LIMIT = 200;
  export const AMAZON_ITEM_MAX_ATTEMPTS = 3;
  export function parseAmazonItemFilings(raw: string | null | undefined): ItemFiling[];
  export function withAmazonItemFiling(list: readonly ItemFiling[], f: ItemFiling): ItemFiling[];
  export function withoutAmazonItemFiling(list: readonly ItemFiling[], f: ItemFiling): ItemFiling[];
  export function parseAmazonItemAttempts(raw: string | null | undefined): Record<string, number>;
  // companion/src/amazon-items-filing.ts
  export const USABLE_PRICE_FLOOR = 0.75;
  export type AmazonItemsFiling = Exclude<ItemFilingSide, null>;
  export interface ItemFilingWriter {
    assign(activityId: string, categoryId: string): Promise<void>;
    replaceSplits(activityId: string, lines: SplitLine[]): Promise<void>;
    clearSplits(activityId: string): Promise<void>;
  }
  export interface AmazonItemsCharge {
    txKey: string; activityId: string; account?: ChangeAccount;
    description: string;      // bank text
    amountCents: number;      // magnitude
    signedCents: number;      // money out negative
    date?: string;
    items: AmazonItem[];
    categoryOf: string[];     // per item
    filing: AmazonItemsFiling;
    fromModel: boolean;       // at least one item's category came from the model
  }
  export interface AmazonItemsFilingDeps {
    uncategorized(): Promise<AmazonFilingRow[]>;
    ruleCategorized(): Promise<AmazonFilingRow[]>;
    categories(): Promise<Array<{ id: string; name: string }>>;
    ledger(): Promise<AmazonLedger>;
    readConfig(): Promise<AmazonMailConfig | null>;
    amazonFilings(): Promise<ItemFiling[]>;
    receiptFilings(): Promise<ItemFiling[]>;
    readAttempts(): Promise<Record<string, number>>;
    writeAttempts(next: Record<string, number>): Promise<void>;
    categorizeItems(store: string, titles: string[], extraFilings: readonly ItemFiling[]): Promise<{ state: 'off' | 'down' | 'ok'; ids: string[] }>;
    wf: ItemFilingWriter;
    sfinAccountOf(wfAccountId: string): string | undefined;
    noAutoFile(txKey: string): boolean;
    record(draft: ChangeDraft): void;
    log(msg: string): void;
  }
  export interface AmazonItemsFilingResult { filed: AmazonItemsCharge[]; waiting: number; gaveUp: number }
  export function itemFilingFor(items: readonly AmazonItem[], categoryOf: readonly string[], chargeCents: number, nameOf: (id: string) => string): AmazonItemsFiling;
  export function itemSplitLines(filing: Extract<AmazonItemsFiling, { lines: unknown }>, items: readonly AmazonItem[], categoryOf: readonly string[]): SplitLine[];
  export async function applyItemFiling(wf: ItemFilingWriter, activityId: string, current: ItemFilingSide, next: AmazonItemsFiling, items: readonly AmazonItem[], categoryOf: readonly string[]): Promise<void>;
  export function itemsFiledDraft(charge: AmazonItemsCharge, before: ItemFilingSide, actor: ChangeActor, correction?: ItemFiling): ChangeDraft;
  export async function fileAmazonItemCharges(deps: AmazonItemsFilingDeps): Promise<AmazonItemsFilingResult>;
  ```

- [ ] **Step 1: Write the failing tests.**

  `shared/amazon-item-filings.test.ts`
```ts
import { describe, it, expect } from 'vitest';
import {
  AMAZON_ITEM_FILINGS_LIMIT, parseAmazonItemAttempts, parseAmazonItemFilings, withAmazonItemFiling, withoutAmazonItemFiling,
} from './amazon-item-filings.js';

describe('amazon_item_filings', () => {
  it('reads a damaged or missing list as empty, and skips entries that are not filings', () => {
    expect(parseAmazonItemFilings(null)).toEqual([]);
    expect(parseAmazonItemFilings('{oops')).toEqual([]);
    expect(parseAmazonItemFilings(JSON.stringify([{ text: 'Boots', categoryId: 'c' }, { text: 3 }, null])))
      .toEqual([{ text: 'Boots', categoryId: 'c' }]);
  });

  it('appends a correction newest last and keeps the newest 200', () => {
    const many = Array.from({ length: AMAZON_ITEM_FILINGS_LIMIT }, (_, i) => ({ text: `t${i}`, categoryId: 'c' }));
    const next = withAmazonItemFiling(many, { text: 'Boots', categoryId: 'c-clo' });
    expect(next).toHaveLength(200);
    expect(next[0].text).toBe('t1');
    expect(next[199]).toEqual({ text: 'Boots', categoryId: 'c-clo' });
  });

  it('forgets only the newest exact match', () => {
    const list = [{ text: 'Boots', categoryId: 'c-clo' }, { text: 'Boots', categoryId: 'c-sho' }, { text: 'Boots', categoryId: 'c-clo' }];
    expect(withoutAmazonItemFiling(list, { text: 'Boots', categoryId: 'c-clo' }))
      .toEqual([{ text: 'Boots', categoryId: 'c-clo' }, { text: 'Boots', categoryId: 'c-sho' }]);
  });
});

describe('amazon_item_attempts', () => {
  it('reads counts per tx key, dropping anything else', () => {
    expect(parseAmazonItemAttempts(JSON.stringify({ a: 2, b: 'x', c: -1 }))).toEqual({ a: 2 });
    expect(parseAmazonItemAttempts('[1]')).toEqual({});
    expect(parseAmazonItemAttempts(null)).toEqual({});
  });
});
```

  `companion/src/amazon-items-filing.test.ts`
```ts
import { describe, it, expect, vi } from 'vitest';
import type { AmazonItem } from '../../shared/amazon.js';
import type { AmazonLedger } from '../../shared/amazon-ledger.js';
import type { ChangeDraft } from '../../shared/change-entries.js';
import { accountTxKey } from '../../shared/transfers.js';
import type { AmazonFilingRow } from './amazon-filing.js';
import { fileAmazonItemCharges, itemFilingFor, type AmazonItemsFilingDeps } from './amazon-items-filing.js';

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
});
```

- [ ] **Step 2: Run and see them fail.**
  `nice npx vitest run --maxWorkers=2 shared/amazon-item-filings.test.ts` and
  `cd companion && nice npx vitest run --maxWorkers=2 src/amazon-items-filing.test.ts`
  Expected: FAIL — both files fail to import (the modules do not exist).

- [ ] **Step 3: Implement.**
  - `shared/amazon-config.ts`: `itemCategoriesFromModel?: boolean` on `AmazonMailConfig`, documented ("absent or
    true: with the receipt reader set up, its model picks Amazon items' categories; the Amazon card's switch").
  - `shared/amazon-item-filings.ts` (module comment: the two secrets and who writes each):
```ts
const isFiling = (f: unknown): f is ItemFiling => !!f && typeof (f as ItemFiling).text === 'string' && typeof (f as ItemFiling).categoryId === 'string';
export function parseAmazonItemFilings(raw: string | null | undefined): ItemFiling[] {
  try {
    const v = JSON.parse(raw ?? '');
    return Array.isArray(v) ? v.filter(isFiling).map((f) => ({ text: f.text, categoryId: f.categoryId })) : [];
  } catch {
    return [];
  }
}
export const withAmazonItemFiling = (list: readonly ItemFiling[], f: ItemFiling): ItemFiling[] =>
  [...list, { text: f.text, categoryId: f.categoryId }].slice(-AMAZON_ITEM_FILINGS_LIMIT);
export function withoutAmazonItemFiling(list: readonly ItemFiling[], f: ItemFiling): ItemFiling[] {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].text === f.text && list[i].categoryId === f.categoryId) return [...list.slice(0, i), ...list.slice(i + 1)];
  }
  return [...list];
}
export function parseAmazonItemAttempts(raw: string | null | undefined): Record<string, number> {
  try {
    const v = JSON.parse(raw ?? '');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => Number.isInteger(e[1]) && (e[1] as number) > 0));
  } catch {
    return {};
  }
}
```
  - `companion/src/amazon-items-filing.ts` (module comment: §3 of the spec — which charges, where items come from,
    remembered → model, filing rules, attempts):
```ts
export function itemFilingFor(items: readonly AmazonItem[], categoryOf: readonly string[], chargeCents: number, nameOf: (id: string) => string): AmazonItemsFiling {
  const single = (id: string): AmazonItemsFiling => ({ categoryId: id, categoryName: nameOf(id) });
  const distinct = [...new Set(categoryOf)];
  if (distinct.length === 1) return single(distinct[0]);
  const weight = (i: number) => (items[i].unitCents ?? 0) * items[i].quantity;
  const sum = items.reduce((s, _, i) => s + weight(i), 0);
  if (items.every((i) => i.unitCents !== null) && sum >= USABLE_PRICE_FLOOR * chargeCents && sum <= chargeCents) {
    const cents = shareCents(chargeCents, distinct.map((id) => items.reduce((s, _, i) => s + (categoryOf[i] === id ? weight(i) : 0), 0)));
    const lines = distinct.map((id, k) => ({ categoryId: id, categoryName: nameOf(id), cents: cents[k] })).filter((l) => l.cents > 0);
    if (lines.length > 1) return { lines };
    if (lines.length === 1) return single(lines[0].categoryId);
  }
  let biggest = 0;
  items.forEach((_, i) => { if (weight(i) > weight(biggest)) biggest = i; });
  return single(categoryOf[biggest]);
}

export function itemSplitLines(
  filing: Extract<AmazonItemsFiling, { lines: unknown }>, items: readonly AmazonItem[], categoryOf: readonly string[],
): SplitLine[] {
  return splitLines(filing.lines.map((l) => ({
    categoryId: l.categoryId, cents: l.cents, items: items.filter((_, i) => categoryOf[i] === l.categoryId).map((i) => i.title),
  })));
}

/** A split replaces whatever is there (the server clears a single category); one category clears a split first. */
export async function applyItemFiling(
  wf: ItemFilingWriter, activityId: string, current: ItemFilingSide, next: AmazonItemsFiling,
  items: readonly AmazonItem[], categoryOf: readonly string[],
): Promise<void> {
  if ('lines' in next) {
    await wf.replaceSplits(activityId, itemSplitLines(next, items, categoryOf));
    return;
  }
  if (current && 'lines' in current) await wf.clearSplits(activityId);
  await wf.assign(activityId, next.categoryId);
}

export function itemsFiledDraft(c: AmazonItemsCharge, before: ItemFilingSide, actor: ChangeActor, correction?: ItemFiling): ChangeDraft {
  return amazonItemsFiledChange({
    actor, ...(c.account ? { account: c.account } : {}), txKey: c.txKey, activityId: c.activityId, description: c.description,
    amountCents: c.signedCents, ...(c.date ? { date: c.date } : {}), itemsNote: amazonItemsNote(c.items), before, after: c.filing,
    ...(correction ? { correction: { text: correction.text, categoryId: correction.categoryId } } : {}),
  });
}
```
    `fileAmazonItemCharges` (never throws; logs `Amazon items filing sweep failed: …`):
    1. rows = `uncategorized()` + `ruleCategorized()`, deduped by activity id, kept when `notes` includes
       `AMAZON_ITEMS_NOTE_MARK`; `attempts = await readAttempts()`; `seen = new Set<string>()`.
    2. With rows: read `ledger`, `categories`, `readConfig`, `amazonFilings`, `receiptFilings` once. Items by tx key
       from records with `consumedBy` and `items?.length`. `remembered(title)` = `rememberedCategory(title,
       amazonFilings)` if it names a category that exists, else the same over `receiptFilings`.
       `model: 'unknown' | 'off' | 'down'` starts `'off'` when `itemCategoriesFromModel === false`.
    3. Per row: tx key from `sfinAccountOf(row.wfAccountId)` + `txIdFromComment(row.notes)` (none → skip); add to
       `seen`; skip on `noAutoFile`; skip without items. `categoryOf = items.map(remembered ?? '')`. Missing ones:
       `model !== 'unknown'` → `waiting++`; `attempts[key] >= AMAZON_ITEM_MAX_ATTEMPTS` → `gaveUp++`; else
       `categorizeItems('Amazon', missingTitles, amazonFilings)` — not `ok` → `model = state`, `waiting++`; fill the
       known ids; any still missing → `attempts[key]++` and skip; else `fromModel = true`.
    4. `filing = itemFilingFor(items, categoryOf, row.amountCents, nameOf)`; `before` = the rule's category or null;
       `applyItemFiling(wf, …)` — a refusal is logged (`Amazon items: could not file <id>: <err>`) and the row skipped;
       on success drop `attempts[key]`, push the charge (description = `descriptionFromComment(notes).split(' · Amazon: ')[0]`,
       `account = { sfinId, wfId, name: accountName ?? '' }`, `signedCents` from `direction`), and
       `record(itemsFiledDraft(charge, before, 'auto'))` inside a try (a failed record never costs the filing).
    5. Prune `attempts` to `seen`; write it only when it changed.

- [ ] **Step 4: Run and see them pass.** Same commands. Expected: PASS — amazon-item-filings 4, amazon-items-filing 18;
  `nice npm run type-check` and `(cd companion && nice npx tsc --noEmit)` clean.

- [ ] **Step 5: Commit.**
  `git add shared/amazon-config.ts shared/amazon-item-filings.ts shared/amazon-item-filings.test.ts companion/src/amazon-items-filing.ts companion/src/amazon-items-filing.test.ts`
  `git commit -m "Amazon: file charges from their items' categories, split by price (#96)"`

---

## Task 8: Undo and Redo of `amazon-items-filed`

**Files:**
- Modify: `shared/change-undo.ts`, `shared/change-undo-run.ts`, `companion/src/change-undo-host.ts`,
  `companion/src/sqlite-native.ts` (new `getNativeActivitySplits`)
- Test: `shared/change-undo.test.ts`, `shared/change-undo-run.test.ts`, `companion/src/change-undo-host.test.ts`,
  `companion/src/sqlite-native.test.ts`

**Interfaces:**
- Consumes: `amazonItemsFiledChange` (T6); `AMAZON_ITEM_FILINGS_SECRET_KEY`, `parseAmazonItemFilings`,
  `withAmazonItemFiling`, `withoutAmazonItemFiling` (T7); `SplitLine` (`shared/receipt-flow.ts`).
- Produces:
  ```ts
  // shared/change-undo.ts
  //   COMPANION_ONLY_KINDS (and so UNDO_KINDS) gain 'amazon-items-filed' — the add-on lists it as Telegram-only
  //   UndoState.splits?: Array<{ taxonomyId: string; categoryId: string; cents: number }>
  //   UndoStep gains:
  | { do: 'clear-splits'; activityId: string }
  | { do: 'replace-splits'; activityId: string; lines: Array<{ categoryId: string; cents: number }> }
  | { do: 'forget-item-filing'; filing: { text: string; categoryId: string } }
  | { do: 'remember-item-filing'; filing: { text: string; categoryId: string } }
  // shared/change-undo-run.ts — UndoIo.categories gains (companion only):
  splits?(activityId: string): Promise<Array<{ taxonomyId: string; categoryId: string; cents: number }>>;
  replaceSplits?(activityId: string, lines: SplitLine[]): Promise<void>;
  clearSplits?(activityId: string): Promise<void>;
  // companion/src/sqlite-native.ts
  export function getNativeActivitySplits(dbPath: string, activityId: string): Array<{ taxonomyId: string; categoryId: string; cents: number }> | null;
  // companion/src/change-undo-host.ts — UndoClient adds 'replaceActivitySplits' | 'clearActivitySplits'
  ```
  Plan (both ops): refuse without a tx key or activity id; read `from` (undo: `after`, redo: `before`) and `to`; refuse
  "It has changed since" unless the row now holds exactly `from` (its spending category, and its split lines as a
  multiset of category + cents, all in spending); then `set-tx noAutoFile` (undo) / `clear-tx noAutoFile` (redo)
  **whatever the actor**; `clear-splits` when the row has split lines; then `replace-splits` (to a split), `unassign`
  (if a category is on) + `assign` (to one category), or `unassign` (to none); then `forget-item-filing` (undo) /
  `remember-item-filing` (redo) when `after.correction` is there. `done`: `Undone — no category.` /
  `Undone — filed under Shopping.` / `Undone — split: Clothing $55.62, Health $31.79.` (Redone likewise).

- [ ] **Step 1: Write the failing tests.**

  `shared/change-undo.test.ts` (import `amazonItemsFiledChange`, `COMPANION_ONLY_KINDS`):
```ts
describe('amazon-items-filed (#96)', () => {
  const SPLIT = { lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 }] };
  const facts = { account: CARD, txKey: CARD_KEY, activityId: 'act-amz', description: 'AMAZON MKTPL*CC2', amountCents: -8741, itemsNote: 'Boots + Fish Oil' };
  const autoSplit = entry(amazonItemsFiledChange({ ...facts, actor: 'auto', before: null, after: SPLIT }));
  const autoOne = entry(amazonItemsFiledChange({ ...facts, actor: 'auto', before: { categoryId: 'cat-on', categoryName: 'Online Shopping' }, after: { categoryId: 'cat-clo', categoryName: 'Clothing' } }));
  const change = entry(amazonItemsFiledChange({
    ...facts, actor: 'you', before: SPLIT, after: { categoryId: 'cat-clo', categoryName: 'Clothing' },
    correction: { text: 'Nature Made Fish Oil', categoryId: 'cat-clo' },
  }));
  const spending = (categoryId: string) => [{ taxonomyId: 'spending_categories', categoryId }];
  const lines = (...ls: Array<[string, number]>) => ls.map(([categoryId, cents]) => ({ taxonomyId: 'spending_categories', categoryId, cents }));

  it('undoes an automatic split: noAutoFile, then the split off', () => {
    const p = ok(planChangeUndo(autoSplit, 'undo', { assignments: [], splits: lines(['cat-hea', 3179], ['cat-clo', 5562]) }, { latest: null }));
    expect(p.steps).toEqual([
      { do: 'set-tx', txKey: CARD_KEY, flag: 'noAutoFile', label: 'AMAZON MKTPL*CC2 · Citi Card' },
      { do: 'clear-splits', activityId: 'act-amz' },
    ]);
    expect(p.done).toBe('Undone — no category.');
  });

  it("undoes an automatic filing back to the rule's category", () => {
    const p = ok(planChangeUndo(autoOne, 'undo', { assignments: spending('cat-clo'), splits: [] }, { latest: null }));
    expect(p.steps.slice(1)).toEqual([
      { do: 'unassign', activityId: 'act-amz', taxonomyId: 'spending_categories' },
      { do: 'assign', activityId: 'act-amz', taxonomyId: 'spending_categories', categoryId: 'cat-on' },
    ]);
    expect(p.done).toBe('Undone — filed under Online Shopping.');
  });

  it('undoes a Change: noAutoFile even though you made it, the split back, the correction forgotten', () => {
    const p = ok(planChangeUndo(change, 'undo', { assignments: spending('cat-clo'), splits: [] }, { latest: null }));
    expect(p.steps).toEqual([
      { do: 'set-tx', txKey: CARD_KEY, flag: 'noAutoFile', label: 'AMAZON MKTPL*CC2 · Citi Card' },
      { do: 'replace-splits', activityId: 'act-amz', lines: [{ categoryId: 'cat-clo', cents: 5562 }, { categoryId: 'cat-hea', cents: 3179 }] },
      { do: 'forget-item-filing', filing: { text: 'Nature Made Fish Oil', categoryId: 'cat-clo' } },
    ]);
    expect(p.done).toBe('Undone — split: Clothing $55.62, Health $31.79.');
  });

  it('redoes a Change: the split off, the category on, the correction remembered', () => {
    const p = ok(planChangeUndo(change, 'redo', { assignments: [], splits: lines(['cat-clo', 5562], ['cat-hea', 3179]) }, { latest: undo(change) }));
    expect(p.steps).toEqual([
      { do: 'clear-tx', txKey: CARD_KEY, flag: 'noAutoFile' },
      { do: 'clear-splits', activityId: 'act-amz' },
      { do: 'assign', activityId: 'act-amz', taxonomyId: 'spending_categories', categoryId: 'cat-clo' },
      { do: 'remember-item-filing', filing: { text: 'Nature Made Fish Oil', categoryId: 'cat-clo' } },
    ]);
  });

  it('refuses when the charge was filed differently since', () => {
    expect(reason(planChangeUndo(autoSplit, 'undo', { assignments: [], splits: lines(['cat-clo', 8741]) }, { latest: null })))
      .toBe(undoChangedSince('undo'));
    expect(reason(planChangeUndo(autoOne, 'undo', { assignments: spending('cat-hea'), splits: [] }, { latest: null })))
      .toBe(undoChangedSince('undo'));
  });

  it('is undone from Telegram: the app lists it and points there', () => {
    expect(COMPANION_ONLY_KINDS.has('amazon-items-filed')).toBe(true);
    expect(undoAvailability({ ...autoSplit }, { host: 'addon', companionVersion: '1.80.0' }))
      .toEqual({ kind: 'telegram', op: 'undo', text: UNDO_FROM_TELEGRAM });
  });
});
```

  `shared/change-undo-run.test.ts` (inside `describe('runChangeUndo', …)`; import `amazonItemsFiledChange` and
  `AMAZON_ITEM_FILINGS_SECRET_KEY`):
```ts
  it('undoes an Amazon item Change end to end: the split back, noAutoFile set, the correction forgotten (#96)', async () => {
    const calls: string[] = [];
    const change = stampChange(amazonItemsFiledChange({
      actor: 'you', account: CHECKING, txKey: KEY, activityId: 'act-amz', description: 'AMAZON MKTPL*CC2', amountCents: -8741,
      itemsNote: 'Boots + Fish Oil',
      before: { lines: [{ categoryId: 'cat-clo', categoryName: 'Clothing', cents: 5562 }, { categoryId: 'cat-hea', categoryName: 'Health', cents: 3179 }] },
      after: { categoryId: 'cat-clo', categoryName: 'Clothing' }, correction: { text: 'Fish Oil', categoryId: 'cat-clo' },
    }), 'companion', NOW);
    const h = harness(seedWith([]), {
      [AMAZON_ITEM_FILINGS_SECRET_KEY]: JSON.stringify([{ text: 'Boots', categoryId: 'cat-clo' }, { text: 'Fish Oil', categoryId: 'cat-clo' }]),
    }, {
      categories: {
        assignments: async () => [{ taxonomyId: 'spending_categories', categoryId: 'cat-clo' }],
        assign: async () => { calls.push('assign'); },
        unassign: async () => { calls.push('unassign'); },
        splits: async () => [],
        clearSplits: async () => { calls.push('clear'); },
        replaceSplits: async (id, lines) => { calls.push(`replace ${id} ${lines.map((l) => `${l.categoryId}=${l.amount}:${l.sortOrder}`).join(',')}`); },
      },
    });
    expect(await h.undo(change, 'undo')).toEqual({ ok: true, message: 'Undone — split: Clothing $55.62, Health $31.79.', needsSync: false });
    expect(calls).toEqual(['replace act-amz cat-clo=55.62:0,cat-hea=31.79:1']);
    expect(hasTxOverride(h.overrides(), KEY, 'noAutoFile')).toBe(true);
    expect(JSON.parse(h.data.get(AMAZON_ITEM_FILINGS_SECRET_KEY)!)).toEqual([{ text: 'Boots', categoryId: 'cat-clo' }]);
    expect(h.log[0].reverses).toEqual({ id: change.id, op: 'undo' });
  });

  it("refuses an Amazon item filing on a host that can't read split lines, and writes nothing (#96)", async () => {
    const filing = stampChange(amazonItemsFiledChange({
      actor: 'auto', account: CHECKING, txKey: KEY, activityId: 'act-amz', description: 'AMAZON MKTPL*BB1', amountCents: -5562,
      itemsNote: 'Boots', before: null, after: { categoryId: 'cat-clo', categoryName: 'Clothing' },
    }), 'companion', NOW);
    const h = harness(seedWith([]), {}, {
      categories: { assignments: async () => [{ taxonomyId: 'spending_categories', categoryId: 'cat-clo' }], assign: async () => {}, unassign: async () => {} },
    });
    expect(await h.undo(filing, 'undo')).toEqual({ ok: false, message: "This change can't be undone." });
    expect(h.set).not.toHaveBeenCalled();
  });
```

  `companion/src/sqlite-native.test.ts` (import `getNativeActivitySplits`; it has `makeTestDb`):
```ts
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
  });
```

  `companion/src/change-undo-host.test.ts`:
```ts
  it('lends the runner split lines from the database and the two split writes (#96)', async () => {
    const c = client() as ReturnType<typeof client> & { replaceActivitySplits: ReturnType<typeof vi.fn>; clearActivitySplits: ReturnType<typeof vi.fn> };
    c.replaceActivitySplits = vi.fn(async () => {});
    c.clearActivitySplits = vi.fn(async () => {});
    const io = companionUndoIo(c, '/nope.db', createFakeHost().host);
    await io.categories!.clearSplits!('act-1');
    await io.categories!.replaceSplits!('act-1', [{ taxonomyId: 'spending_categories', categoryId: 'c', amount: '1.00', note: null, sortOrder: 0 }]);
    expect(c.clearActivitySplits).toHaveBeenCalledWith('act-1');
    expect(c.replaceActivitySplits).toHaveBeenCalledWith('act-1', [{ taxonomyId: 'spending_categories', categoryId: 'c', amount: '1.00', note: null, sortOrder: 0 }]);
    // No database: the lines cannot be read, so the Undo says it couldn't reach Wealthfolio.
    await expect(io.categories!.splits!('act-1')).rejects.toThrow();
  });
```

- [ ] **Step 2: Run and see them fail.**
  `nice npx vitest run --maxWorkers=2 shared/change-undo.test.ts shared/change-undo-run.test.ts` and
  `cd companion && nice npx vitest run --maxWorkers=2 src/sqlite-native.test.ts src/change-undo-host.test.ts`
  Expected: FAIL — shared 7 failed | 80 passed: the planner refuses the kind ("This change can't be undone."), so
  every planner test and the end-to-end runner test fail (the "can't read split lines" refusal already holds);
  companion 3 failed | 123 passed: `getNativeActivitySplits` is not exported, the io has no split methods.

- [ ] **Step 3: Implement.**
  - `shared/change-undo.ts`: the kind in `COMPANION_ONLY_KINDS`; `UndoState.splits`; the four steps; and, above
    `planChangeUndo`:
```ts
/** A logged Amazon item filing side (#96) back as a shape: one category, lines, or none (null);
 *  undefined when it is none of those. */
type ItemSide = null | { categoryId: string; categoryName: string | null } | { lines: Array<{ categoryId: string; categoryName: string | null; cents: number }> };
function itemSideOf(v: Record<string, unknown>): ItemSide | undefined {
  if (Array.isArray(v.lines)) {
    const lines = (v.lines as unknown[]).map(rec).map((l) => ({ categoryId: str(l.categoryId), categoryName: str(l.categoryName), cents: num(l.cents) }));
    return lines.length > 0 && lines.every((l) => l.categoryId && l.cents !== null && l.cents > 0)
      ? { lines: lines as Array<{ categoryId: string; categoryName: string | null; cents: number }> }
      : undefined;
  }
  const id = str(v.categoryId);
  if (id) return { categoryId: id, categoryName: str(v.categoryName) };
  return v.categoryId === null ? null : undefined;
}

/** Whether the row now holds exactly `side`: its spending category, and its split lines (all spending) as a multiset. */
function holdsItemSide(side: ItemSide, single: string | null, lines: NonNullable<UndoState['splits']>): boolean {
  if (side === null) return single === null && lines.length === 0;
  if ('lines' in side) {
    const key = (l: { categoryId: string; cents: number }) => `${l.categoryId}:${l.cents}`;
    return single === null && lines.every((l) => l.taxonomyId === SPENDING_TAXONOMY)
      && lines.map(key).sort().join('|') === side.lines.map(key).sort().join('|');
  }
  return single === side.categoryId && lines.length === 0;
}

function itemSideWords(side: ItemSide): string {
  if (side === null) return 'no category';
  if ('lines' in side) return `split: ${side.lines.map((l) => `${l.categoryName ?? 'a category'} ${changeMoney(l.cents)}`).join(', ')}`;
  return `filed under ${side.categoryName ?? 'its category'}`;
}
```
    and the case, before `default:`:
```ts
    case 'amazon-items-filed': {
      if (!key) return refuse(UNDO_NO_KEY);
      const activityId = entry.subject.activityIds?.[0];
      if (!activityId) return refuse(UNDO_NOT_POSSIBLE);
      const from = itemSideOf(op === 'undo' ? after : before);
      const to = itemSideOf(op === 'undo' ? before : after);
      if (from === undefined || to === undefined) return refuse(UNDO_NOT_POSSIBLE);
      const single = (state.assignments ?? []).find((a) => a.taxonomyId === SPENDING_TAXONOMY)?.categoryId ?? null;
      const lines = state.splits ?? [];
      if (!holdsItemSide(from, single, lines)) return refuse(undoChangedSince(op));
      const steps: UndoStep[] = [op === 'undo'
        ? { do: 'set-tx', txKey: key, flag: 'noAutoFile', label: labelOf(entry) }
        : { do: 'clear-tx', txKey: key, flag: 'noAutoFile' }];
      if (lines.length > 0) steps.push({ do: 'clear-splits', activityId });
      if (to && 'lines' in to) {
        // The server clears a single category when it takes split lines.
        steps.push({ do: 'replace-splits', activityId, lines: to.lines.map((l) => ({ categoryId: l.categoryId, cents: l.cents })) });
      } else if (to) {
        if (single !== null) steps.push({ do: 'unassign', activityId, taxonomyId: SPENDING_TAXONOMY });
        steps.push({ do: 'assign', activityId, taxonomyId: SPENDING_TAXONOMY, categoryId: to.categoryId });
      } else if (single !== null) {
        steps.push({ do: 'unassign', activityId, taxonomyId: SPENDING_TAXONOMY });
      }
      const correction = rec(after.correction);
      const text = str(correction.text);
      const categoryId = str(correction.categoryId);
      if (text && categoryId) steps.push({ do: op === 'undo' ? 'forget-item-filing' : 'remember-item-filing', filing: { text, categoryId } });
      return plan({ op, steps, needsSync: false, rowAfter: activityId, done: `${op === 'undo' ? 'Undone' : 'Redone'} — ${itemSideWords(to)}.` });
    }
```
  - `shared/change-undo-run.ts`: the optional io methods; in `gather`, case `'amazon-items-filed'`: refuse
    `UNDO_NOT_POSSIBLE` without `io.categories?.splits` or an activity id, else read `assignments` and `splits`; in
    `performStep`: `clear-splits` → `clearSplits!`; `replace-splits` → `replaceSplits!(id, lines.map((l, n) => ({
    taxonomyId: SPENDING_TAXONOMY, categoryId: l.categoryId, amount: <cents as "55.62">, note: null, sortOrder: n })))`;
    `forget-item-filing` / `remember-item-filing` → read `amazon_item_filings` through `io.secrets`, write
    `withoutAmazonItemFiling` / `withAmazonItemFiling`. `STEP_WORDS`: `cleared the split`, `split the charge`, `forgot the
    correction`, `remembered the correction`.
  - `companion/src/sqlite-native.ts`: `getNativeActivitySplits` — `null` without a database or when unreadable (the
    table check and the read both go through `tryQueryNativeDb`), `[]` without the splits table; the id is quoted
    (`'` doubled) like every bound in the file; `ORDER BY sort_order, id`; cents = `ROUND(CAST(amount AS REAL) * 100)`.
  - `companion/src/change-undo-host.ts`: `UndoClient` gains the two client methods; `categories.splits` throws
    `Couldn't read the split lines` on `null`; `replaceSplits`/`clearSplits` call the client.

- [ ] **Step 4: Run and see them pass.** Same commands. Expected: PASS — shared 87 passed (change-undo 48,
  change-undo-run 39); companion 126 passed (sqlite-native 116, change-undo-host 10). The neighbours
  (`shared/change-undo-payback.test.ts`, `-facts`, `-remove`: 70) still pass; both `tsc` checks are clean.

- [ ] **Step 5: Commit.**
  `git add shared/change-undo.ts shared/change-undo.test.ts shared/change-undo-run.ts shared/change-undo-run.test.ts companion/src/sqlite-native.ts companion/src/sqlite-native.test.ts companion/src/change-undo-host.ts companion/src/change-undo-host.test.ts`
  `git commit -m "Undo: put an Amazon item filing back exactly, and keep it so (#96)"`

---

## Task 9: The Telegram notice and its Change menu

**Files:**
- Create: `companion/src/amazon-items-menu.ts`, `companion/src/amazon-items-menu.test.ts`

**Interfaces:**
- Consumes: `AmazonItemsCharge`, `itemFilingFor`, `applyItemFiling`, `itemsFiledDraft`, `ItemFilingWriter` (T7);
  `MENU_CALLBACK_PREFIX` (`shared/categorize-menu.ts`); `RECEIPT_PAGE_SIZE`, `ReceiptCategory`
  (`shared/receipt-flow.ts`); `escapeMarkdown`, `InlineKeyboard` (`shared/telegram.ts`); `changeMoney`.
- Produces:
  ```ts
  export const AMAZON_ITEMS_CALLBACK_PREFIX = 'cz:ai:';
  export const AMAZON_ITEMS_EXPIRED = 'That notice has expired — change it in Wealthfolio';
  export interface AmazonItemsMenuDeps {
    /** Every spending category, subcategories included (no sync bookkeeping). */
    categories(): Promise<ReceiptCategory[]>;
    wf: ItemFilingWriter;
    /** Appends a correction to `amazon_item_filings` (newest 200). */
    remember(filing: ItemFiling): Promise<void>;
    record(draft: ChangeDraft): void;
    log(msg: string): void;
  }
  export interface AmazonItemsMenuUi { edit(text: string, keyboard?: InlineKeyboard): Promise<void>; answer(text?: string): Promise<void> }
  export interface AmazonItemsMenu {
    /** The notice for the charges the model filed, a Change button each (up to 5); null when none. */
    notice(filed: readonly AmazonItemsCharge[]): { text: string; keyboard?: InlineKeyboard } | null;
    handles(data: string): boolean;
    onCallback(cb: { data: string }, ui: AmazonItemsMenuUi): Promise<void>;
  }
  export function amazonItemsNoticeText(filed: readonly AmazonItemsCharge[]): string | null;
  export function createAmazonItemsMenu(deps: AmazonItemsMenuDeps): AmazonItemsMenu;
  ```
  Callbacks: `cz:ai:o:<t>` open · `cz:ai:i:<t>:<n>` item n · `cz:ai:p:<t>:<n>:<page>` page · `cz:ai:s:<t>:<n>:<k>` set
  (k indexes the category snapshot taken when the picker opened).

- [ ] **Step 1: Write the failing tests** (`companion/src/amazon-items-menu.test.ts`):

```ts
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
```

- [ ] **Step 2: Run and see them fail.** `cd companion && nice npx vitest run --maxWorkers=2 src/amazon-items-menu.test.ts`
  Expected: FAIL — the file fails to import (`Cannot find module './amazon-items-menu.js'`).

- [ ] **Step 3: Implement** `companion/src/amazon-items-menu.ts` (module comment: §4 of the spec, and why
  `renderCategoryPicker` can't be reused — `cz:rc:` callbacks keyed by a receipt proposal, claimed first by the
  receipt host):
  - `cut(s, n) = s.length > n ? \`${s.slice(0, n - 1).trimEnd()}…\` : s`; a filing line is
    `• <money> <cut(title 1, 40)>[ + N more] → <name>` or `• <money> split: <name> <money> · …`, every name and title
    through `escapeMarkdown`.
  - Sessions: `Map<token, { charge; categories: ReceiptCategory[] }>`, tokens from a counter, at most 50 (oldest
    dropped). `notice` mints one per shown charge (first 5 get a button).
  - `o`: expired without a session; otherwise snapshot the categories, then several items → the item list (text
    `Which item goes under a different category?`, one button each, `cut(\`${title} · ${category name}\`, 60)`,
    `i:<t>:<n>`; the name comes from the snapshot, else from the charge's filing, else it is left off); one item → the
    picker for item 0.
  - The picker snapshots `deps.categories()` into the session when opened (`o`/`i`), shows the page
    (`RECEIPT_PAGE_SIZE` per page, one button a row, label `Parent / Child` for a subcategory), a nav row of
    `‹ Prev` / `« Back` (to the item list, several items only) / `Next ›`, and the text
    `escapeMarkdown(\`Category for "${cut(title, 60)}"?\`)`.
  - `s`: the snapshot's category `k` and item `n`, else expired. `categoryOf` with item n replaced;
    `next = itemFilingFor(items, categoryOf, amountCents, id → name from the snapshot, else the old filing's)`; then
    `remember({ text: item.title, categoryId })`, `applyItemFiling(wf, activityId, charge.filing, next, …)` — any throw
    → log, `answer(\`Couldn't change it: ${message}\`)`, return. Then `record(itemsFiledDraft(updated, charge.filing,
    'you', correction))`, update the session's charge, `edit('*Amazon charge changed*\n' + line, the Change button
    again)`, `answer(\`Set to ${name}\`)`.
  - `onCallback` never rejects: everything else is caught, logged, and answered `Could not save that — try again.`

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS — 9 passed;
  `(cd companion && nice npx tsc --noEmit)` clean.

- [ ] **Step 5: Commit.**
  `git add companion/src/amazon-items-menu.ts companion/src/amazon-items-menu.test.ts`
  `git commit -m "Telegram: announce Amazon item filings with a Change button (#96)"`

---

## Task 10: Companion wiring

**Files:**
- Modify: `companion/src/index.ts`, `companion/src/sqlite-native.ts` (`getNativeRuleCategorizedAmazonRows`)
- Test: `companion/src/index.test.ts`, `companion/src/sqlite-native.test.ts`

**Interfaces:**
- Consumes: everything above; `buildReceiptHost`, `sharedReceiptHost`, `readTelegramTarget`, `recordCompanionChanges`,
  `withoutSyncBookkeeping`, `RestSyncStore#getAmazonLedger`.
- Produces: `fileAmazonItemsCharges(wfClient, run?, overrides?)` runs right after `fileAmazonLabelledCharges` in the
  sync (same queries, same 60-day window, the same run), sends the notice when Telegram is on;
  `sharedAmazonItemsMenu` is built with the listener (like `sharedAmazonLabelMenu`) and routed in `onMenuCallback`
  right after the label menu. The rule-categorized query leaves out split rows (split lines in any taxonomy), as the
  uncategorized query already does — the spec's "rows that already carry split lines are skipped".

- [ ] **Step 1: Write the failing tests.**

  `companion/src/sqlite-native.test.ts` (inside `describe('getNativeRuleCategorizedAmazonRows', …)`):
```ts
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
```

  `companion/src/index.test.ts`: add `getNativeActivitySplits: vi.fn(() => [])` to the `./sqlite-native.js` mock
  factory (index.ts reaches it through change-undo-host.ts; a factory missing an export fails on use). Import
  `AMAZON_ITEMS_EXPIRED` from `./amazon-items-menu.js`. In `describe('runCompanionSync', …)` beside the Amazon filing
  test:
```ts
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
```
  and inside `describe('buildTelegramCommandHandler', …)` (where `clientFor` lives), right before its
  `describe('/changes', …)` (after the `/subscriptions` block with the `cz:sb:` routing test):
```ts
    it('cz:ai: taps reach the Amazon items menu, not the transaction menu (#96)', async () => {
      const { client } = clientFor([]);
      const deps = buildTelegramListenerDeps(client);
      const ui = { edit: vi.fn(async () => {}), answer: vi.fn(async () => {}), send: vi.fn(async () => {}) };
      await deps.onMenuCallback!({ data: 'cz:ai:o:999', chatId: 1, messageId: 2 }, ui);
      expect(ui.answer).toHaveBeenCalledWith(AMAZON_ITEMS_EXPIRED);
    });
```

- [ ] **Step 2: Run and see them fail.**
  `cd companion && nice npx vitest run --maxWorkers=2 src/sqlite-native.test.ts src/index.test.ts`
  Expected: FAIL — 3 failed | 496 passed: the split row is returned; nothing is assigned (the item filer is not
  wired); the `cz:ai:` tap is answered by the transaction menu, not with `AMAZON_ITEMS_EXPIRED`.

- [ ] **Step 3: Implement.**
  - `sqlite-native.ts`: in `getNativeRuleCategorizedAmazonRows`, the same `NOT_SPLIT` clause
    `getNativeUncategorizedSpending` uses (guarded by `hasSpendingSplits`).
  - `index.ts`:
    - `amazonItemsWriter(wfClient): ItemFilingWriter` — `assign` via `assignActivityCategory(id, SPENDING_TAXONOMY_ID, c)`,
      `replaceSplits` / `clearSplits` via the client.
    - `fileAmazonItemsCharges(wfClient, run?, overrides = emptySyncOverrides())`, a sibling of
      `fileAmazonLabelledCharges` with the same window and mapping, binding: the two native queries, categories
      `withoutSyncBookkeeping(getNativeSpendingCategories(dbPath))`, `ledger` from `new RestSyncStore(wfClient)`,
      `readConfig` (`amazon_config`), `amazonFilings` (`parseAmazonItemFilings`), `receiptFilings`
      (`parseReceiptState(receipt_state).filings`), the attempts secret, `categorizeItems` through
      `(sharedReceiptHost ??= buildReceiptHost(wfClient)).categorizeItems(…)` (built only when asked),
      `noAutoFile` from the overrides. Then `recordCompanionChanges(wfClient, changes, run)`, log lines for filed /
      waiting / given up, and `sendAmazonItemsNotice`.
    - `sendAmazonItemsNotice(wfClient, filed, menu?)`, never throws:
```ts
    const tg = await readTelegramTarget(wfClient);
    if (!tg) return;
    const text = menu ? null : amazonItemsNoticeText(filed);
    const view = menu ? menu.notice(filed) : text ? { text } : null;
    if (!view) return;
    const result = await sendTelegramMessage(tg.botToken, tg.chatId, view.text, undefined, view.keyboard);
    if (!result.ok) log(`Amazon items notice was not delivered: ${result.description}`);
```
      (a `'keyboard' in view` guard here does not type-check: `view.keyboard` is read through the union).
    - In the sync: `await fileAmazonItemsCharges(wfClient, changeLog.run, overrides);` right after
      `fileAmazonLabelledCharges`.
    - `let sharedAmazonItemsMenu: AmazonItemsMenu | null = null;` documented like `sharedAmazonLabelMenu`; built in
      `buildTelegramListenerDeps` with categories from the database (id, name, parentId; no bookkeeping),
      `amazonItemsWriter`, `remember` (read `amazon_item_filings`, `withAmazonItemFiling`, write), fire-and-forget
      `record`, `log`; routed in `onMenuCallback` right after `amazonLabels`
      (`// \`cz:ai:\` (#96) likewise.`).

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS — 499 passed (sqlite-native 117, index 382);
  `(cd companion && nice npx tsc --noEmit)` clean.

- [ ] **Step 5: Commit.**
  `git add companion/src/index.ts companion/src/index.test.ts companion/src/sqlite-native.ts companion/src/sqlite-native.test.ts`
  `git commit -m "Companion: run the Amazon item filer after the label filer, with its notice and menu (#96)"`

---

## Task 11: The Amazon card's switch, copy and version gate; Reset clears the new secrets

**Files:**
- Modify: `shared/version.ts`, `src/components/AmazonCard.tsx`, `src/utils/secrets.ts` (`KEYS`)
- Test: `shared/version.test.ts`, `src/components/AmazonCard.test.tsx`, `src/utils/secrets.test.ts`

**Interfaces:**
- Consumes: `AmazonMailConfig.itemCategoriesFromModel` (T7); `AMAZON_ITEM_FILINGS_SECRET_KEY`,
  `AMAZON_ITEM_ATTEMPTS_SECRET_KEY` (T7); `SecretsStore#getReceiptReaderConfig` (optional-called).
- Produces:
  ```ts
  // shared/version.ts
  export const AMAZON_ITEMS_SINCE = '1.80.0';
  export function companionFilesAmazonItems(companionVersion: string | null): boolean; // null → false
  // src/components/AmazonCard.tsx
  //   AmazonDraft.itemCategoriesFromModel: boolean (default true; loaded as cfg.itemCategoriesFromModel !== false)
  //   AmazonDraftState.receiptReaderOn: boolean (a saved address and switched on)
  //   save() reads the stored config and writes { ...stored, <the card's fields>, itemCategoriesFromModel }
  ```

- [ ] **Step 1: Write the failing tests.**

  `shared/version.test.ts` (import `AMAZON_ITEMS_SINCE`, `companionFilesAmazonItems`):
```ts
describe('companionFilesAmazonItems (#96)', () => {
  it('needs a companion of 1.80.0 or newer', () => {
    expect(AMAZON_ITEMS_SINCE).toBe('1.80.0');
    expect(companionFilesAmazonItems('1.80.0')).toBe(true);
    expect(companionFilesAmazonItems(' 1.81.2 ')).toBe(true);
    expect(companionFilesAmazonItems('1.79.0')).toBe(false);
    expect(companionFilesAmazonItems(null)).toBe(false);
  });
});
```

  `src/components/AmazonCard.test.tsx` (new `describe`):
```tsx
describe('AmazonCard item names (#96)', () => {
  const READER_ON = { enabled: true, url: 'http://mac:11434', model: 'm' };
  function withReader(reader: object | null, over: Record<string, any> = {}) {
    const props = makeProps(over);
    (props.store as any).getAmazonConfig = vi.fn(async () => ({ host: 'imap.gmail.com', user: 'r@g.com', password: 'x', port: 1993 }));
    (props.store as any).getReceiptReaderConfig = vi.fn(async () => reader ?? { enabled: true, url: '', model: 'm' });
    return props;
  }
  const SWITCH = /Pick categories with the receipt reader's model/i;

  it('says the emails list what you bought, and that the titles go into the note', async () => {
    render(<Harness {...makeProps()} />);
    expect(await screen.findByText(/Amazon's emails list what you bought/i)).toBeTruthy();
    expect(screen.getByText(/item names into each Amazon charge's note/i)).toBeTruthy();
  });

  it('offers the switch, on by default, with the receipt reader set up and a companion that files items', async () => {
    render(<Harness {...withReader(READER_ON, { companionVersion: '1.80.0' })} />);
    expect(((await screen.findByLabelText(SWITCH)) as HTMLInputElement).checked).toBe(true);
  });

  it('offers no switch with an older companion or without the reader, and says where categories come from', async () => {
    const { unmount } = render(<Harness {...withReader(READER_ON, { companionVersion: '1.79.0' })} />);
    await screen.findByLabelText(/IMAP server/i);
    expect(screen.queryByLabelText(SWITCH)).toBeNull();
    unmount();
    render(<Harness {...withReader({ ...READER_ON, enabled: false }, { companionVersion: '1.80.0' })} />);
    expect(await screen.findByText(/categories come from you or your Wealthfolio rules/i)).toBeTruthy();
    expect(screen.queryByLabelText(SWITCH)).toBeNull();
  });

  it('saves the switch merged into the stored config, keeping what the card does not edit', async () => {
    const props = withReader(READER_ON, { companionVersion: '1.80.0' });
    render(<Harness {...props} />);
    fireEvent.click(await screen.findByLabelText(SWITCH));
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon settings/i }));
    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
    expect((props.store.setAmazonConfig as any).mock.calls[0][0]).toMatchObject({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x', port: 1993, itemCategoriesFromModel: false,
    });
  });
});
```

  `src/utils/secrets.test.ts` (inside `describe('SecretsStore', …)`; import the two keys from
  `../../shared/amazon-item-filings`):
```ts
  it('clearAll deletes the Amazon item corrections and attempts too (#96)', async () => {
    const { ctx, data } = makeCtxWithData();
    data[AMAZON_ITEM_FILINGS_SECRET_KEY] = '[]';
    data[AMAZON_ITEM_ATTEMPTS_SECRET_KEY] = '{}';
    await new SecretsStore(ctx).clearAll();
    expect(data[AMAZON_ITEM_FILINGS_SECRET_KEY]).toBeUndefined();
    expect(data[AMAZON_ITEM_ATTEMPTS_SECRET_KEY]).toBeUndefined();
  });
```

- [ ] **Step 2: Run and see them fail.**
  `nice npx vitest run --maxWorkers=2 shared/version.test.ts src/components/AmazonCard.test.tsx src/utils/secrets.test.ts`
  Expected: FAIL — 6 failed | 104 passed: `AMAZON_ITEMS_SINCE` is `undefined` (not exported yet), the four card tests
  (old intro, no switch, no "categories come from you" line, so no save with it), and Reset leaves the two secrets.

- [ ] **Step 3: Implement.**
  - `shared/version.ts`: the gate, documented like `AMAZON_SUBCATEGORIES_SINCE` ("an older companion never reads items
    or asks the model, so the card offers the switch only with one this new. Raise to the release that ships this.").
  - `AmazonCard.tsx`: the draft field (`EMPTY_AMAZON_DRAFT` true; loaded as `cfg.itemCategoriesFromModel !== false`)
    and `receiptReaderOn?: boolean` on `AmazonDraftState` (load `store.getReceiptReaderConfig?.() ?? null` as a fifth
    entry of the one-shot `Promise.all`; on = `!!reader && reader.enabled && !!reader.url.trim()`). `save`:
```ts
    // Merged into what is stored: the secret holds the mailbox password and
    // fields this card does not edit (`port`), and a whole-object write would drop them.
    const stored = (await store.getAmazonConfig().catch(() => null)) ?? {};
    await store.setAmazonConfig({
      ...stored,
      enabled: true,
      host: draft.host,
      user: draft.user,
      password: normalizeAppPassword(draft.password),
      defaultCategory: draft.defaultCategory,
      labelOverrides: draft.overrides,
      itemCategoriesFromModel: draft.itemCategoriesFromModel,
    } satisfies AmazonMailConfig);
```
    In the card, `const modelSwitch = !!amazon.receiptReaderOn && companionFilesAmazonItems(companionVersion);`, the
    intro and, below it:
```tsx
      <div className="sfin-subtle" style={{ marginBottom: 12 }}>
        A bank charge reads <code>AMAZON.COM*MB3T81</code> and says nothing about what
        you bought. Amazon&apos;s emails list what you bought, so forwarding those to a
        throwaway mailbox lets the companion write the item names into each Amazon charge&apos;s note.
      </div>

      <div style={{ marginBottom: 12 }}>
        {modelSwitch && (
          <label className="sfin-subtle">
            <input
              type="checkbox"
              checked={itemCategoriesFromModel}
              onChange={(e) => patch({ itemCategoriesFromModel: e.target.checked })}
            />
            {' '}Pick categories with the receipt reader&apos;s model
          </label>
        )}
        <div className="sfin-subtle">
          {modelSwitch && itemCategoriesFromModel
            ? 'Each charge is filed under its items\' categories (split when they differ), and Telegram lists what was filed.'
            : 'Charges keep their item names; categories come from you or your Wealthfolio rules.'}
        </div>
      </div>
```
  - `secrets.ts`: `amazonItemFilings` and `amazonItemAttempts` in `KEYS`, with a comment (companion-written, Amazon's,
    the easy-to-forget shape).

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS — 110 passed (version 19, AmazonCard 33,
  secrets 58); `nice npm run type-check` clean.

- [ ] **Step 5: Commit.**
  `git add shared/version.ts shared/version.test.ts src/components/AmazonCard.tsx src/components/AmazonCard.test.tsx src/utils/secrets.ts src/utils/secrets.test.ts`
  `git commit -m "Amazon card: item names, the model switch and its gate; Reset clears the new secrets (#96)"`

---

## Task 12: README, PRIVACY, CHANGELOG — then the gates

**Files:**
- Modify: `README.md` (`### Amazon auto-categorization`), `PRIVACY.md`, `CHANGELOG.md`

- [ ] **Step 1: README** (`### Amazon auto-categorization`). The opening paragraph and example become:
````markdown
A bank charge reads `AMAZON.COM*MB3T81` and says nothing about what you bought.
Amazon's emails list what you bought, so forwarding those to a mailbox the
companion can read lets it write the item names into each Amazon charge's note
(since about 2026-11-17 they no longer name a category):

```
Email:  Shipped · Order 111-0000001-0000001 · Lands' End Waterproof Insulated Womens Snow Boots… · Total $55.62
Bank:   AMAZON MKTPL*BB1 · $55.62
   →    comment becomes "AMAZON MKTPL*BB1 · Amazon: items — Lands' End Waterproof Insulated Womens Snow Boots, Winter · TRN-…"
   →    with the receipt reader set up: filed under Clothing, and Telegram says so with a Change button
```

Older emails that name a category still work as before
(`"AMAZON.COM*MB3T81 · Amazon: Lawn & Garden · TRN-…"`, filed by its label).
````
  and the "**Itemization is not possible.**" paragraph becomes:
```markdown
**Item names and categories (1.80.0).** Since about 2026-11-17 Amazon's emails
name no category; they list each item's title, quantity and unit price instead.
A matched charge's note lists up to 3 titles (60 characters each), then `+ N more`.
With the receipt reader set up and the Amazon card's **Pick categories with the
receipt reader's model** switch on, its model picks each item's category (your
Telegram corrections and confirmed receipts first). One category files the charge;
several split it by item price when the prices come to 75–100% of the charge, and
otherwise the whole charge goes to the most expensive item's category. Telegram
lists what the model filed, with a Change button; a correction is remembered for
that item. Every filing is in the change log and is undone from Telegram's
`/changes`, after which the charge is left alone. Without the reader (or with the
switch off) the charges keep their item names, and categories come from you or
your Wealthfolio rules.
```

- [ ] **Step 2: PRIVACY.** The model-host row's "What is sent" ends `…(as examples); with the Amazon card's model
  switch on, the item titles of your Amazon orders`. "What the mailbox feature reads and keeps" reads `…Amazon's own
  category label for the items — or, since Amazon's November 2026 emails name no category, each item's title, quantity
  and unit price — and stores those few fields locally…`. The receipt reader's stored list ends `…to flag the same one
  sent twice). Amazon item filing adds the corrections you made in Telegram (item title and category, the newest 200)
  and, per charge, a count of model answers that could not be used.`

- [ ] **Step 3: CHANGELOG** under the existing `## [Unreleased]`: a new `### Added` above the existing `### Fixed`, and
  one more bullet in that `### Fixed` (no second header):
```markdown
### Added
- **Amazon charges get their item names, and a category from the receipt reader's model (#96).** Since about
  2026-11-17 Amazon's order and shipping emails name no category, so every one was "could not be read".
  - The new emails are read: the order number, each item's full title, quantity and unit price, and the total. A
    matched charge's note lists what was bought (`… · Amazon: items — <title> + <title> + 2 more`).
  - With the receipt reader set up, its model picks each item's category (your corrections first) and the charge is
    filed, split by item price when the package held several kinds of thing. The Amazon card's "Pick categories with
    the receipt reader's model" switch turns this off.
  - A Telegram message lists what the model filed, with a Change button; a correction is remembered for that item.
  - Every filing is in the change log. Undo (Telegram `/changes`) puts the charge back as it was and leaves it alone.
  - Update both halves. The emails since about Nov 17 are still unread in the mailbox, so the first sync reads them
    all; charges older than the sync's 14-day window then need one Telegram `/sync`.
```
  and under `### Fixed`:
```markdown
- **A copied "couldn't be read" sample no longer carries your first name, the delivery line or real order numbers.**
  The "<name>, your package…" greeting, delivery lines written with a no-break space, a dash, a trailing link or a
  country, and order numbers (now numbered stand-ins, the same within one email) are removed.
```

- [ ] **Step 4: Commit.**
  `git add README.md PRIVACY.md CHANGELOG.md`
  `git commit -m "Docs: Amazon item names and categories (#96)"`

- [ ] **Step 5: The gates, once.**
  `nice npx vitest run --maxWorkers=2` · `(cd companion && nice npx vitest run --maxWorkers=2)` ·
  `nice npm run type-check` · `nice npm --prefix companion run build`. Expected: root 220 files / 4973 tests passed,
  companion 81 files / 1836 tests passed, both `tsc` runs clean.

- [ ] **Step 6: The forced-2027 check.** Vitest 4.1's CLI has no `--setupFiles`, so wrap each project's config in a
  throwaway one. In the repo root and again in `companion/` (inside each, so `vitest` resolves; never committed):
  `force-2027.setup.ts`
```ts
import { vi } from 'vitest';
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2027-06-15T12:00:00Z'));
```
  and `vitest.force-2027.config.ts` (`mergeConfig` appends to the root config's `src/test-setup.ts`):
```ts
import { mergeConfig } from 'vitest/config';
import base from './vitest.config';
export default mergeConfig(base, { test: { setupFiles: ['./force-2027.setup.ts'] } });
```
  Then run every new or changed test file through it:
  `nice npx vitest run --maxWorkers=2 -c vitest.force-2027.config.ts shared/amazon-sample.test.ts shared/amazon.test.ts shared/amazon-fixtures.test.ts shared/amazon-ledger.test.ts shared/change-entries.test.ts shared/sync-core-change-log.test.ts shared/change-view.test.ts shared/amazon-item-filings.test.ts shared/change-undo.test.ts shared/change-undo-run.test.ts shared/version.test.ts src/components/AmazonCard.test.tsx src/utils/secrets.test.ts`
  and from `companion/`:
  `nice npx vitest run --maxWorkers=2 -c vitest.force-2027.config.ts src/amazon-mail.test.ts src/amazon-filing.test.ts src/receipt-host.test.ts src/amazon-items-filing.test.ts src/sqlite-native.test.ts src/change-undo-host.test.ts src/amazon-items-menu.test.ts src/index.test.ts`.
  Expected: root 13 files / 422 tests, companion 8 files / 631 tests — the same as without it. Delete the four files
  (`git status` clean).
