# Amazon charges from item names (issue #96): design

Date: 2026-12-01. Reported by InvestorGadget in #96. Nick approved the approach and sections 1–2 below in chat
(2026-12-01). He then said "go ahead and start building … merge it and push it when you're done", which hands over
sections 3–6. So every call there is Claude's and is marked as such, with its cost if wrong.

## Why

Since about 2026-11-17 Amazon's order and shipping emails carry **no category line** ("1 Lawn & Garden item"). The
whole Amazon feature is built on that line: parse → ledger → `· Amazon: <label>` note → label rules → filing. Every new
email is now "could not be read", and Amazon charges have quietly stopped getting a category for everyone, Nick included.

What the new emails still carry (from the reporter's samples, Outlook-forwarded, plain-text part):

```
From: Amazon.com <shipment-tracking@amazon.com>
Subject: Shipped: "Lands' End Waterproof..."
<name>, your Black Friday Deals package is on the way!
Arriving tomorrow
<delivery line>
Order # 1XX-XXXXXXX-XXXXXXX
Track package<https://www.amazon.com/gp/r.html
[Lands' End Waterproof Insulated Womens Snow Boots, Winter Boots for Women, Black Zip Up, 6.5 Medium]<https://www.amazon.com/gp/r.html
Quantity: 1
$5098
Total   $55.62
```

- the order number;
- each item's full title, only in the plain part's bracketed image alt text (`[…]`); the visible title line is cut
  off ("SCOUT Bagette Market Tote - Large...");
- `Quantity: N`;
- the unit price with no decimal point (`$5098` = $50.98), per unit, before tax and before discounts. In the HTML part
  it is split into three nodes (`$`, `50`, `98`);
- `Total` (shipping notice) or `Grand Total:` (order confirmation), normal and tax-inclusive.

The reporter checked: every "Shipped:" `Total` equals an Amazon card charge to the cent, dated the same day as the
email or the day before. Amazon charges per shipment, so a multi-package "Ordered:" Grand Total matches no single charge.

**Success:** an Amazon charge's note says what was bought. If the receipt reader's model host is set up, the charge is
filed under the right category, split across categories when the package held several kinds of thing, and a wrong pick
is one Telegram tap from fixed and remembered.

## Goals

1. Read the new layout: order number, items (title, quantity, unit price) and the total, from either email type.
2. Match each charge to its order as today (same total, ±5 days) and write the item titles into its note.
3. With the receipt reader's model host: pick a category per item (remembered choices first), and file the charge.
   Several categories means a split by item price.
4. A Telegram notice of what was filed, with a Change button. A correction is remembered for that item.
5. Change-log entries for every filing. A split's Undo clears the split.
6. Fix the sample redaction so a copied "couldn't be read" sample no longer carries the first name, the delivery line
   or real order numbers.

## Non-goals and anti-goals

- **The old layout keeps working unchanged** (category labels, label rules, the "Change: <label>" menu, mixed orders
  to the default). Amazon may vary the layout by region or bring the line back.
- **No cloud model.** Categories come only from the model host the person already set up for the receipt reader, and
  only while the Amazon card's switch is on (Nick's October "no AI fallback" ruling still holds for everyone else).
  With #94 that host can be any OpenAI-compatible server. Receipt photos already go there, so item titles going there
  too is what the switch and PRIVACY.md say.
- **No learning from categories set by hand in the app.** Only Telegram corrections and receipt-reader confirmations
  count as remembered choices.
- **Anti-goal: a split that doesn't add up.** Split lines are whole cents and add up to the charge exactly, or the
  charge isn't split.
- **Anti-goal: overriding the person.** A category the person set (assignment source `manual`), a split already on the
  charge, or a filing they undid (`noAutoFile`) is never touched.
- **Anti-goal: a guess filed silently.** Every model-picked filing is announced (Telegram) and logged (change log).

## Approaches considered

Nick chose between these in chat:

1. **Titles in the note + the receipt reader's model picks the category (chosen).** Works with or without a model:
   without one the titles still make the charge recognisable and let Wealthfolio's own rules match title words.
2. **Titles in the note only** (the reporter's suggestion). Smaller, but categories become a manual or rules job for
   everyone, and title words make poor rules: titles rarely repeat.
3. **Recognise the emails, add nothing.** Ends the false "could not be read" warning but leaves every charge
   uncategorised.

For a package with items in several categories, Nick chose **a split by item price** over "the biggest item's
category" and over "your default Amazon category" (today's rule for mixed label orders).

## Design

### 1. Reading the new emails (approved)

`shared/amazon.ts`:

- **Which copy is which (builder check, 2026-12-01).** The reporter's "plain part" is almost certainly Outlook.com's
  own HTML-to-text conversion: `text<url>` links, `[alt]` for images, and `$5098` from the HTML's `$` / `50` / `98`
  price nodes run together. Gmail forwarding (Nick's setup, and the README's) keeps Amazon's own text/plain part,
  which nobody has seen in the new layout. In every older fixture that part looked quite different (`Order #` and the
  id on separate lines, `10.799999999999999 USD`). So the reader is built to work from **Amazon's HTML**, which reaches
  everyone:
  - `htmlToText` (companion/src/amazon-mail.ts) now writes each `<img>`'s non-empty `alt` as its own `[alt]` line, the
    way Outlook does. The HTML-as-text copy then carries the full titles too.
  - The item reader runs on each copy, **HTML-as-text first, then plain** (the same order as today), and uses the first
    copy that yields items.
  - A Gmail-forwarded text/plain part in a layout nobody has seen stays unreadable and shows its samples. That's the
    safe direction: absent, never wrong.
- A copy is read this way when it has `Order #`, a total and at least one `Quantity:` line, but no category line.
  Each item ends at a `Quantity: N` line. Its parts:
  - **Title:** the nearest bracketed line above it (`[…]`), without a trailing ` | …` or `...`. With no bracketed
    line, it's the visible title line above the quantity, without its link and its trailing `...`.
    - Lines that are clearly not products never count as titles: the tracker's `[Completed]`/`[Pending]` and
      `[Header for shipment tracker]`.
    - A title must come after the order number and after the previous item's quantity.
  - **Unit price:** the first price after the quantity, in any of three forms:
    - `$5098` is 5098 cents (with no decimal point, the last two digits are cents);
    - `$50.98` or `50.98 USD` is 5098;
    - three lines `$` / `50` / `98` (the HTML nodes as `htmlToText` writes them) are 5098, but only when the last line
      is exactly two digits.

    Anything else gives a null price. A price is never read as a total, because `TOTAL` needs the word `Total`.
- Items belong to the `Order #` above them. Items found before the first `Order #` void the reading. One email with
  several order numbers is read per order chunk, as the old reader does, and each chunk needs its own total.
- **Record:** `AmazonOrderRecord` gains `items?: AmazonItem[]`, where `AmazonItem = { title: string; quantity: number;
  unitCents: number | null }` and the title is capped at 150 characters. `labels` is `[]` and `itemCount` is the sum
  of the quantities.
- **Existing safety rules kept:** a record needs an order number, a total and at least one item, and every copy that
  states a total states the same one.
- The old reader runs first. A category line, when present, wins exactly as today.
- `classifyAmazonEmail` reports such an email as `orders`, so it is marked read and no longer counted as unreadable.
- Fixtures go in `shared/__fixtures__/amazon-emails/`. They're built from the reporter's two samples: an "Ordered:"
  email with four items, and a one-item "Shipped:". The samples are already scrubbed. Each is added as its plain copy
  and as a synthetic HTML-as-text copy, built the way `htmlToText` now reads Amazon's HTML (`[alt]` lines, split price
  nodes, truncated visible titles). A unit test feeds `htmlToText` a small hand-written HTML item block and checks the
  alt line and the price nodes.

### 2. The note (approved, with one change)

`shared/amazon-ledger.ts`:

- `AmazonMatch` carries the items. `amazonDescription` writes
  `<bank text> · Amazon: items — <t1> + <t2> + <t3> + 2 more` when a record has items and no labels.
- **Changed from what Nick saw ("· Amazon items: …"):** the `items —` form follows today's `· Amazon: mixed — A + B`.
  - Five places read the ` · Amazon: ` mark: tx-story, rule-pattern's enrichment marks, amazon-descriptors, the
    `LIKE '%· Amazon:%'` query behind `getNativeRuleCategorizedAmazonRows`, and the filer.
  - With this form, all of them keep working unchanged, and no single-label Wealthfolio rule (`Amazon: Skincare`) can
    match it.
  - *Claude's call. If wrong: it's cosmetic, and a one-line change.*
- **Titles in the note:** each is cut at a word boundary to 60 characters, at most 3 are listed, and then
  `+ N more`. In a title, `·`, `|`, line breaks and control characters become `-`. The `|` matters: the CLI fallback
  of `getNativeUncategorizedSpending` (companion/src/sqlite-native.ts:591-623) splits rows on `|`, so a title carrying
  one would drop its row from the sweep. The full titles stay in the ledger record.
- **Matching is unchanged:** same total, ±5 days, ambiguity per order, consumed per charge. Shipped records match per
  package. A multi-package Ordered record matches nothing and ages out after 90 days. The late-note pass,
  `noAmazonLabel` (undo of the note) and the `amazon-label` change entry cover the items form too; its summary reads
  "Added the Amazon items …".

### 3. Categories and filing (approved)

New `companion/src/amazon-items-filing.ts` runs in the companion's sync, right after `fileAmazonCharges`.

**Which charges it looks at:**
- The same two queries and the same 60-day window as `fileAmazonCharges`: uncategorised rows, plus rows a rule
  categorised.
- Only notes carrying `· Amazon: items —`. **The label filer must skip these notes.** Today `amazonLabelFromNote`
  returns `items — <titles>` whole, and `resolveAmazonCategory` runs the default label rules' substring patterns over
  it, so a title containing "food", "book", "cat" and so on would be filed silently by the old path. The test uses
  such a title (e.g. "Purina Cat Food").
- Charges with an `noAutoFile` override are skipped, as are rows that already carry split lines in any taxonomy.

**The items for a charge:**
- Taken from the ledger record whose `consumedBy` is the row's tx key (`accountTxKey(sfinId, txId)`). The note alone
  doesn't carry prices.
- With no record (pruned, or no tx key), the charge is left.

**Each item's category:**
1. **Remembered:** a correction for the same `itemKey(title)`. Amazon's own list comes first, where the newest (last)
   wins, then the receipt reader's confirmed filings. The category must still exist.
2. **Otherwise the model:** a new receipt-host method,
   `categorizeItems(store: 'Amazon', titles, extraFilings) → { state: 'off' | 'down' | 'ok'; ids }`.
   - It's added to the object `createReceiptHost` returns, and it **calls the host's existing internal reachability
     check and `categorize`** rather than its own fetch, so it inherits whatever model protocol the receipt reader
     speaks.
   - `off`: no reader settings, or the reader is switched off. `down`: the host can't be reached.
   - **PR #94** (open, changes requested) replaces `reachable` with `hostState` (`'ok' | 'refused' | 'down'`) and
     `postJson` with `askModel`. When the second of the two merges, `categorizeItems` switches to `hostState`, with
     `refused` mapped to `down`: a wrong key is fixed in Settings and the charge waits. That's one line, done by
     whoever merges second. Build on main.
3. **The Amazon card's switch** (`AmazonMailConfig.itemCategoriesFromModel`, default true) turns step 2 off.

**Filing:**
- **All items have a category:**
  - **One distinct category:** `assign` it.
  - **Several, with usable prices:**
    - The weight of each item is `unitCents × quantity`, summed per category.
    - The charge's amount is shared with `shareCents`, so the lines add up exactly.
    - `replaceSplits` writes the lines.
    - **Usable prices:** every item has a price, and the sum falls between 75% and 100% of the charge. Tax and
      shipping make up the gap below 100%.
    - The 100% cap is Nick's. His chosen option said "if the prices come to MORE than the total (a discount whose
      item is unknown), it falls back to the biggest item's category".
    - The builder check notes that unit prices are before discounts. The issue's `$6390` against a $59.54 total is
      107%, so a discounted mixed package falls back to one category. Kept as Nick chose it, and flagged for him as a
      possible tweak.
    - *The 75% floor is Claude's call. If wrong: a real tax-plus-shipping gap over 33% falls back to one category
      instead of splitting.*
  - **Several, with unusable prices:** the whole charge goes to the category of the most expensive item (the first
    item when no price is readable), as one `assign`.
  - Every filing records one `amazon-items-filed` change entry (§5).
- **Some item still has no category:**
  - **The model was off or down:** the charge is left and retried on the next sync. The sweep's own 60-day window
    bounds this.
  - **The model answered but unusably:** an attempt is counted against the charge's tx key. After 3, it isn't asked
    again, and the charge is left for the person.
  - *Claude's call: the window replaces the "7 days" Nick was told. If wrong: nothing; a charge that waits longer just
    gets filed later.*
- **Precedence is the same as labels today.** A remembered or model category replaces a rule's category but never a
  manual one. That rule is already built into which rows the two queries return.
- **Refusals:** a category or split Wealthfolio refuses (an account its Spending page doesn't read) is logged per row,
  and the rest of the batch carries on, as today.

**Storage** (new secrets):
- `amazon_item_filings`: `ItemFiling[]`, newest 200. Written by the Telegram Change flow, read by the filer.
- `amazon_item_attempts`: `Record<txKey, number>`. Written only by the filer, and pruned to tx keys seen in the
  current sweep.
- Separate secrets, so the listener and the sync never write the same one. *Claude's call. If wrong: the receipt
  reader doesn't learn from Amazon corrections.*

### 4. Telegram notice and Change (Claude's calls)

**The notice:**
- After the item filer runs, one message lists the charges filed this sync where at least one item's category came
  from the model. Charges filed only from remembered choices are silent: the person already chose those.
- Only sent when Telegram is on.

```
*Amazon charges filed*
• $55.62 Lands' End Waterproof Insulated Womens… → Clothing
• $87.41 split: Clothing $55.62 · Health $31.79
```

- Plain values are escaped as the label notice escapes them.

**The Change button:**
- One "Change $55.62" button per charge, up to 5.
- A tap opens the item list first when the charge has several items, then a category picker with every spending
  category, subcategories included, paged like `renderItemPicker`.
  - `renderCategoryPicker` (shared/receipt-flow.ts) can't be reused as it stands. It hard-codes `cz:rc:` callbacks
    keyed by a receipt proposal id, and the receipt host claims those taps first (companion/src/index.ts:4556).
  - So the new menu module gets a sibling picker under its own prefix.
- Picking a category:
  1. stores the correction (`{ text: full title, categoryId }`);
  2. re-files the whole charge with the corrected item, by the §3 rules;
  3. records an `amazon-items-filed` entry with actor `you` (`ChangeActor` is `'auto' | 'you'`), with `before` set to
     the filing the Change replaced;
  4. edits the message to show the new filing.
- Sessions are bounded (50, oldest dropped) and are lost on restart. A stale tap is answered "That notice has
  expired — change it in Wealthfolio".
- Callbacks ride the categorize prefix, so the listener's routing and its foreign-chat check apply unchanged. The
  listener (taps) and the sync (notice) share one menu instance, as with `sharedAmazonLabelMenu`.

*If wrong: the notice is noise, or the picker is clumsy. Both can be changed without touching the data.*

### 5. Change log and Undo (approved)

**One new kind, `amazon-items-filed`, records every item filing,** automatic or from a Telegram Change. This changed
after the builder check: "category-filed for one, amazon-split for a split" could not restore a Change that turns a
split into one category, or the other way round.

- **Both sides are filing shapes.** `before` and `after` are each
  `{ categoryId, categoryName } | { lines: [{ categoryId, categoryName, cents }] } | null` (null means no category).
  - Automatic: `before` is the rule's category or null.
  - Change: `before` is the filing it replaced.
- **It also records** the charge (tx key, activity id, bank text, amount, date) and `why: "Amazon: items — …"`.
- **Summary:**
  - "Filed <bank text> under Clothing (Amazon items)" for one category;
  - "Split <bank text> $87.41: Clothing $55.62, Health $31.79" for a split.
- **Undo** puts `before` back exactly:
  - clear any splits;
  - then write `before`'s lines, assign its category, or unassign;
  - **set `noAutoFile` whatever the actor.** For a Change entry it also drops that correction from
    `amazon_item_filings`.
  - Why: today an actor-`you` category Undo doesn't set `noAutoFile` (shared/change-undo.ts:389-392). An Undo that
    leaves the charge uncategorised would then be re-filed next sync from the remembered correction.
- **Redo** puts `after` back the same way.
- **Where Undo runs:** like category entries, from Telegram `/changes` (companion). The add-on's Change log card lists
  the entry and says so. The undo runner gains clear/replace-splits operations on the companion's io only.

### 6. The Amazon card (Claude's calls)

- **The intro:** "Amazon's order emails name the category" becomes "Amazon's emails list what you bought". It also
  says the titles go into the charge's note.
- **The switch "Pick categories with the receipt reader's model":**
  - It shows only when the receipt reader is set up (address saved and switched on) and the companion is at least
    `AMAZON_ITEMS_SINCE = '1.80.0'`.
  - When off, or without the reader, a line says the charges keep their item names, and that categories come from you
    or your Wealthfolio rules.
  - The card's save must merge into `amazon_config`, which holds the mailbox password.
- **The unreadable warning and samples are unchanged.** They now fire only for layouts nobody has seen.

### 7. Redaction (approved)

`shared/amazon-sample.ts`:

- **Greeting:** a line opening `<1–40 chars>, you…` / `, your…` becomes `Jordan, …`. The old `Hello/Hi/Dear` form
  stays.
- **Delivery line:**
  - Matched with `U+00A0` normalised to a space first, an en or em dash accepted in place of the hyphen, and an
    optional trailing `<…>` link, or text after the state such as `United States`.
  - The fixtures' stand-in stays `Jordan - SPRINGFIELD, IL`.
- **Order numbers:** each distinct real number becomes a consistent stand-in, `111-0000001-0000001`,
  `111-0000002-0000002`, and so on in order of appearance. The mapping is shared across the subject and both copies of
  one message, so a pasted sample still parses as one order.
- **The doc comment** (which says order numbers stay) is updated to match.
- **Delivery line, cause unconfirmed:** why the reporter's delivery line wasn't matched isn't known for certain,
  because the sample removed it. So the tests cover each candidate cause (NBSP, en dash, trailing link, trailing
  country).

## Compatibility and rollout

- Ships in the next release (1.80.0), with #95 and, if merged, #94. Both halves are needed: the companion parses mail
  and picks categories, and either host writes the note.
- **Version skew is safe:**
  - An older add-on reading a ledger with item records writes no note (its `amazonDescription` sees no labels), but
    still consumes the record.
  - The companion's sync then matches the same charge (consumed by the same key) and its late-note pass writes the
    titles.
  - An older companion never produces item records.
- **After updating:** unread new-format emails since about Nov 17 are still unread in the mailbox, because unparsed
  mail isn't marked seen. The first poll reads them all. Charges older than the sync's 14-day incremental window then
  need one Telegram `/sync`, as after 1.59. The CHANGELOG says so.
- **Docs:**
  - README's Amazon section;
  - PRIVACY.md: with the switch on, item titles go to the person's own model host;
  - CHANGELOG `[Unreleased]`: Added for items and categories, Fixed for redaction.
- **The PR says "Refs #96", not "Fixes #96".** Replying to and closing the issue waits for Nick, so a reply is
  drafted, not posted.

## Left to the builder

- Exact regexes, and which `<img>` alts are worth a line. Logos and spacers have empty or one-word alts, and none
  may disturb the old reader's patterns: the old fixtures must still pass unchanged.
- Where the notice and menu code live: a new `companion/src/amazon-items-menu.ts` modelled on `amazon-labels.ts` is
  expected.
- Test layout, following each file's existing tests. Every new behaviour needs a test that fails without it, and
  dates are pinned (the forced-2027 check).
