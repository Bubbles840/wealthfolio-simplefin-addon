import { describe, it, expect } from 'vitest';
import { redactAmazonText, toAmazonMailSample, amazonSamplesAsFixtureText, AMAZON_SAMPLE_LIMIT } from './amazon-sample.js';

describe('redactAmazonText', () => {
  it('replaces the delivery line with the fixtures\' stand-in', () => {
    expect(redactAmazonText('Arriving tomorrow\nAlex - LOUISVILLE, KY\nOrder #'))
      .toBe('Arriving tomorrow\nJordan - SPRINGFIELD, IL\nOrder #');
  });

  it('removes a personal address, name included, but keeps Amazon\'s own', () => {
    // A hand-forwarded order carries the forwarder's address AND Amazon's in its
    // From: lines; the forwarded-mail check needs Amazon's to recognise it.
    expect(redactAmazonText('From: Alex Rivera <nick@example.com>\nFrom: "Amazon.com" <auto-confirm@amazon.com>'))
      .toBe('From: <email>\nFrom: "Amazon.com" <auto-confirm@amazon.com>');
    expect(redactAmazonText('Questions? Write to nick@example.com')).toBe('Questions? Write to <email>');
  });

  it('finds the delivery line inside Amazon\'s invisible direction marks', () => {
    expect(redactAmazonText('Order #\n\u202BAlex - LOUISVILLE, KY\u202C')).toBe('Order #\nJordan - SPRINGFIELD, IL');
  });

  it('finds a delivery line with a mixed-case city and a ZIP code', () => {
    expect(redactAmazonText('Alex Rivera - Louisville, KY 40202')).toBe('Jordan - SPRINGFIELD, IL');
  });

  it('removes the name from a greeting and the digits from a card', () => {
    // A refund notice — the first unseen layout the spec expects — opens with a
    // greeting and names the card it refunded to.
    expect(redactAmazonText('Hello Alex,\nRefunded to Visa ending in 4321'))
      .toBe('Hello Jordan,\nRefunded to Visa ending in 0000');
  });

  it('drops link query strings, which carry tracking and shipment codes', () => {
    expect(redactAmazonText('https://www.amazon.com/progress-tracker/package?orderId=1&shipmentId=X'))
      .toBe('https://www.amazon.com/progress-tracker/package');
    expect(redactAmazonText('[here.](https://www.amazon.com/print.html?orderID=1) One'))
      .toBe('[here.](https://www.amazon.com/print.html) One');
  });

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
});

describe('toAmazonMailSample', () => {
  it('keeps the copies apart, redacted, without blank lines', () => {
    const s = toAmazonMailSample({
      date: '2026-10-05T17:11:52.000Z',
      from: 'shipment-tracking@amazon.com',
      parts: { subject: 'Shipped 1 item: Hair Care', plain: 'Order #\n\n   \nAlex - LOUISVILLE, KY', html: '1 Hair Care item' },
    });
    expect(s).toEqual({
      at: '2026-10-05T17:11:52.000Z',
      from: 'shipment-tracking@amazon.com',
      subject: 'Shipped 1 item: Hair Care',
      plain: 'Order #\nJordan - SPRINGFIELD, IL',
      html: '1 Hair Care item',
    });
  });

  it('hides a sender that is not Amazon', () => {
    expect(toAmazonMailSample({ date: 'd', from: 'nick@example.com', parts: {} }).from).toBe('<email>');
  });

  it('trims each copy to 80 lines and 4,000 characters', () => {
    const long = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    const s = toAmazonMailSample({ date: 'd', parts: { plain: long } });
    expect(s.plain.split('\n').length).toBeLessThanOrEqual(80);
    expect(s.plain.length).toBeLessThanOrEqual(4000);
  });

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

  it('keeps at most five', () => {
    expect(AMAZON_SAMPLE_LIMIT).toBe(5);
  });
});

describe('amazonSamplesAsFixtureText', () => {
  it('writes the fixture shape, copies as line arrays', () => {
    const sample = { at: '2026-10-05T17:11:52.000Z', from: 'shipment-tracking@amazon.com', subject: 'S', plain: 'a\nb', html: 'c' };
    expect(JSON.parse(amazonSamplesAsFixtureText([sample]))).toEqual([{
      note: 'Captured 2026-10-05 from shipment-tracking@amazon.com',
      subject: 'S', plain: ['a', 'b'], html: ['c'],
    }]);
  });
});
