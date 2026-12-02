import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { AmazonCard, useAmazonDraft } from './AmazonCard';
import type { SecretsStore } from '../utils/secrets';
import { AMAZON_SUBCATEGORIES_SINCE } from '../../shared/version';

const catalog = (...names: string[]) =>
  names.map((name) => ({
    name, parent: null as string | null, icon: null, color: null,
    hasBudget: false, hasSpend: false,
  }));

/**
 * The card's draft now lives in the PAGE, not in the card — it holds an IMAP app
 * password and the Advanced panel is unmounted on every tab switch, so state
 * owned here was silently destroyed (see `useAmazonDraft`). These tests keep
 * asserting against the card itself, so this stands in for the page: it calls the
 * hook and hands the result down, exactly as `SyncPage` does.
 */
function Harness({ store, ...rest }: { store: SecretsStore } & Record<string, any>) {
  const amazon = useAmazonDraft(store);
  return <AmazonCard {...(rest as any)} amazon={amazon} />;
}

function makeProps(over: Record<string, any> = {}) {
  const store = {
    getAmazonConfig: vi.fn(async () => null as any),
    setAmazonConfig: vi.fn(async () => {}),
    getAmazonLabels: vi.fn(async () => ({} as any)),
    getAmazonMailStatus: vi.fn(async () => null as any),
  } as unknown as SecretsStore;
  return {
    store,
    cardId: 'amazon',
    guideId: 'amazon-guide',
    open: true,
    guideOpen: false,
    onToggle: vi.fn(),
    onToggleGuide: vi.fn(),
    categories: catalog('Housing', 'Groceries', 'Shopping'),
    ...over,
  };
}

describe('AmazonCard', () => {
  it('summarises being unconfigured as charges staying uncategorized', async () => {
    // The summary is what a collapsed card shows, so it has to answer "is this
    // doing anything for me?" rather than just naming the feature.
    const props = makeProps({ open: false });
    render(<Harness {...props} />);
    expect(await screen.findByText(/Not set up/i)).toBeTruthy();
  });

  it('saves the three fields the companion needs', async () => {
    const props = makeProps();
    render(<Harness {...props} />);
    await screen.findByLabelText(/IMAP server/i);

    fireEvent.change(screen.getByLabelText(/Mailbox address/i), {
      target: { value: 'receipts@gmail.com' },
    });
    fireEvent.change(screen.getByLabelText(/App password/i), {
      target: { value: 'abcd efgh ijkl mnop' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon Settings/i }));

    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
    expect((props.store.setAmazonConfig as any).mock.calls[0][0]).toMatchObject({
      enabled: true,
      host: 'imap.gmail.com',
      user: 'receipts@gmail.com',
      // Saved without Google's display spaces, which IMAP rejects.
      password: 'abcdefghijklmnop',
    });
  });

  it('confirms a save with an ok-toned status line, and no emoji in the words', async () => {
    // This message used to open with a ✅, which was its ONLY success signal —
    // the div carried no tone class at all. Dropping the emoji without giving it
    // a tone would have left it the one status line in the addon that says
    // nothing about whether what just happened went well.
    const EMOJI = /\p{Extended_Pictographic}/u;
    const props = makeProps();
    render(<Harness {...props} />);
    await screen.findByLabelText(/IMAP server/i);
    fireEvent.change(screen.getByLabelText(/Mailbox address/i), {
      target: { value: 'receipts@gmail.com' },
    });
    fireEvent.change(screen.getByLabelText(/App password/i), {
      target: { value: 'abcd efgh ijkl mnop' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon settings/i }));

    const status = await screen.findByRole('status');
    expect(status.className).toContain('sfin-status--ok');
    expect(status.className).not.toContain('sfin-status--err');
    expect(status.textContent).toMatch(/^Saved\./);
    expect(status.textContent).not.toMatch(EMOJI);
  });

  it('says out loud that something is unsaved, and stops once it is saved', async () => {
    // The card had no dirty signal at all, so an app password typed and not saved
    // looked exactly like one that had been. The pill is only there while
    // something IS pending: its appearing is the notification, its going away the
    // confirmation.
    const props = makeProps();
    render(<Harness {...props} />);
    await screen.findByLabelText(/IMAP server/i);
    expect(screen.queryByText(/You have unsaved changes/i)).toBeNull();

    fireEvent.change(screen.getByLabelText(/Mailbox address/i), {
      target: { value: 'receipts@gmail.com' },
    });
    fireEvent.change(screen.getByLabelText(/App password/i), {
      target: { value: 'abcd efgh ijkl mnop' },
    });
    expect(screen.getByText(/You have unsaved changes/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Save Amazon settings/i }));
    await waitFor(() =>
      expect(screen.queryByText(/You have unsaved changes/i)).toBeNull());
  });

  it('cannot be saved half-filled', async () => {
    // A host and a username with no password would have the companion attempt a
    // login every sync and log a failure every time.
    const props = makeProps();
    render(<Harness {...props} />);
    const save = await screen.findByRole('button', { name: /Save Amazon Settings/i });
    expect((save as HTMLButtonElement).disabled).toBe(true);
  });

  it('takes the app password as a password field, not plain text', async () => {
    const props = makeProps();
    render(<Harness {...props} />);
    const input = await screen.findByLabelText(/App password/i);
    expect(input.getAttribute('type')).toBe('password');
  });

  it('lists the labels Amazon has actually used, with where each was filed', async () => {
    // The user's OWN label set. Amazon's vocabulary is unpublished and probably
    // hundreds long; a household sees a dozen, and those are the dozen worth
    // showing.
    const props = makeProps();
    props.store.getAmazonLabels = vi.fn(async () => ({
      'Lawn & Garden': { category: 'Housing', matched: true },
      'Industrial & Scientific': { category: 'Shopping', matched: false },
    })) as any;
    render(<Harness {...props} />);

    expect(await screen.findByText('Lawn & Garden')).toBeTruthy();
    // The unmatched one is called out, because it is the only actionable case.
    expect(screen.getByText(/no rule yet/i)).toBeTruthy();
    const select = screen.getByLabelText(/category for Amazon's Lawn & Garden/i);
    expect((select as HTMLSelectElement).value).toBe('Housing');
  });

  it('saves an override for a label that was filed wrong', async () => {
    const props = makeProps();
    props.store.getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x',
    })) as any;
    props.store.getAmazonLabels = vi.fn(async () => ({
      'Lawn & Garden': { category: 'Housing', matched: true },
    })) as any;
    render(<Harness {...props} />);

    const select = await screen.findByLabelText(/category for Amazon's Lawn & Garden/i);
    fireEvent.change(select, { target: { value: 'Groceries' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon Settings/i }));

    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
    expect((props.store.setAmazonConfig as any).mock.calls[0][0].labelOverrides)
      .toEqual({ 'Lawn & Garden': 'Groceries' });
  });

  it('reports how many labels still need a rule, so the summary is actionable', async () => {
    const props = makeProps({ open: false });
    props.store.getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x',
    })) as any;
    props.store.getAmazonLabels = vi.fn(async () => ({
      'Lawn & Garden': { category: 'Housing', matched: true },
      'Industrial & Scientific': { category: 'Shopping', matched: false },
    })) as any;
    render(<Harness {...props} />);
    expect(await screen.findByText(/1 need.? a rule/i)).toBeTruthy();
  });

  const sub = (name: string, parent: string) =>
    ({ name, parent, icon: null, color: null, hasBudget: false, hasSpend: false });

  it('offers subcategories as Parent / Child when the companion can file under them', async () => {
    const props = makeProps({
      companionVersion: AMAZON_SUBCATEGORIES_SINCE,
      categories: [...catalog('Housing', 'Shopping', 'Sync bookkeeping'), sub('Clothing', 'Shopping')],
    });
    props.store.getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x',
    })) as any;
    props.store.getAmazonLabels = vi.fn(async () => ({
      'Lawn & Garden': { category: 'Housing', matched: true },
    })) as any;
    render(<Harness {...props} />);
    const select = await screen.findByLabelText(/category for Amazon's Lawn & Garden/i);
    const values = [...(select as HTMLSelectElement).options].map((o) => o.value);
    expect(values).toEqual(['Housing', 'Shopping', 'Shopping / Clothing']);

    fireEvent.change(select, { target: { value: 'Shopping / Clothing' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon Settings/i }));
    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
    expect((props.store.setAmazonConfig as any).mock.calls[0][0].labelOverrides)
      .toEqual({ 'Lawn & Garden': 'Shopping / Clothing' });
  });

  it('offers parent categories only while the companion is older', async () => {
    const props = makeProps({
      companionVersion: '1.73.0',
      categories: [...catalog('Housing'), sub('Rent', 'Housing')],
    });
    props.store.getAmazonLabels = vi.fn(async () => ({
      'Lawn & Garden': { category: 'Housing', matched: true },
    })) as any;
    render(<Harness {...props} />);
    const select = await screen.findByLabelText(/category for Amazon's Lawn & Garden/i);
    const values = [...(select as HTMLSelectElement).options].map((o) => o.value);
    expect(values).toEqual(['Housing']);
  });

  it('shows an old bare subcategory name as the option it files under', async () => {
    const props = makeProps({
      companionVersion: AMAZON_SUBCATEGORIES_SINCE,
      categories: [...catalog('Shopping'), sub('Home Goods', 'Shopping')],
    });
    props.store.getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x',
      labelOverrides: { Kitchen: 'Home Goods' },
    })) as any;
    props.store.getAmazonLabels = vi.fn(async () => ({
      Kitchen: { category: 'Home Goods', matched: true },
    })) as any;
    render(<Harness {...props} />);
    const select = await screen.findByLabelText(/category for Amazon's Kitchen/i);
    expect((select as HTMLSelectElement).value).toBe('Shopping / Home Goods');
    expect(screen.queryByText(/pick the one you mean/i)).toBeNull();
  });

  it('keeps an old bare subcategory name as stored while the companion is older', async () => {
    // A path shown as the selection could be saved untouched, and an older
    // companion files nothing under a path.
    const props = makeProps({
      companionVersion: '1.73.0',
      categories: [...catalog('Shopping'), sub('Home Goods', 'Shopping')],
    });
    props.store.getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x',
      labelOverrides: { Kitchen: 'Home Goods' },
    })) as any;
    props.store.getAmazonLabels = vi.fn(async () => ({
      Kitchen: { category: 'Home Goods', matched: true },
    })) as any;
    render(<Harness {...props} />);
    const select = await screen.findByLabelText(/category for Amazon's Kitchen/i);
    expect((select as HTMLSelectElement).value).toBe('Home Goods');
  });

  it('flags an old bare name two subcategories share, and keeps it until re-picked', async () => {
    const props = makeProps({
      companionVersion: AMAZON_SUBCATEGORIES_SINCE,
      categories: [...catalog('Hobbies', 'Shopping'), sub('Clothing', 'Hobbies'), sub('Clothing', 'Shopping')],
    });
    props.store.getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x',
      labelOverrides: { Shirts: 'Clothing' },
    })) as any;
    props.store.getAmazonLabels = vi.fn(async () => ({
      Shirts: { category: 'Clothing', matched: true },
    })) as any;
    render(<Harness {...props} />);
    const select = await screen.findByLabelText(/category for Amazon's Shirts/i);
    expect((select as HTMLSelectElement).value).toBe('Clothing');
    expect(screen.getByText(/fits 2 categories, pick the one you mean/i)).toBeTruthy();

    fireEvent.change(select, { target: { value: 'Shopping / Clothing' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon Settings/i }));
    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
    expect((props.store.setAmazonConfig as any).mock.calls[0][0].labelOverrides)
      .toEqual({ Shirts: 'Shopping / Clothing' });
  });

  describe('the category for anything unrecognized (#80)', () => {
    const configured = (defaultCategory: string) => vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x', defaultCategory,
    })) as any;
    const fallback = () => screen.getByLabelText(/Category for anything unrecognized/i) as HTMLSelectElement;
    const values = (select: HTMLSelectElement) => [...select.options].map((o) => o.value);

    it('offers the same list as the label rows: subcategories as Parent / Child, no bookkeeping', async () => {
      const props = makeProps({
        companionVersion: AMAZON_SUBCATEGORIES_SINCE,
        categories: [...catalog('Shopping', 'Housing', 'Sync bookkeeping', 'Opening balances'), sub('Clothing', 'Shopping')],
      });
      props.store.getAmazonConfig = configured('Shopping');
      render(<Harness {...props} />);
      await screen.findByDisplayValue('r@g.com');
      expect(values(fallback())).toEqual(['Housing', 'Shopping', 'Shopping / Clothing']);

      fireEvent.change(fallback(), { target: { value: 'Shopping / Clothing' } });
      fireEvent.click(screen.getByRole('button', { name: /Save Amazon Settings/i }));
      await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
      expect((props.store.setAmazonConfig as any).mock.calls[0][0].defaultCategory).toBe('Shopping / Clothing');
    });

    it('offers top-level categories only while the companion is older, and no bookkeeping either', async () => {
      const props = makeProps({
        companionVersion: '1.73.0',
        categories: [...catalog('Shopping', 'Housing', 'Sync bookkeeping'), sub('Rent', 'Housing')],
      });
      props.store.getAmazonConfig = configured('Shopping');
      render(<Harness {...props} />);
      await screen.findByDisplayValue('r@g.com');
      expect(values(fallback())).toEqual(['Housing', 'Shopping']);
    });

    it('shows an old bare subcategory name as the option it files under, and saves it untouched', async () => {
      const props = makeProps({
        companionVersion: AMAZON_SUBCATEGORIES_SINCE,
        categories: [...catalog('Shopping'), sub('Home Goods', 'Shopping')],
      });
      props.store.getAmazonConfig = configured('Home Goods');
      render(<Harness {...props} />);
      await screen.findByDisplayValue('r@g.com');
      expect(fallback().value).toBe('Shopping / Home Goods');

      fireEvent.click(screen.getByRole('button', { name: /Save Amazon Settings/i }));
      await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
      expect((props.store.setAmazonConfig as any).mock.calls[0][0].defaultCategory).toBe('Home Goods');
    });

    it('keeps a stored value that is not an option, as stored', async () => {
      // A subcategory with an older companion; a category since deleted.
      for (const [companionVersion, stored, list] of [
        ['1.73.0', 'Home Goods', ['Home Goods', 'Shopping']],
        [AMAZON_SUBCATEGORIES_SINCE, 'Gone', ['Gone', 'Shopping', 'Shopping / Home Goods']],
      ] as const) {
        const props = makeProps({ companionVersion, categories: [...catalog('Shopping'), sub('Home Goods', 'Shopping')] });
        props.store.getAmazonConfig = configured(stored);
        const { unmount } = render(<Harness {...props} />);
        await screen.findByDisplayValue('r@g.com');
        expect(fallback().value).toBe(stored);
        expect(values(fallback())).toEqual(list);
        unmount();
      }
    });

    it('flags an old bare name two subcategories share, as a label row does', async () => {
      const props = makeProps({
        companionVersion: AMAZON_SUBCATEGORIES_SINCE,
        categories: [...catalog('Hobbies', 'Shopping'), sub('Clothing', 'Hobbies'), sub('Clothing', 'Shopping')],
      });
      props.store.getAmazonConfig = configured('Clothing');
      render(<Harness {...props} />);
      await screen.findByDisplayValue('r@g.com');
      expect(fallback().value).toBe('Clothing');
      expect(screen.getByText(/fits 2 categories, pick the one you mean/i)).toBeTruthy();
    });
  });

  it('explains that this cannot double-count a purchase', async () => {
    // The first question anyone asks: emails arrive before the charge, so does
    // the purchase get counted twice? It does not — order emails only label a
    // charge SimpleFin already imported — and the card says so where the user is
    // deciding whether to turn it on.
    const props = makeProps({ guideOpen: true });
    render(<Harness {...props} />);
    expect(await screen.findByText(/Nothing here creates transactions/i)).toBeTruthy();
  });

  it('says why a separate mailbox, where the user is typing the password', async () => {
    const props = makeProps({ guideOpen: true });
    render(<Harness {...props} />);
    expect(await screen.findByText(/nothing but Amazon receipts/i)).toBeTruthy();
  });
});

describe('AmazonCard unparsed-mail warning', () => {
  // Amazon changed its email format on 2026-08-07 and the companion silently
  // mis-filed order confirmations for two days — the parser leaves unreadable
  // mail unread and counts it, but that count used to reach only a server log
  // line nobody reads. This surfaces it in the card so it can't be missed.
  const EMOJI = /\p{Extended_Pictographic}/u;

  function configuredProps(over: Record<string, any> = {}) {
    const props = makeProps(over);
    props.store.getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x',
    })) as any;
    return props;
  }

  it('warns with the count when the companion reports unparsed mail', async () => {
    const props = configuredProps();
    props.store.getAmazonMailStatus = vi.fn(async () => ({ unparsed: 2, asOf: '2026-08-08T12:00:00.000Z' })) as any;
    render(<Harness {...props} />);

    const warning = await screen.findByText(/2 recent emails could not be read/i);
    expect(warning.textContent).toMatch(/Amazon may have changed their email format/i);
    expect(warning.textContent).toMatch(/stay unread in the mailbox/i);
    expect(warning.textContent).toMatch(/won.t get an Amazon category until this addon gets an update/i);
    expect(warning.textContent).not.toMatch(EMOJI);
    expect(warning.closest('.sfin-error')).toBeTruthy();
  });

  it('offers the unreadable emails for copying', async () => {
    const props = configuredProps();
    props.store.getAmazonMailStatus = vi.fn(async () => ({ unparsed: 1, asOf: '2026-10-10T12:00:00.000Z' })) as any;
    (props.store as any).getAmazonMailSamples = vi.fn(async () => ({
      asOf: '2026-10-10T12:00:00.000Z',
      samples: [{
        at: '2026-10-05T17:11:52.000Z', from: 'shipment-tracking@amazon.com',
        subject: 'Shipped 4 items: Electronics, Irons & Steamers, and more',
        plain: 'Order #\n113-3583199-4585009', html: '4 items: 1 Electronics',
      }],
    }));
    render(<Harness {...props} />);

    fireEvent.click(await screen.findByRole('button', { name: /Show what couldn.t be read/i }));
    const box = screen.getByLabelText(/Emails that could not be read/i) as HTMLTextAreaElement;
    const [fixture] = JSON.parse(box.value);
    expect(fixture.subject).toBe('Shipped 4 items: Electronics, Irons & Steamers, and more');
    expect(fixture.plain).toEqual(['Order #', '113-3583199-4585009']);

    // jsdom has no clipboard — the same situation as a sandboxed iframe that
    // refuses it — so the card must say how to copy by hand.
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByText(/select the text above and copy it/i)).toBeTruthy();
  });

  it('shows no samples section on a companion that publishes none', async () => {
    // Version skew: an older companion writes no samples secret, and its store
    // mock has no getter at all. The card must look exactly as before.
    const props = configuredProps();
    props.store.getAmazonMailStatus = vi.fn(async () => ({ unparsed: 1, asOf: '2026-10-10T12:00:00.000Z' })) as any;
    render(<Harness {...props} />);
    await screen.findByText(/1 recent email could not be read/i);
    expect(screen.queryByRole('button', { name: /Show what couldn.t be read/i })).toBeNull();
  });

  it('uses the singular for exactly one unparsed message', async () => {
    const props = configuredProps();
    props.store.getAmazonMailStatus = vi.fn(async () => ({ unparsed: 1, asOf: '2026-08-08T12:00:00.000Z' })) as any;
    render(<Harness {...props} />);
    expect(await screen.findByText(/1 recent email could not be read/i)).toBeTruthy();
    expect(screen.queryByText(/1 recent emails/i)).toBeNull();
  });

  it('shows nothing when the status is null — version skew must look like no problem', async () => {
    const props = configuredProps();
    props.store.getAmazonMailStatus = vi.fn(async () => null) as any;
    render(<Harness {...props} />);
    await screen.findByLabelText(/IMAP server/i);
    expect(screen.queryByText(/could not be read/i)).toBeNull();
  });

  it('shows nothing when unparsed is 0 — a fixed format must clear the warning', async () => {
    const props = configuredProps();
    props.store.getAmazonMailStatus = vi.fn(async () => ({ unparsed: 0, asOf: '2026-08-08T12:00:00.000Z' })) as any;
    render(<Harness {...props} />);
    await screen.findByLabelText(/IMAP server/i);
    expect(screen.queryByText(/could not be read/i)).toBeNull();
  });

  it('shows nothing when the feature is not configured, even if a stale status remains', async () => {
    const props = makeProps({ open: false });
    props.store.getAmazonMailStatus = vi.fn(async () => ({ unparsed: 3, asOf: '2026-08-08T12:00:00.000Z' })) as any;
    render(<Harness {...props} />);
    await screen.findByText(/Not set up/i);
    expect(screen.queryByText(/could not be read/i)).toBeNull();
  });

  it('mentions the unread count in the collapsed summary, so it cannot be hidden', async () => {
    const props = configuredProps({ open: false });
    props.store.getAmazonMailStatus = vi.fn(async () => ({ unparsed: 2, asOf: '2026-08-08T12:00:00.000Z' })) as any;
    render(<Harness {...props} />);
    expect(await screen.findByText(/2 emails unread/i)).toBeTruthy();
  });
});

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
    render(<Harness {...makeProps({ companionVersion: '1.80.0' })} />);
    expect(await screen.findByText(/Amazon's emails list what you bought/i)).toBeTruthy();
    expect(screen.getByText(/item names into each Amazon charge's note/i)).toBeTruthy();
  });

  it('promises no item names before the companion writes them (older or unknown version)', async () => {
    for (const companionVersion of ['1.79.0', null]) {
      const { unmount } = render(<Harness {...withReader(READER_ON, { companionVersion })} />);
      expect(await screen.findByText(/label each Amazon charge automatically/i)).toBeTruthy();
      expect(screen.queryByText(/item names/i)).toBeNull();
      unmount();
    }
  });

  it('offers the switch, on by default, with the receipt reader set up and a companion that files items', async () => {
    render(<Harness {...withReader(READER_ON, { companionVersion: '1.80.0' })} />);
    expect(((await screen.findByLabelText(SWITCH)) as HTMLInputElement).checked).toBe(true);
    // Only the model's picks are announced: remembered ones were the person's own.
    expect(screen.getByText(/Telegram lists what the model filed/i)).toBeTruthy();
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

  it('stops the save and says so when the stored config cannot be read', async () => {
    const props = withReader(READER_ON, { companionVersion: '1.80.0' });
    // Loads once for the draft, then fails at save time.
    const load = vi.fn()
      .mockResolvedValueOnce({ host: 'imap.gmail.com', user: 'r@g.com', password: 'x', port: 1993 })
      .mockRejectedValue(new Error('secrets down'));
    (props.store as any).getAmazonConfig = load;
    render(<Harness {...props} />);
    fireEvent.click(await screen.findByLabelText(SWITCH));
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon settings/i }));
    expect(await screen.findByText(/secrets down/i)).toBeTruthy();
    expect(props.store.setAmazonConfig).not.toHaveBeenCalled();
  });

  it('keeps a label change made elsewhere since the card opened, unless the card edited the labels', async () => {
    const props = withReader(READER_ON, { companionVersion: '1.80.0' });
    const first = { host: 'imap.gmail.com', user: 'r@g.com', password: 'x', labelOverrides: { Books: 'Shopping' } };
    const later = { ...first, labelOverrides: { Books: 'Shopping', Toys: 'Groceries' } };
    (props.store as any).getAmazonConfig = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(later);
    render(<Harness {...props} />);
    fireEvent.click(await screen.findByLabelText(SWITCH));
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon settings/i }));
    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalledTimes(1));
    expect((props.store.setAmazonConfig as any).mock.calls[0][0].labelOverrides).toEqual(later.labelOverrides);
  });

  it('still saves a label edited on the card', async () => {
    const props = withReader(READER_ON, { companionVersion: '1.80.0', categories: catalog('Housing', 'Groceries', 'Shopping') });
    const cfg = { host: 'imap.gmail.com', user: 'r@g.com', password: 'x', labelOverrides: { Books: 'Shopping' } };
    (props.store as any).getAmazonConfig = vi.fn(async () => cfg);
    (props.store as any).getAmazonLabels = vi.fn(async () => ({ Books: { count: 1 } }));
    render(<Harness {...props} />);
    fireEvent.change(await screen.findByLabelText(/Wealthfolio category for Amazon's Books/i), { target: { value: 'Groceries' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon settings/i }));
    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
    expect((props.store.setAmazonConfig as any).mock.calls[0][0].labelOverrides).toEqual({ Books: 'Groceries' });
  });

  it('marks the card unsaved when the switch changes', async () => {
    render(<Harness {...withReader(READER_ON, { companionVersion: '1.80.0' })} />);
    expect(screen.queryByText(/You have unsaved changes/i)).toBeNull();
    fireEvent.click(await screen.findByLabelText(SWITCH));
    expect(screen.getByText(/You have unsaved changes/i)).toBeTruthy();
  });

  it('keeps a stored "off" through a save while the switch is hidden', async () => {
    const props = withReader({ ...READER_ON, enabled: false }, { companionVersion: '1.80.0' });
    (props.store as any).getAmazonConfig = vi.fn(async () => ({
      host: 'imap.gmail.com', user: 'r@g.com', password: 'x', itemCategoriesFromModel: false,
    }));
    render(<Harness {...props} />);
    await screen.findByLabelText(/IMAP server/i);
    fireEvent.change(screen.getByLabelText(/Mailbox address/i), { target: { value: 'new@g.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Amazon settings/i }));
    await waitFor(() => expect(props.store.setAmazonConfig).toHaveBeenCalled());
    expect((props.store.setAmazonConfig as any).mock.calls[0][0]).toMatchObject({
      user: 'new@g.com', itemCategoriesFromModel: false,
    });
  });
});
