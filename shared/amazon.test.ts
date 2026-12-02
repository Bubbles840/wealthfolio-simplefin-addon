import { describe, it, expect } from 'vitest';
import {
  parseAmazonEmail, mapAmazonLabel, isAmazonNoticeWithoutTotal, classifyAmazonEmail,
  DEFAULT_AMAZON_LABEL_RULES,
} from './amazon.js';

/**
 * Fixtures are the REAL text of Nick's forwarded emails, directional marks and
 * all. Amazon wraps the order number in U+202B and the item count in
 * U+2066/U+2069, which are invisible in a terminal and will silently break any
 * regex written from a screenshot — so they are preserved here deliberately.
 */
const CONFIRMATION_TWO_ORDERS = `
   Your Orders       Your Account       Buy Again
Thanks for your order!
Completed
Ordered
Pending
Shipped
Arriving tomorrow 10 AM – 3 PM

Alex - LOUISVILLE, KY
Order # ‫113-0728509-1925031
⁦1⁩ Lawn & Garden item

View or edit order


Grand Total:\t$21.18


Arriving tomorrow 10 AM – 3 PM

Alex - LOUISVILLE, KY
Order # ‫113-9144805-5261817
⁦1⁩ Nutrition & Wellness item

View or edit order


Grand Total:\t$7.95
`;

const SHIPMENT = `
   Your Orders       Your Account       Buy Again
Your package was shipped!
Completed
Ordered
Completed
Shipped
Arriving tomorrow

Alex - LOUISVILLE, KY
Order # ‫114-7332240-9157866
⁦1⁩ Electronics item

Track package


Total\t$10.55

info icon\tView related transactions in Your Transactions.
`;

/**
 * ~Aug 2026 format change, verified against two real forwarded emails ("Ordered:
 * ⁦1⁩ Essentials item" / "Shipped: ⁦1⁩ Essentials item"). Sanitized: the person/city
 * line and the order id are fake (consistently, everywhere the id appears);
 * everything else — the bare four-line shipping tracker, the split
 * `Grand Total:` / `4.23 USD` with no `$`, and the exact subject wording — is
 * byte-real.
 *
 * The category label is GONE from text/plain entirely in this format; it now
 * lives only in the subject and the HTML (see the *_HTML_AS_TEXT fixtures below).
 */
const CONFIRMATION_SUBJECT = 'Ordered: ⁦1⁩ Essentials item';
const SHIPPED_SUBJECT = 'Shipped: ⁦1⁩ Essentials item';

const CONFIRMATION_NEW_FORMAT_TEXT_PLAIN = `
   Your Orders       Your Account       Buy Again

    Thanks for your order!
Ordered

Shipped

Out for delivery

Delivered

Arriving Monday

Jordan - SPRINGFIELD, IL

Order #
111-1234567-7654321


Grand Total:
4.23 USD
`;

const SHIPMENT_NEW_FORMAT_TEXT_PLAIN = `
   Your Orders       Your Account       Buy Again

    Your package was shipped!
Ordered

Shipped

Out for delivery

Delivered

Arriving tomorrow

Jordan - SPRINGFIELD, IL

Order #
111-1234567-7654321


Total
4.23 USD
`;

/**
 * What `htmlToText` (companion/src/amazon-mail.ts) reduces the real HTML part to
 * — written as a literal here rather than imported, since shared/ never depends
 * on the companion. Byte-real: the BIDI marks around the "1", the preheader's
 * `&#847; &zwnj; &nbsp; &#8199; &shy;` entity junk (already decoded — `&zwnj;`
 * and `&shy;` vanish, `&nbsp;` becomes a space, `&#847;` becomes the invisible
 * combining mark it names), the bare tracker labels, and the lone space token
 * sitting between the `<mj-raw>` cells that wrap the total.
 */
const CONFIRMATION_HTML_AS_TEXT = `
Ordered: ⁦1⁩ Essentials item͏      ͏      ͏

Ordered

Shipped

Out for delivery

Delivered

Arriving Monday

Jordan - SPRINGFIELD, IL

Order #
111-1234567-7654321

⁦1⁩ Essentials item

Grand Total:

  $4.23
`;

const SHIPPED_HTML_AS_TEXT = `
Shipped: ⁦1⁩ Essentials item͏      ͏      ͏

Ordered

Shipped

Out for delivery

Delivered

Arriving tomorrow

Jordan - SPRINGFIELD, IL

Order #
111-1234567-7654321

⁦1⁩ Essentials item

Total

  $4.23
`;

const CONFIRMATION_COMBINED_DOCUMENT =
  `${CONFIRMATION_SUBJECT}\n${CONFIRMATION_NEW_FORMAT_TEXT_PLAIN}\n${CONFIRMATION_HTML_AS_TEXT}`;
const SHIPPED_COMBINED_DOCUMENT =
  `${SHIPPED_SUBJECT}\n${SHIPMENT_NEW_FORMAT_TEXT_PLAIN}\n${SHIPPED_HTML_AS_TEXT}`;

describe('the ~Aug 2026 format change', () => {
  it('does not silently swallow a new-format confirmation as an ignorable notice', () => {
    // THE regression this whole fix is about. Before it: the plain-text total
    // ("4.23 USD", no "$") failed TOTAL, and the bare tracker line "Out for
    // delivery" satisfied the old (too broad) notice wording — so an ORDER
    // CONFIRMATION was misclassified `ignored` and marked read, silently. text/plain
    // alone carries no category label in this format, so there is nothing to
    // recover it from here — `unrecognised` is the correct, LOUD failure.
    const result = classifyAmazonEmail(CONFIRMATION_NEW_FORMAT_TEXT_PLAIN);
    expect(result.status).toBe('unrecognised');
    expect(result.orders).toEqual([]);
  });

  it('recovers the order from the combined document (subject + plain + stripped html)', () => {
    const result = classifyAmazonEmail(CONFIRMATION_COMBINED_DOCUMENT);
    expect(result.status).toBe('orders');
    expect(result.orders).toEqual([expect.objectContaining({
      orderId: '111-1234567-7654321',
      kind: 'ordered',
      totalCents: 423,
      itemCount: 1,
      labels: ['Essentials'],
    })]);
  });

  it('reads the shipment the same way', () => {
    const result = classifyAmazonEmail(SHIPPED_COMBINED_DOCUMENT);
    expect(result.status).toBe('orders');
    expect(result.orders).toEqual([expect.objectContaining({
      orderId: '111-1234567-7654321',
      kind: 'shipped',
      totalCents: 423,
      itemCount: 1,
      labels: ['Essentials'],
    })]);
  });

  it('still ignores a genuine delivery notice, tracker lines and all', () => {
    // The safety net must still work: a real notice, distinguished from the
    // confirmation above only by saying "was delivered" and carrying no total.
    const body = [
      'Ordered',
      'Shipped',
      'Out for delivery',
      'Delivered',
      'Your package was delivered!',
      'Jordan - SPRINGFIELD, IL',
      'Order #',
      '111-1234567-7654321',
    ].join('\n');
    expect(classifyAmazonEmail(body).status).toBe('ignored');
  });
});

describe('parseAmazonEmail', () => {
  it('returns one record per order, because a single email can carry several', () => {
    const rows = parseAmazonEmail(CONFIRMATION_TWO_ORDERS);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      orderId: '113-0728509-1925031',
      kind: 'ordered',
      totalCents: 2118,
      itemCount: 1,
      labels: ['Lawn & Garden'],
    });
    expect(rows[1]).toMatchObject({
      orderId: '113-9144805-5261817',
      totalCents: 795,
      labels: ['Nutrition & Wellness'],
    });
  });

  it('reads a shipment email, whose total is what the bank will actually charge', () => {
    // Amazon charges on shipment, so this figure — not the confirmation's grand
    // total, which can span several shipments — is the one that matches a charge.
    const rows = parseAmazonEmail(SHIPMENT);
    expect(rows).toEqual([expect.objectContaining({
      orderId: '114-7332240-9157866',
      kind: 'shipped',
      totalCents: 1055,
      itemCount: 1,
      labels: ['Electronics'],
    })]);
  });

  it('splits a mixed order into its labels', () => {
    // Documented form: "2 Home Improvement and Skincare items". The " and " is
    // itself the signal that an order spans categories.
    const rows = parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦2⁩ Home Improvement and Skincare items\nGrand Total:\t$48.10`,
    );
    expect(rows[0]).toMatchObject({
      itemCount: 2,
      labels: ['Home Improvement', 'Skincare'],
      totalCents: 4810,
    });
  });

  it('keeps an ampersand label whole rather than splitting on it', () => {
    // "Lawn & Garden" is ONE label. Splitting on "&" as well as " and " would
    // turn it into two, and then every single-category garden order would look
    // mixed and stop being auto-categorized.
    const rows = parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦1⁩ Lawn & Garden item\nGrand Total:\t$9.99`,
    );
    expect(rows[0].labels).toEqual(['Lawn & Garden']);
  });

  it('reads the "N items: 1 A, 1 B, and 4 others" body a 3+ category order uses', () => {
    // VERBATIM from the live account, marks included. This is the body form, and it
    // is nothing like the subject line ("6 Home Improvement, Bath, and other
    // items"): the count comes first, the line ends with "others" rather than
    // "items", and every category carries its OWN item count.
    const rows = parseAmazonEmail(`   Your Orders       Your Account       Buy Again
Thanks for your order!
Completed
Ordered
Pending
Shipped
Pending
Out for delivery
Pending
Delivered
Arriving Monday

Alex - LOUISVILLE, KY
Order # ‫114-2207730-9919412
⁦6⁩ items: ⁦1⁩ Home Improvement, ⁦1⁩ Bath, and ⁦4⁩ others


View or edit order


Grand Total:	$120.52
`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orderId: '114-2207730-9919412',
      kind: 'ordered',
      totalCents: 12052,
      // The LEADING count is the order's item count, not the first category's.
      itemCount: 6,
      labels: ['Home Improvement', 'Bath'],
      // "4 others" — four of the six items are in categories Amazon did not name.
      partial: true,
    });
  });

  it('reads the same body form when nothing was withheld', () => {
    const rows = parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦2⁩ items: ⁦1⁩ Grocery, and ⁦1⁩ Skincare\nGrand Total:\t$18.40`,
    );
    expect(rows[0].labels).toEqual(['Grocery', 'Skincare']);
    expect(rows[0].partial).toBeFalsy();
    expect(rows[0].itemCount).toBe(2);
  });

  it('splits the comma form a three-plus-category order uses', () => {
    // REAL subjects from the live account: "Ordered: 6 Home Improvement, Bath, and
    // other items" and "5 Bath, Grocery, and other items". Three or more categories
    // are comma-separated, not " and "-separated, and splitting on " and " alone
    // produced the garbage label "Home Improvement, Bath," plus a bogus "other".
    const rows = parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦6⁩ Home Improvement, Bath, and other items\nGrand Total:\t$132.44`,
    );
    expect(rows[0].labels).toEqual(['Home Improvement', 'Bath']);
    // "other" is not a category — it is Amazon declining to list the rest. Recorded
    // as a flag so the label list is known to be incomplete rather than looking
    // exhaustive.
    expect(rows[0].partial).toBe(true);
    expect(rows[0].itemCount).toBe(6);
  });

  it('marks a two-category order complete, since nothing was withheld', () => {
    // "Ordered: 2 Lawn & Garden and Nutrition & Wellness items" — also real. Both
    // categories are named, so this list IS exhaustive.
    const rows = parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦2⁩ Lawn & Garden and Nutrition & Wellness items\nGrand Total:\t$29.13`,
    );
    expect(rows[0].labels).toEqual(['Lawn & Garden', 'Nutrition & Wellness']);
    expect(rows[0].partial).toBeFalsy();
  });

  it('parses thousands separators in the total', () => {
    const rows = parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦1⁩ Electronics item\nGrand Total:\t$1,299.00`,
    );
    expect(rows[0].totalCents).toBe(129900);
  });

  it('accepts the "N.NN USD" total ~Aug 2026 introduced alongside the "$N.NN" form', () => {
    const rows = parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦1⁩ Electronics item\nTotal 4.23 USD`,
    );
    expect(rows[0].totalCents).toBe(423);
  });

  it('rounds the unrounded float the plain-text copy prints', () => {
    // Live from 2026-09-15: `Total` / `10.799999999999999 USD` for a $10.80
    // shipment. Exactly-two-decimals refused it, and the order was lost.
    const rows = parseAmazonEmail(
      'Your package was shipped!\nOrder # 113-2704312-9904237\n1 Hair Care item\nTotal\n10.799999999999999 USD',
    );
    expect(rows[0].totalCents).toBe(1080);
  });

  it('does not read an item subtotal as the total', () => {
    const rows = parseAmazonEmail(
      'Thanks for your order!\nOrder # 111-2223334-4445556\n1 Electronics item\nItem Subtotal: $9.00\nGrand Total: $9.54',
    );
    expect(rows[0].totalCents).toBe(954);
  });

  it('still refuses a bare number with neither $ nor USD as a total', () => {
    // A number alone is not a price — it could be anything else on the line. Only
    // a currency-marked figure is trusted.
    expect(parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦1⁩ Electronics item\nTotal 4.23`,
    )).toEqual([]);
  });

  it('skips an email it does not recognise instead of guessing', () => {
    // Amazon changed this format on 2026-07-08 and may again. A parser that
    // guesses puts a wrong category on real money — silently, since a wrong
    // category looks exactly like a right one. Absent is the safe direction.
    expect(parseAmazonEmail('Your Amazon.com account was accessed from a new device')).toEqual([]);
    expect(parseAmazonEmail('')).toEqual([]);
    // An order with no recoverable total is useless for matching, so it is not
    // half-reported.
    expect(parseAmazonEmail(
      `Thanks for your order!\nOrder # ‫111-2223334-4445556\n⁦1⁩ Electronics item`,
    )).toEqual([]);
  });
});

describe('isAmazonNoticeWithoutTotal', () => {
  it('recognises a delivery notice, which restates no price', () => {
    // Real forwarded message from the live mailbox. Amazon billed on shipment, so a
    // delivery notice carries no total and can never match a charge. Expected, not
    // a parse failure — every order produces one.
    const body = [
      '---------- Forwarded message ---------',
      'From: Amazon.com <order-update@amazon.com>',
      'Subject: Delivered: ⁦1⁩ Electronics item',
      'Delivered: ⁦1⁩ Electronics item',
    ].join('\n');
    expect(parseAmazonEmail(body)).toEqual([]);
    expect(isAmazonNoticeWithoutTotal(body)).toBe(true);
  });

  it('does NOT swallow an order confirmation that says "Arriving"', () => {
    // THE trap. Confirmations say "Arriving Monday" a few lines above their Grand
    // Total, so matching on "arriving" would file a confirmation whose total stopped
    // parsing as an ignorable notice — turning a real format change invisible, which
    // is the one outcome this module must never produce.
    const body = 'Thanks for your order!\nArriving Monday\nOrder # ‫114-2207730-9919412\n⁦1⁩ Bath item';
    expect(parseAmazonEmail(body)).toEqual([]);
    expect(isAmazonNoticeWithoutTotal(body)).toBe(false);
  });

  it('stops ignoring a delivery notice that does carry a total', () => {
    // If Amazon changes its mind and starts including a price, that notice becomes
    // usable and must not be silently dropped.
    // Item line AFTER the order number, as real emails lay it out: the parser
    // slices per-order at each `Order #` marker, so anything above the first one
    // belongs to no order.
    const body = 'Delivered: item shipped\nOrder # ‫114-7332240-9157866\n⁦1⁩ Electronics item\nTotal\t$10.55';
    expect(isAmazonNoticeWithoutTotal(body)).toBe(false);
    expect(parseAmazonEmail(body)[0]).toMatchObject({ kind: 'delivered', totalCents: 1055 });
  });

  it('is not fooled by non-Amazon text', () => {
    expect(isAmazonNoticeWithoutTotal('Your package was shipped!')).toBe(false);
    expect(isAmazonNoticeWithoutTotal('')).toBe(false);
  });

  it('does not treat the bare shipping-tracker labels as notice wording', () => {
    // The 2026-08 loophole, isolated from the total question. Every Amazon email
    // — confirmations included — now carries the four-line progress tracker as
    // bare labels with no colon: "Ordered" / "Shipped" / "Out for delivery" /
    // "Delivered". The old wording list matched the bare substring "out for
    // delivery", which every one of these lines satisfies regardless of total. If
    // this ever regresses, a confirmation whose total genuinely fails to parse for
    // some unrelated reason gets filed as an ignorable notice instead of staying a
    // loud "unrecognised" — so this must be false on tracker lines alone, total or
    // no total.
    const trackerOnly = 'Ordered\nShipped\nOut for delivery\nDelivered\nThanks for your order!';
    expect(isAmazonNoticeWithoutTotal(trackerOnly)).toBe(false);
  });
});

describe('classifyAmazonEmail', () => {
  // This function exists to be the ONE answer. The poll and the amazon-check
  // diagnostic each used to classify independently, and drifted the moment one
  // learned about delivery notices — the check called a message an unrecognised
  // failure while the sync would have skipped it as expected. A diagnostic whose
  // whole job is "tell me what the sync will do" is worse than useless when it
  // disagrees, because it sends you hunting a bug that is not there.
  it('separates orders, expected skips, and real failures', () => {
    expect(classifyAmazonEmail(
      `Thanks for your order!\nOrder # ‫113-0728509-1925031\n⁦1⁩ Lawn & Garden item\nGrand Total:\t$21.18`,
    ).status).toBe('orders');

    expect(classifyAmazonEmail('Delivered: ⁦1⁩ Electronics item').status).toBe('ignored');

    // Amazon-shaped but broken: a confirmation whose total no longer parses must
    // stay a visible failure, never get filed as a harmless notice.
    expect(classifyAmazonEmail(
      'Thanks for your order!\nArriving Monday\nOrder # ‫114-2207730-9919412\n⁦1⁩ Bath item',
    ).status).toBe('unrecognised');

    expect(classifyAmazonEmail('Your account was accessed from a new device').status)
      .toBe('unrecognised');
  });

  it('returns the same orders parseAmazonEmail does', () => {
    const body = `Thanks for your order!\nOrder # ‫113-0728509-1925031\n⁦1⁩ Lawn & Garden item\nGrand Total:\t$21.18`;
    expect(classifyAmazonEmail(body).orders).toEqual(parseAmazonEmail(body));
  });
});

describe('mapAmazonLabel', () => {
  const map = (label: string) => mapAmazonLabel(label, DEFAULT_AMAZON_LABEL_RULES, 'Shopping');

  it('maps the labels seen on the live account', () => {
    expect(map('Lawn & Garden')).toBe('Housing');
    expect(map('Nutrition & Wellness')).toBe('Health & Wellness');
    expect(map('Electronics')).toBe('Electronics');
  });

  it('maps labels reported elsewhere but never seen here', () => {
    expect(map('Baking')).toBe('Groceries');
    expect(map('Essentials')).toBe('Groceries');
    expect(map('Skincare')).toBe('Personal Care');
    expect(map('Home Improvement')).toBe('Housing');
  });

  it('maps a label nobody has seen yet, which is the whole point of patterns', () => {
    // Amazon's labels are plain English and the set is likely hundreds long and
    // still growing, so an exact-match table would be permanently incomplete.
    // These are labels invented for this test and never observed anywhere.
    expect(map('Vitamins & Supplements')).toBe('Health & Wellness');
    expect(map('Coffee & Tea')).toBe('Groceries');
    expect(map('Dog Food')).toBe('Pet Care');
    expect(map('Computer Accessories')).toBe('Electronics');
  });

  it('is case- and spacing-insensitive, since the label is display text', () => {
    expect(map('LAWN AND GARDEN')).toBe('Housing');
    expect(map('  electronics  ')).toBe('Electronics');
  });

  it('falls back to the default rather than leaving a charge uncategorized', () => {
    // The user explicitly does not want things arriving uncategorized. An
    // unmatched label is filed in the default and REPORTED (see the caller), so
    // it is one pattern away from correct rather than silently missing.
    // A real Amazon department the patterns deliberately do not cover. ('Watersports'
    // was the first choice and was a bad test: it matches /sport/ and lands in
    // Entertainment, which is correct behaviour, not a miss.)
    expect(map('Industrial & Scientific')).toBe('Shopping');
    expect(mapAmazonLabel('Industrial & Scientific', DEFAULT_AMAZON_LABEL_RULES, 'Other')).toBe('Other');
  });

  it('reports no match distinctly from a match, so the caller can announce it', () => {
    expect(mapAmazonLabel('Industrial & Scientific', DEFAULT_AMAZON_LABEL_RULES, 'Shopping', true))
      .toBeNull();
    expect(mapAmazonLabel('Electronics', DEFAULT_AMAZON_LABEL_RULES, 'Shopping', true))
      .toBe('Electronics');
  });
});

describe('the September 2026 layout: item line BEFORE the order number', () => {
  // Live, 2026-09-14 (subject "Ordered 1 item: Hair Care"): the category line
  // moved above "Order #". Splitting at "Order #" left each order's item line
  // in the previous chunk, so the email read as unrecognised.
  const SEPT = [
    'Ordered 1 item: Hair Care',
    'Your Orders', 'Your Account', 'Buy Again',
    'Thanks for your order!',
    'Ordered', 'Shipped', 'Out for delivery', 'Delivered',
    'Arriving Wednesday',
    '⁦1⁩ Hair Care item',
    'Alex - LOUISVILLE, KY',
    'Order # ‫113-2704312-9904237',
    'View or edit order',
    'Grand Total:',
    '$10.80',
  ].join('\n');

  it('reads the order, its label and its total', () => {
    expect(parseAmazonEmail(SEPT)).toEqual([{
      orderId: '113-2704312-9904237', kind: 'ordered', totalCents: 1080, itemCount: 1, labels: ['Hair Care'],
    }]);
  });

  it('gives each order in a two-order email its own label', () => {
    const two = [
      'Thanks for your order!',
      '1 Hair Care item', 'Order # 113-0000000-0000001', 'Grand Total:', '$10.80',
      '2 Books items', 'Order # 113-0000000-0000002', 'Grand Total:', '$25.00',
    ].join('\n');
    const orders = parseAmazonEmail(two);
    expect(orders.map((o) => [o.orderId, o.labels[0], o.totalCents])).toEqual([
      ['113-0000000-0000001', 'Hair Care', 1080],
      ['113-0000000-0000002', 'Books', 2500],
    ]);
  });
});

describe('reading each copy of an email separately', () => {
  // Since 2026-09-15 Amazon's plain-text copy carries its own "Order #" but no
  // category line, and prints its total as an unrounded float. Glued into one
  // document with the HTML copy, the category and the only readable total fell
  // into different chunks and every shipment read as unrecognised.
  const html = [
    'Your package was shipped!', '1 Hair Care item', 'Order #', '113-2704312-9904237', 'Total', '  $10.80',
  ].join('\n');
  const plain = [
    'Your package was shipped!', 'Order #', '113-2704312-9904237', 'Total', '10.799999999999999 USD',
  ].join('\n');

  it('takes the category from the copy that has it and checks the totals agree', () => {
    expect(parseAmazonEmail({ subject: 'Shipped 1 item: Hair Care', plain, html })).toEqual([{
      orderId: '113-2704312-9904237', kind: 'shipped', totalCents: 1080, itemCount: 1, labels: ['Hair Care'],
    }]);
  });

  it('refuses an order whose copies state different totals', () => {
    const wrong = plain.replace('10.799999999999999', '12.50');
    expect(classifyAmazonEmail({ subject: 'Shipped 1 item: Hair Care', plain: wrong, html }).status)
      .toBe('unrecognised');
  });

  it('falls back to the subject when no body copy names a category', () => {
    const bare = html.replace('1 Hair Care item\n', '');
    expect(parseAmazonEmail({ subject: 'Shipped 1 item: Hair Care', plain, html: bare })[0].labels)
      .toEqual(['Hair Care']);
  });

  it('marks a subject list ending "and more" as partial', () => {
    const bare = html.replace('1 Hair Care item\n', '');
    const [order] = parseAmazonEmail({
      subject: 'Shipped 4 items: Electronics, Irons & Steamers, and more', plain, html: bare,
    });
    expect(order).toMatchObject({ itemCount: 4, labels: ['Electronics', 'Irons & Steamers'], partial: true });
  });

  it('takes the email type from the subject verb', () => {
    const neutral = html.replace('Your package was shipped!\n', '');
    expect(parseAmazonEmail({ subject: 'Shipped 1 item: Hair Care', html: neutral })[0].kind).toBe('shipped');
  });

  it('prefers the grand total when a copy also states a per-shipment total', () => {
    const [order] = parseAmazonEmail({
      html: ['Thanks for your order!', '1 Books item', 'Order #', '113-0000000-0000009', 'Total $5.00', 'Grand Total: $9.54'].join('\n'),
    });
    expect(order.totalCents).toBe(954);
  });

  const htmlTwo = [
    'Thanks for your order!',
    '1 Hair Care item', 'Order # 113-0000000-0000001', 'Grand Total:', '$10.80',
    '2 Books items', 'Order # 113-0000000-0000002', 'Grand Total:', '$25.00',
  ].join('\n');
  const plainTwo = (second: string) => [
    'Thanks for your order!',
    'Order # 113-0000000-0000001', 'Grand Total:', '10.80 USD',
    'Order # 113-0000000-0000002', 'Grand Total:', `${second} USD`,
  ].join('\n');

  it('pairs several orders inside one copy when the other copy agrees', () => {
    expect(parseAmazonEmail({ html: htmlTwo, plain: plainTwo('25.00') }).map((o) => [o.orderId, o.totalCents]))
      .toEqual([['113-0000000-0000001', 1080], ['113-0000000-0000002', 2500]]);
  });

  it('counts a multi-order email as unreadable when another copy contradicts one order', () => {
    // Dropping just the contradicted order would mark the message read with no
    // warning and no sample — a layout change hidden behind the orders that
    // still parsed. The whole message stays unread instead, and is sampled.
    expect(classifyAmazonEmail({ html: htmlTwo, plain: plainTwo('26.00') }))
      .toEqual({ orders: [], status: 'unrecognised' });
  });
});

describe('cancellation notices', () => {
  const CANCELLED = {
    subject: 'Item cancelled successfully: "Example item..."',
    plain: [
      'Your items were cancelled',
      'Your order was cancelled. You have not been charged for this order.',
      'Order #', '113-2018846-2323410', 'Quantity: 1', '8.39 USD',
    ].join('\n'),
  };

  it('skips a cancellation and names the order it cancels', () => {
    expect(classifyAmazonEmail(CANCELLED)).toEqual({
      orders: [], status: 'ignored', cancelledOrderIds: ['113-2018846-2323410'],
    });
  });

  it('does not take an unreadable order email for a cancellation because it mentions one', () => {
    // A confirmation in a layout the parser cannot read yet that happens to
    // mention cancelling. Skipping it as a cancellation would mark it read with
    // no warning — the 2026-08 delivery-notice failure again.
    expect(classifyAmazonEmail({
      subject: 'Ordered 1 item: Hair Care',
      plain: 'Thanks for your order!\nOrder # 113-0000000-0000004\nIf an item has been cancelled, you will not be charged.\nOrder total 10,80 €',
    }).status).toBe('unrecognised');
  });

  it('does not skip a cancellation notice that states a total', () => {
    // A total means money moved (a refund, a part-cancelled order): not the
    // nothing-was-charged notice this skip exists for.
    expect(classifyAmazonEmail({
      subject: 'Item cancelled successfully: "Example item..."',
      plain: 'Your order was cancelled.\nOrder # 113-0000000-0000005\nRefund Total: $8.39',
    }).status).toBe('unrecognised');
  });

  it('still reads the order in a shipment that mentions a cancelled item', () => {
    const r = classifyAmazonEmail(
      'Your package was shipped!\nOne item was cancelled.\nOrder # 113-0000000-0000003\n1 Books item\nTotal $12.00',
    );
    expect(r.status).toBe('orders');
    expect(r.cancelledOrderIds).toBeUndefined();
  });
});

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

  it('caps a title by characters, never cutting an emoji in half', () => {
    // The emoji is the 150th character but two UTF-16 units: a code-unit cut leaves a lone surrogate in the ledger.
    const [order] = read(['Order # 111-0000001-0000001', `[${'x'.repeat(149)}😀 and more]`, 'Quantity: 1', '$100', 'Total $1.07']);
    expect(order.items![0].title).toBe(`${'x'.repeat(149)}😀`);
  });

  it("drops a trailing '...' or ' | ...' however much space comes before it", () => {
    const [order] = read([
      'Order # 111-0000001-0000001', `[Desk Lamp${' '.repeat(40)}|${' '.repeat(3)}…]`, 'Quantity: 1', '$100',
      'Total $1.07',
    ]);
    expect(order.items![0].title).toBe('Desk Lamp');
    const [visible] = read(['Order # 111-0000001-0000001', `Reading Lamp${' '.repeat(40)}...`, 'Quantity: 1', '$100', 'Total $1.07']);
    expect(visible.items![0].title).toBe('Reading Lamp');
    // A "|" with no space before it is part of the title, as before.
    const [kept] = read(['Order # 111-0000001-0000001', '[Anker|...]', 'Quantity: 1', '$100', 'Total $1.07']);
    expect(kept.items![0].title).toBe('Anker|');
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

  describe('refusals (fix round 1)', () => {
    const A = 'Order # 111-0000001-0000001';
    const B = 'Order # 111-0000002-0000002';

    it('voids a multi-order copy whose order states two figures, with no Grand Total preference', () => {
      expect(read([A, '[Boots]', 'Quantity: 1', '$5098', 'Total $55.62', B, '[Socks]', 'Quantity: 2', '$999', 'Total $21.38', 'Grand Total: $77.00'])).toEqual([]);
      expect(read([A, '[Boots]', 'Quantity: 1', '$5098', 'Total $55.62', 'Grand Total: $60.00', B, '[Socks]', 'Quantity: 2', '$999', 'Total $21.38'])).toEqual([]);
    });

    it('voids a multi-order copy where a new order number has no items of its own', () => {
      expect(read([A, B, '[Boots]', 'Quantity: 1', '$5098', 'Total $55.62'])).toEqual([]);
    });

    it('still skips a repeated mention of an order already read', () => {
      expect(read([A, '[Boots]', 'Quantity: 1', '$5098', 'Total $55.62', A])).toHaveLength(1);
    });

    it('reads no price from "$50" then "98", nor from a bare "$24"', () => {
      expect(read([A, '[Boots]', 'Quantity: 1', '$50', '98', 'Total $55.62'])[0].items![0].unitCents).toBeNull();
      expect(read([A, '[Boots]', 'Quantity: 1', '$24', 'Total $55.62'])[0].items![0].unitCents).toBeNull();
      expect(read([A, '[Boots]', 'Quantity: 1', '$598', 'Total $55.62'])[0].items![0].unitCents).toBe(598);
    });

    it('never takes a subtotal, tax or shipping amount for an item with no price', () => {
      for (const stop of ['Item Subtotal: $55.62', 'Estimated tax', 'Shipping & Handling']) {
        expect(read([A, '[Boots]', 'Quantity: 1', stop, '$55.62', 'Total $55.62'])[0].items![0].unitCents).toBeNull();
      }
    });

    it('does not take "Quantity: 0" for an item', () => {
      expect(read([A, '[Boots]', 'Quantity: 0', '$5098', 'Total $55.62'])).toEqual([]);
    });

    it('reads the plain-text copy of Amazon Text: links, URL lines and action labels are not titles', () => {
      const [order] = read([
        A, 'Track package', 'https://www.amazon.com/progress-tracker/package', "Lands' End Waterproof Insulated W...",
        'https://www.amazon.com/dp/B0ABC', 'Quantity: 1', '50.98 USD', 'Total', '55.62 USD',
      ]);
      expect(order.items).toEqual([{ title: "Lands' End Waterproof Insulated W", quantity: 1, unitCents: 5098 }]);
    });

    it('reads nothing when the only title candidates are an action label and a URL', () => {
      expect(read([A, 'Track package', 'https://www.amazon.com/dp/B0ABC', 'Quantity: 1', '$5098', 'Total $55.62'])).toEqual([]);
    });

    it('lets the longest alt text win over a badge', () => {
      expect(read([A, '[Boots, Black, 6.5]', '[Prime]', 'Quantity: 1', '$5098', 'Total $55.62'])[0].items![0].title).toBe('Boots, Black, 6.5');
    });

    it('reads a new-layout email whose visible title looks like a category line', () => {
      const [order] = read([A, '3 Pack Kitchen Storage Items', 'Quantity: 1', '$1299', 'Total $13.99']);
      expect(order).toMatchObject({ labels: [], itemCount: 1, items: [{ title: '3 Pack Kitchen Storage Items', quantity: 1, unitCents: 1299 }] });
    });

    it('reads a title two lines above its quantity (URL between) as an item, not a category', () => {
      const [order] = read([A, '3 Pack Kitchen Storage Items', 'https://www.amazon.com/dp/B0ABC', 'Quantity: 1', '24.99 USD', 'Total', '26.74 USD']);
      expect(order).toMatchObject({ labels: [], itemCount: 1, items: [{ title: '3 Pack Kitchen Storage Items', quantity: 1, unitCents: 2499 }] });
    });

    it('does not let a hidden title span drop an order id or total the old reader cross-checks', () => {
      // Single order: the old-layout total $99.99 contradicts the item reading's $10.80.
      expect(parseAmazonEmail({
        subject: 'Shipped: "x"',
        html: ['1 Hair Care item', A, 'Total $99.99', '[Shampoo]', 'Quantity: 1', '$1080', 'Total $10.80'].join('\n'),
      })).toEqual([]);
      // Several orders: ids on their own lines (as Amazon's HTML), plus an old-layout plain copy.
      expect(parseAmazonEmail({
        subject: 'Shipped: "x"',
        html: ['Order #', '111-0000001-0000001', '[Shoes]', 'Quantity: 1', '$5098', 'Total $55.62',
          'Order #', '111-0000002-0000002', '[Socks]', 'Quantity: 2', '$999', 'Total $99.99'].join('\n'),
        plain: ['1 Shoes item', A, 'Total $55.62', '2 Socks items', B, 'Total $21.38'].join('\n'),
      })).toEqual([]);
    });

    it('voids the copy on a quantity it cannot read, rather than merging two items', () => {
      expect(read([A, '[Boots, Black, 6.5]', 'Quantity: 1', '$5098', '[Socks, wool, 6 pack]', 'Quantity: 0', '$999',
        '[Hat]', 'Quantity: 1', '$1500', 'Total $65.98'])).toEqual([]);
    });

    it('ignores a subject that looks like a category when the body is the new layout', () => {
      const [order] = read([A, '[100 Pack Zip Ties, Black]', 'Quantity: 1', '$999', 'Total $10.69'], 'Ordered: 100 Pack Zip Ties... and 2 more items');
      expect(order).toMatchObject({ labels: [], items: [{ title: '100 Pack Zip Ties, Black', quantity: 1, unitCents: 999 }] });
    });

    it('never joins a price\'s cents line and the next title into a category line', () => {
      // The HTML writes a price as `$` / `50` / `98`; an item with no alt line and a
      // title ending in "Items" comes next. `98 Kitchen Storage Items` is not a line.
      const html = ['Order #', '111-0000001-0000001', 'Track package', '[Boots]', 'Boots...', 'Quantity: 1', '$', '50', '98',
        'Kitchen Storage Items', 'Quantity: 1', '$', '4', '99', 'Total', '$55.97'];
      const boots = { title: 'Boots', quantity: 1, unitCents: 5098 };
      const expected = [{
        orderId: '111-0000001-0000001', kind: 'shipped', totalCents: 5597, itemCount: 2, labels: [],
        items: [boots, { title: 'Kitchen Storage Items', quantity: 1, unitCents: 499 }],
      }];
      expect(parseAmazonEmail({ subject: 'Shipped: "Boots..."', html: html.join('\n') })).toEqual(expected);
      expect(parseAmazonEmail({ subject: 'Shipped: "Boots..."', html: [...html.slice(0, 9), '', ' ', ...html.slice(9)].join('\n') }))
        .toEqual(expected);
      expect(read([A, '[Boots]', 'Quantity: 1', '$', '50', '98', 'Drawer Organizer for Small Items', 'Quantity: 2', '$', '4', '99',
        'Grand Total:', '$60.96'], 'Ordered: "x"')).toEqual([{
        orderId: '111-0000001-0000001', kind: 'ordered', totalCents: 6096, itemCount: 3, labels: [],
        items: [boots, { title: 'Drawer Organizer for Small Items', quantity: 2, unitCents: 499 }],
      }]);
    });

    it('voids the copy on an unreadable quantity above the first order number', () => {
      expect(read(['[Socks]', 'Quantity: 0', '$999', A, '[Hat]', 'Quantity: 1', '$1500', 'Total $15.00'])).toEqual([]);
    });
  });

  it('reports such an email as orders, so it is marked read', () => {
    expect(classifyAmazonEmail({ subject: 'Shipped: "Lands\' End Waterproof..."', plain: SHIPPED.join('\n') }).status).toBe('orders');
  });
});
