/**
 * companion/src/receipt-host.ts
 *
 * The receipt reader's I/O (docs/superpowers/specs/2026-10-29-receipt-reader-design.md):
 * a photo sent to the bot is queued, read by the model on the person's own
 * computer, checked (shared/receipt.ts), proposed with buttons
 * (shared/receipt-flow.ts) and, on Confirm, filed — the card charge split, the
 * gift-card rows added.
 *
 * Every dependency is injected, as in the Telegram listener, so the whole flow
 * runs in tests without a network, a database or a model.
 *
 * ONE writer, one lock. The companion alone writes `receipt_state`, but a drain
 * and a button tap run concurrently inside it, so every read-modify-write of
 * the state goes through `withState`, one at a time.
 */
import { buildReceipt, RECEIPT_PROBLEM_TEXT, withFoundDiscounts } from '../../shared/receipt.js';
import { discountChatRequest, parseDiscounts, parseTranscript, receiptChatRequest } from '../../shared/receipt-prompt.js';
import {
  categoryChatRequest, parseCategories, rememberedCategory, type CategoryChoice, type ItemFiling,
} from '../../shared/receipt-categories.js';
import {
  NO_CATEGORY, RECEIPT_CALLBACK_PREFIX, RECEIPT_LIMITS, RECEIPT_CONFIG_SECRET_KEY, RECEIPT_STATE_SECRET_KEY, RECEIPT_STATUS_SECRET_KEY,
  modelProblem, parseReceiptHostStatus,
  confirmedFilings, droppedByPrune, filedSummary, fullyCategorized, giftAccountKey, giftCardAccounts, giftCardWrite, matchingCharges, money, moveItem,
  dayOf, newProposal, parseReceiptReaderConfig, parseReceiptState, parseReceiptTap, proposalRowsByPayment, pruneReceiptState,
  receiptFingerprint, renderCategoryPicker, renderChargePicker, renderGiftAccountPicker, renderItemPicker, renderProposal,
  splitLines, undoKeyboard,
  type ReceiptCategory, type ReceiptProposal, type ReceiptReaderConfig, type ReceiptState, type SplitLine,
} from '../../shared/receipt-flow.js';
import { escapeMarkdown, type InlineKeyboard } from '../../shared/telegram.js';
import { answerContent, chatRequest, chatUrl, modelHeaders, modelsUrl, type OllamaChatBody } from '../../shared/receipt-model-api.js';
import type { ActivityWrite } from '../../shared/sync-host.js';
import type { SpendRow } from '../../shared/wf-spending.js';

/** How long a model call may take: the default model needs one to two minutes per photo. */
export const MODEL_TIMEOUT_MS = 5 * 60_000;
/** How long the reachability check waits. */
const PING_TIMEOUT_MS = 5_000;
/** How often an unchanged host status is written again, so the card's "checked" time stays honest. */
const STATUS_REFRESH_MS = 60 * 60_000;
/** How long a refused API key is parked before the host is asked again with the same settings. */
export const REFUSED_PARK_MS = 60 * 60_000;

const DAY_MS = 86_400_000;

export interface ReceiptUi {
  edit: (text: string, keyboard?: InlineKeyboard) => Promise<void>;
  answer: (text?: string) => Promise<void>;
  send: (text: string, keyboard?: InlineKeyboard) => Promise<void>;
}

export interface ReceiptHostDeps {
  io: { get: (key: string) => Promise<string | null>; set: (key: string, value: string) => Promise<void> };
  fetchImpl: typeof fetch;
  /** The photo's bytes, from Telegram. */
  downloadPhoto: (fileId: string) => Promise<Uint8Array>;
  /** A new message in the configured chat; never rejects. */
  send: (text: string, keyboard?: InlineKeyboard) => Promise<void>;
  categories: () => ReceiptCategory[];
  /** Activities whose stored date is in [fromDay, toDayExclusive). */
  spendRows: (fromDay: string, toDayExclusive: string) => SpendRow[];
  /** The accounts the Spending page reads; none when Spending is off. */
  spendingAccountIds: () => string[];
  cashAccounts: () => Promise<Array<{ id: string; name: string; currency: string }>>;
  /** The accounts a bank feed fills. */
  feedAccountIds: () => Promise<string[]>;
  wf: {
    replaceSplits: (activityId: string, lines: SplitLine[]) => Promise<void>;
    clearSplits: (activityId: string) => Promise<void>;
    spendingCategoryOf: (activityId: string) => Promise<string | null>;
    assign: (activityId: string, categoryId: string) => Promise<void>;
    /** Creates the rows and returns their ids, in order. */
    create: (writes: ActivityWrite[]) => Promise<string[]>;
    remove: (activityIds: string[]) => Promise<void>;
  };
  log: (msg: string) => void;
  now: () => Date;
  randomId: () => string;
}

export const RECEIPT_COPY = {
  notSetUp: 'The receipt reader is off. Turn it on in the add-on: Settings → Receipt reader.',
  queued: 'Got it — reading it now. That takes a minute or two.',
  alreadyQueued: "I'm already reading that one.",
  queueFull: "I've got 20 receipts waiting to be read. Send this one again once those are done.",
  paused: 'I have 10 receipts waiting for you to confirm or cancel. I\'ll read the rest as you finish those.',
  offline: "I can't reach the computer that reads receipts. I'll read it as soon as it's back (for up to 7 days).",
  keyRefused: "The computer that reads receipts refused the API key. Check it in the add-on: Settings → Receipt reader. I'll keep the photo for up to 7 days.",
  expired: "I couldn't read a receipt you sent a week ago: the computer that reads them never came back. Send it again when it's on.",
  unreadable: "I couldn't read that receipt. Try a sharper photo, flat and in good light.",
  gone: 'That receipt is no longer open.',
  needsCategory: 'Pick a category for every item first.',
  cancelled: 'Cancelled — nothing was filed.',
  noSpendingAccounts: "Wealthfolio's Spending page has no accounts yet, and it refuses a split anywhere else. Add the card's account (and any gift card's) in Wealthfolio's Spending settings, then tap Confirm again.",
  noGiftAccount: "No account can take this gift card's rows. In Wealthfolio, create a cash account for the gift card and add it in the Spending settings, then tap Confirm again.",
  undone: 'Undone — the receipt is no longer filed.',
} as const;

const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (isoDay: string, n: number) => day(new Date(Date.parse(`${isoDay}T12:00:00Z`) + n * DAY_MS));

/** Category keys the model answers with: the path, lower-cased, made unique. */
export function categoryChoices(cats: readonly ReceiptCategory[]): CategoryChoice[] {
  const used = new Set<string>();
  return cats.map((c) => {
    const parent = c.parentId ? cats.find((x) => x.id === c.parentId) : undefined;
    const path = parent ? `${parent.name} / ${c.name}` : c.name;
    const base = path.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'category';
    let key = base;
    for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
    used.add(key);
    return { id: c.id, key, path };
  });
}

/** What `categorizeItems` found: `ids` has one entry per title in `ok` (NO_CATEGORY for an unusable answer), else `[]`.
 *  `down` covers a host that can't be reached or refused the key, and a model call that failed (HTTP error, timeout). */
export interface ItemCategoriesAnswer { state: 'off' | 'down' | 'ok'; ids: string[] }

export function createReceiptHost(deps: ReceiptHostDeps) {
  let lock: Promise<unknown> = Promise.resolve();
  let draining: Promise<void> | null = null;
  /** Whether the bot has said it is waiting on open proposals; said once per pause. */
  let pausedNoticeSent = false;
  /**
   * The settings the host last refused (401/403), and when. While they are
   * unchanged the host is not asked again for an hour, so a wrong key is not
   * retried every tick; any change to the address, provider or key lifts it.
   */
  let refused: { key: string; at: number } | null = null;
  const refusalKey = (c: ReceiptReaderConfig) => JSON.stringify([c.provider, c.url, c.apiKey]);
  const parked = (c: ReceiptReaderConfig) =>
    refused !== null && refused.key === refusalKey(c) && deps.now().getTime() - refused.at < REFUSED_PARK_MS;
  /** Follow redirects unless a key is sent: a redirect must not carry the key to another address. */
  const redirectFor = (c: ReceiptReaderConfig): RequestRedirect => (c.apiKey ? 'manual' : 'follow');

  /** Runs `fn` on the current state, alone, and saves what it returns. What the prune drops is said once, here. */
  function withState<T>(fn: (s: ReceiptState) => Promise<{ state: ReceiptState; result: T }> | { state: ReceiptState; result: T }): Promise<T> {
    const run = lock.then(async () => {
      const now = deps.now();
      const raw = parseReceiptState(await deps.io.get(RECEIPT_STATE_SECRET_KEY));
      const state = pruneReceiptState(raw, now);
      const out = await fn(state);
      const saved = pruneReceiptState(out.state, now);
      await deps.io.set(RECEIPT_STATE_SECRET_KEY, JSON.stringify(saved));
      const before = droppedByPrune(raw, state);
      const after = droppedByPrune(out.state, saved);
      if (before.queue.length + after.queue.length > 0) await deps.send(RECEIPT_COPY.expired);
      for (const p of [...before.waiting, ...after.waiting]) {
        await deps.send(escapeMarkdown(`The ${money(p.payments.find((x) => x.kind === 'card')?.cents ?? 0)} charge for the receipt from ${p.date} never showed up, so I stopped waiting. Nothing was filed.`));
      }
      return out.result;
    });
    lock = run.catch(() => {});
    return run;
  }

  /** Saves the prune when it would drop something, so its messages go out now, not at the next write. */
  async function sweep(): Promise<void> {
    const raw = parseReceiptState(await deps.io.get(RECEIPT_STATE_SECRET_KEY));
    const dropped = droppedByPrune(raw, pruneReceiptState(raw, deps.now()));
    if (dropped.queue.length + dropped.waiting.length > 0) await withState((s) => ({ state: s, result: undefined }));
  }

  const readState = async () => pruneReceiptState(parseReceiptState(await deps.io.get(RECEIPT_STATE_SECRET_KEY)), deps.now());
  const readConfig = async () => parseReceiptReaderConfig(await deps.io.get(RECEIPT_CONFIG_SECRET_KEY));

  /**
   * One model call, on whichever host the settings name: the answer's text, or
   * an error whose message is built here from the failure's kind. A fetch
   * error's own message can repeat the request (url, headers), so it is never
   * passed on.
   */
  async function askModel(config: ReceiptReaderConfig, body: OllamaChatBody, timeoutMs: number): Promise<string> {
    const provider = config.provider;
    const timedOut = (err: unknown) => (err as { name?: unknown } | null)?.name === 'TimeoutError';
    const signal = AbortSignal.timeout(timeoutMs);
    const post = async (request: unknown): Promise<Response> => {
      try {
        return await deps.fetchImpl(chatUrl(config), {
          method: 'POST', headers: modelHeaders(config, true), body: JSON.stringify(request), redirect: redirectFor(config), signal,
        });
      } catch (err) {
        throw new Error(timedOut(err) ? 'the model host timed out' : 'the model host could not be reached');
      }
    };
    const request = chatRequest(provider, body) as Record<string, unknown>;
    let res = await post(request);
    // A server that refuses unknown fields: ask again without the thinking switch.
    if (res.status === 400 && 'chat_template_kwargs' in request) {
      await res.body?.cancel().catch(() => {});
      const { chat_template_kwargs: _unused, ...plain } = request;
      res = await post(plain);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      // A key refused here but not on the model list (a proxy guarding only
      // chat, a key that can't use this model) parks like one refused there:
      // the read's catch then asks lookAtHost, which keeps the photo queued.
      if (res.status === 401 || res.status === 403) refused = { key: refusalKey(config), at: deps.now().getTime() };
      throw new Error(`the model host answered ${res.status}`);
    }
    try {
      return answerContent(provider, await res.json());
    } catch (err) {
      throw new Error(timedOut(err) ? 'the model host timed out' : 'the model host sent a broken answer');
    }
  }

  type HostLook = { state: 'ok'; list?: unknown } | { state: 'refused' } | { state: 'down'; status?: number };

  /**
   * Asks the host for its model list: `ok` (with the list when `read`),
   * `refused` (it rejected the API key; parked, see `refused`) or `down`.
   * Never rejects.
   */
  async function lookAtHost(config: ReceiptReaderConfig, read = false): Promise<HostLook> {
    if (parked(config)) return { state: 'refused' };
    try {
      const res = await deps.fetchImpl(modelsUrl(config), {
        headers: modelHeaders(config, false), redirect: redirectFor(config), signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) {
        refused = { key: refusalKey(config), at: deps.now().getTime() };
        await res.body?.cancel().catch(() => {});
        return { state: 'refused' };
      }
      if (res.ok) refused = null;
      if (res.ok && read) return { state: 'ok', list: await res.json() };
      await res.body?.cancel().catch(() => {});
      return res.ok ? { state: 'ok' } : { state: 'down', status: res.status };
    } catch {
      return { state: 'down' };
    }
  }
  const hostState = async (config: ReceiptReaderConfig) => (await lookAtHost(config)).state;

  /**
   * The categories for these items: remembered ones first, the model for the rest (NO_CATEGORY where its answer is
   * unusable). `failed`: the model call itself failed — unreachable, an HTTP error such as an unpulled model's 404, a
   * timeout — so the asked items are NO_CATEGORY for want of an answer, not because of one.
   */
  async function categoryAnswer(
    config: ReceiptReaderConfig, store: string, items: string[], state: ReceiptState,
  ): Promise<{ ids: string[]; failed: boolean }> {
    const cats = deps.categories();
    const known = new Set(cats.map((c) => c.id));
    const out = items.map((text) => {
      const id = rememberedCategory(text, state.filings);
      return id && known.has(id) ? id : NO_CATEGORY;
    });
    const ask = out.flatMap((id, n) => (id === NO_CATEGORY ? [n] : []));
    if (ask.length === 0 || cats.length === 0) return { ids: out, failed: false };
    const choices = categoryChoices(cats);
    let content: string;
    try {
      content = await askModel(
        config,
        categoryChatRequest(config.model, store, ask.map((n) => items[n]), choices, state.filings),
        MODEL_TIMEOUT_MS,
      );
    } catch (err) {
      deps.log(`Receipt reader: asking for categories failed: ${(err as Error).message}`);
      return { ids: out, failed: true };
    }
    const ids = parseCategories(content, choices, ask.length);
    if (ids) ask.forEach((n, k) => { out[n] = ids[k]; });
    else deps.log('Receipt reader: the model gave no usable categories; the items are left for the person to pick.');
    return { ids: out, failed: false };
  }

  /** A photo's categories: a failed call leaves the asked items for the person to pick, as an unusable answer does. */
  async function categorize(config: ReceiptReaderConfig, store: string, items: string[], state: ReceiptState): Promise<string[]> {
    return (await categoryAnswer(config, store, items, state)).ids;
  }

  /** Categories for Amazon item titles (#96), through the reader's own check and model call. */
  async function categorizeItems(store: string, titles: string[], extraFilings: readonly ItemFiling[]): Promise<ItemCategoriesAnswer> {
    const config = await readConfig();
    if (!config) return { state: 'off', ids: [] };
    // A refused API key counts as down: the key is fixed in Settings and the charge waits.
    if ((await hostState(config)) !== 'ok') return { state: 'down', ids: [] };
    const state = await readState();
    const { ids, failed } = await categoryAnswer(config, store, titles, { ...state, filings: [...state.filings, ...extraFilings] });
    // A failed call is no answer: down, so the charge waits and no attempt is counted against it. Only an answer the
    // model gave and nothing could use (an unknown key, the wrong count) is 'ok' with NO_CATEGORY, and counted. The
    // model list answering says nothing here — an unpulled model 404s on the chat call alone.
    if (failed) return { state: 'down', ids: [] };
    return { state: 'ok', ids };
  }

  /** The name of the account a proposal's gift card rows will go to, when one is remembered. */
  async function giftAccountName(p: ReceiptProposal, state: ReceiptState): Promise<string | undefined> {
    const id = state.giftAccounts[giftAccountKey(p)];
    if (!id || !p.payments.some((x) => x.kind === 'gift_card')) return undefined;
    return (await deps.cashAccounts().catch(() => [])).find((a) => a.id === id)?.name;
  }

  /** A photo sent to the bot. */
  async function onPhoto(photo: { fileId: string; fileUniqueId: string }, reply: (text: string) => Promise<void>): Promise<void> {
    if (!(await readConfig())) {
      await reply(RECEIPT_COPY.notSetUp);
      return;
    }
    const added = await withState((s) => {
      if (s.queue.some((q) => q.fileUniqueId === photo.fileUniqueId)) return { state: s, result: 'already' as const };
      // Full: refused out loud, never by the prune dropping the oldest photo.
      if (s.queue.length >= RECEIPT_LIMITS.queue) return { state: s, result: 'full' as const };
      return { state: { ...s, queue: [...s.queue, { ...photo, receivedAt: deps.now().toISOString() }] }, result: 'added' as const };
    });
    await reply(added === 'added' ? RECEIPT_COPY.queued : added === 'full' ? RECEIPT_COPY.queueFull : RECEIPT_COPY.alreadyQueued);
    if (added === 'added') void drain();
  }

  /** Reads every queued photo it can; one drain at a time. Never rejects. */
  function drain(): Promise<void> {
    draining ??= drainOnce().catch((err) => deps.log(`Receipt reader: ${(err as Error).message}`)).finally(() => { draining = null; });
    return draining;
  }

  async function drainOnce(): Promise<void> {
    const config = await readConfig();
    if (!config) return;
    await sweep();
    for (;;) {
      const state = await readState();
      const head = state.queue[0];
      if (!head) return;
      // Open proposals are capped; reading more would push the oldest out. Confirm and Cancel start the drain again.
      if (state.proposals.length >= RECEIPT_LIMITS.proposals) {
        if (!pausedNoticeSent) await deps.send(RECEIPT_COPY.paused);
        pausedNoticeSent = true;
        return;
      }
      pausedNoticeSent = false;
      const host = await hostState(config);
      if (host !== 'ok') {
        // Each reason is said once per photo: a computer that was asleep and now refuses the key says both.
        const field = host === 'refused' ? 'refusedNoticeAt' : 'offlineNoticeAt';
        if (!head[field]) {
          await withState((s) => ({
            state: { ...s, queue: s.queue.map((q) => (q.fileUniqueId === head.fileUniqueId ? { ...q, [field]: deps.now().toISOString() } : q)) },
            result: undefined,
          }));
          await deps.send(host === 'refused' ? RECEIPT_COPY.keyRefused : RECEIPT_COPY.offline);
        }
        return;
      }
      if ((await readOne(config, head.fileId, head.fileUniqueId, head.receivedAt)) === 'offline') return;
    }
  }

  /** Reads one photo and proposes it, and it leaves the queue — unless the model host went away mid-read ('offline'). */
  async function readOne(config: ReceiptReaderConfig, fileId: string, fileUniqueId: string, receivedAt: string): Promise<'done' | 'offline'> {
    const dequeue = (s: ReceiptState) => ({ ...s, queue: s.queue.filter((q) => q.fileUniqueId !== fileUniqueId) });
    let reply: { text: string; keyboard?: InlineKeyboard };
    try {
      const image = Buffer.from(await deps.downloadPhoto(fileId)).toString('base64');
      const content = await askModel(config, receiptChatRequest(config.model, image), MODEL_TIMEOUT_MS);
      const transcript = parseTranscript(content);
      const state = await readState();
      let built = transcript ? buildReceipt(transcript, state.rates) : null;
      // A whole-receipt reading sometimes leaves out a discount line; asked for
      // only those, the model finds it. The result must pass every check again.
      if (transcript && built && !built.ok && built.problem === 'lines-dont-add-up') {
        try {
          const found = parseDiscounts(await askModel(config, discountChatRequest(config.model, image), MODEL_TIMEOUT_MS));
          const fixed = found ? withFoundDiscounts(transcript, found) : null;
          const again = fixed ? buildReceipt(fixed, state.rates) : null;
          if (again?.ok) built = again;
        } catch (err) {
          // The computer went to sleep: read the photo again when it is back. Otherwise say which check failed.
          if ((await hostState(config)) !== 'ok') throw err;
          deps.log(`Receipt reader: asking for discounts failed: ${(err as Error).message}`);
        }
      }
      if (!built) {
        reply = { text: RECEIPT_COPY.unreadable };
      } else if (!built.ok) {
        const advice = built.problem === 'payment-not-supported' ? '' : ' — try a sharper photo';
        reply = { text: `${RECEIPT_PROBLEM_TEXT[built.problem]} Nothing was filed${advice}.` };
      } else {
        const receipt = built.receipt;
        const categoryOf = await categorize(config, receipt.store, receipt.items.map((i) => i.text), state);
        const sent = new Date(receivedAt);
        const proposal = newProposal(deps.randomId(), receipt, categoryOf, deps.now(), Number.isNaN(sent.getTime()) ? undefined : dayOf(sent));
        const duplicateOf = state.fingerprints.some((f) => f.key === receiptFingerprint(proposal));
        await withState((s) => ({
          state: { ...dequeue(s), proposals: [...s.proposals, proposal], rates: [...s.rates.filter((r) => !receipt.printedRates.includes(r)), ...receipt.printedRates] },
          result: undefined,
        }));
        const view = renderProposal(proposal, deps.categories(), { duplicateOf, giftAccountName: await giftAccountName(proposal, state) });
        await deps.send(view.text, view.keyboard);
        return 'done';
      }
    } catch (err) {
      deps.log(`Receipt reader: reading a photo failed: ${(err as Error).message}`);
      // The computer went to sleep mid-read, or refused the key: keep the photo for when it is back.
      if ((await hostState(config)) !== 'ok') return 'offline';
      reply = { text: RECEIPT_COPY.unreadable };
    }
    await withState((s) => ({ state: dequeue(s), result: undefined }));
    await deps.send(reply.text, reply.keyboard);
    return 'done';
  }

  // ── Filing ──────────────────────────────────────────────────────────────

  type Filed = { split?: { activityId: string; before: string | null }; createdIds: string[]; text: string };
  type FileOutcome =
    | { kind: 'filed'; filed: Filed }
    | { kind: 'waiting'; text: string }
    | { kind: 'ask'; view: { text: string; keyboard: InlineKeyboard } }
    /** `forgetGiftAccount`: Wealthfolio refused the remembered gift card account, so the next try asks again. */
    | { kind: 'error'; text: string; forgetGiftAccount?: boolean };

  /**
   * Files a proposal: the gift-card rows, then the card charge's split. With
   * `chargeId`, the charge the person picked when more than one matched. A card
   * charge not imported yet files NOTHING (`waiting`), so a receipt is never
   * half-filed; gift-card rows are made first because they can be removed again
   * if the split is refused.
   */
  async function fileProposal(p: ReceiptProposal, state: ReceiptState, chargeId?: string): Promise<FileOutcome> {
    const byPayment = proposalRowsByPayment(p);
    const giftIdx = p.payments.flatMap((x, n) => (x.kind === 'gift_card' ? [n] : []));
    const cardIdxs = p.payments.flatMap((x, n) => (x.kind === 'card' ? [n] : []));
    // A second card's charge is never looked for: refused, never filed in part.
    if (cardIdxs.length > 1) return { kind: 'error', text: `${RECEIPT_PROBLEM_TEXT['payment-not-supported']} Nothing was filed.` };
    const cardIdx = cardIdxs[0] ?? -1;
    // Wealthfolio refuses a split or category on an account its Spending page doesn't read.
    const spending = deps.spendingAccountIds();
    if (spending.length === 0) return { kind: 'error', text: RECEIPT_COPY.noSpendingAccounts };

    let giftAccount: { id: string; currency: string } | undefined;
    if (giftIdx.length > 0) {
      const accounts = giftCardAccounts(await deps.cashAccounts(), spending, await deps.feedAccountIds());
      if (accounts.length === 0) return { kind: 'error', text: RECEIPT_COPY.noGiftAccount };
      // A remembered account that no longer qualifies is asked about again.
      giftAccount = accounts.find((a) => a.id === state.giftAccounts[giftAccountKey(p)]);
      if (!giftAccount) return { kind: 'ask', view: renderGiftAccountPicker(p, accounts) };
    }

    let charge: SpendRow | undefined;
    if (cardIdx >= 0) {
      const rows = deps.spendRows(addDays(p.date, -4), addDays(p.date, 5));
      const candidates = matchingCharges(rows, p.payments[cardIdx].cents, p.date, spending);
      charge = chargeId ? candidates.find((c) => c.id === chargeId) : candidates.length === 1 ? candidates[0] : undefined;
      if (!charge && chargeId) return { kind: 'error', text: 'That charge no longer matches — it may have been split or changed. Nothing was filed.' };
      if (!charge && candidates.length > 1) return { kind: 'ask', view: renderChargePicker(p, candidates) };
      if (!charge) {
        return { kind: 'waiting', text: `Saved. The ${money(p.payments[cardIdx].cents)} charge hasn't been imported yet; I'll file the receipt when it is (for up to 7 days).` };
      }
    }

    const createdIds: string[] = [];
    let giftRows = true;
    try {
      for (const n of giftIdx) {
        if (byPayment[n].length === 0) continue;
        const [id] = await deps.wf.create([giftCardWrite(p, byPayment[n], giftAccount!.id, giftAccount!.currency)]);
        createdIds.push(id);
        if (byPayment[n].length === 1) await deps.wf.assign(id, byPayment[n][0].categoryId);
        else await deps.wf.replaceSplits(id, splitLines(byPayment[n]));
      }
      giftRows = false;
      let split: Filed['split'];
      if (charge) {
        const before = await deps.wf.spendingCategoryOf(charge.id);
        await deps.wf.replaceSplits(charge.id, splitLines(byPayment[cardIdx]));
        split = { activityId: charge.id, before };
      }
      const where = charge ? ` Split the ${money(charge.absCents)} charge on ${charge.accountName}.` : '';
      return { kind: 'filed', filed: { split, createdIds, text: `✅ Filed: ${filedSummary(p, deps.categories())}.${where}` } };
    } catch (err) {
      if (createdIds.length) await deps.wf.remove(createdIds).catch(() => {});
      deps.log(`Receipt reader: filing failed: ${(err as Error).message}`);
      return {
        kind: 'error', text: `Couldn't file it — Wealthfolio refused: ${(err as Error).message}. Nothing was filed.`,
        forgetGiftAccount: giftRows && giftIdx.length > 0,
      };
    }
  }

  /** Forgets the store's gift card account, so the next try asks which one. */
  const forgetGiftAccount = (p: ReceiptProposal) => withState((s) => {
    const giftAccounts = { ...s.giftAccounts };
    delete giftAccounts[giftAccountKey(p)];
    return { state: { ...s, giftAccounts }, result: undefined };
  });

  /** Records a filed receipt: its Undo, what it taught, its fingerprint; it leaves the open and waiting lists. */
  function recordFiled(s: ReceiptState, p: ReceiptProposal, filed: Filed): ReceiptState {
    const at = deps.now().toISOString();
    return {
      ...s,
      proposals: s.proposals.filter((x) => x.id !== p.id),
      waiting: s.waiting.filter((x) => x.id !== p.id),
      filed: [...s.filed, {
        id: p.id, at, summary: filed.text, ...(filed.split ? { split: filed.split } : {}), createdIds: filed.createdIds,
        fingerprint: receiptFingerprint(p), ...(filed.createdIds.length ? { giftAccountKey: giftAccountKey(p) } : {}),
      }],
      filings: [...s.filings, ...confirmedFilings(p)],
      fingerprints: [...s.fingerprints, { key: receiptFingerprint(p), at }],
    };
  }

  async function undo(id: string): Promise<string> {
    const state = await readState();
    const f = state.filed.find((x) => x.id === id);
    if (!f) return RECEIPT_COPY.gone;
    try {
      if (f.createdIds.length) await deps.wf.remove(f.createdIds);
      if (f.split) {
        await deps.wf.clearSplits(f.split.activityId);
        if (f.split.before) await deps.wf.assign(f.split.activityId, f.split.before);
      }
    } catch (err) {
      deps.log(`Receipt reader: undo failed: ${(err as Error).message}`);
      return `Couldn't undo it — Wealthfolio refused: ${(err as Error).message}.`;
    }
    // What the receipt taught goes too: a corrected resend is not a duplicate, its items are asked about again,
    // and so is its gift card's account, in case that was the mistake.
    await withState((s) => {
      const giftAccounts = { ...s.giftAccounts };
      if (f.giftAccountKey) delete giftAccounts[f.giftAccountKey];
      return {
        state: {
          ...s,
          filed: s.filed.filter((x) => x.id !== id),
          filings: s.filings.filter((x) => x.receiptId !== id),
          fingerprints: s.fingerprints.filter((x) => !(x.key === f.fingerprint && x.at === f.at)),
          giftAccounts,
        },
        result: undefined,
      };
    });
    return RECEIPT_COPY.undone;
  }

  const handles = (data: string) => data.startsWith(RECEIPT_CALLBACK_PREFIX);

  /** A receipt button. Never rejects: the listener's ui methods never do, and every Wealthfolio call is caught. */
  async function onCallback(cb: { data: string }, ui: ReceiptUi): Promise<void> {
    const tap = parseReceiptTap(cb.data);
    if (!tap) {
      await ui.answer(RECEIPT_COPY.gone);
      return;
    }
    if (tap.kind === 'undo') {
      const text = await undo(tap.id);
      await ui.answer();
      await ui.edit(escapeMarkdown(text));
      return;
    }
    const state = await readState();
    const p = state.proposals.find((x) => x.id === tap.id);
    if (!p) {
      await ui.answer(RECEIPT_COPY.gone);
      return;
    }
    const cats = deps.categories();
    const show = async (view: { text: string; keyboard: InlineKeyboard }) => { await ui.answer(); await ui.edit(view.text, view.keyboard); };
    const save = (next: ReceiptProposal) => withState((s) => ({ state: { ...s, proposals: s.proposals.map((x) => (x.id === next.id ? next : x)) }, result: undefined }));

    switch (tap.kind) {
      case 'cancel':
        await withState((s) => ({ state: { ...s, proposals: s.proposals.filter((x) => x.id !== p.id) }, result: undefined }));
        await ui.answer();
        await ui.edit(escapeMarkdown(RECEIPT_COPY.cancelled));
        void drain();
        return;
      case 'back':
        await show(renderProposal(p, cats, { giftAccountName: await giftAccountName(p, state) }));
        return;
      case 'sent-day': {
        if (!p.sentDay) {
          await ui.answer(RECEIPT_COPY.gone);
          return;
        }
        const next = { ...p, date: p.sentDay };
        await save(next);
        // A new date is a new fingerprint: a receipt already filed on that day says so now.
        const duplicateOf = state.fingerprints.some((f) => f.key === receiptFingerprint(next));
        await show(renderProposal(next, cats, { duplicateOf, giftAccountName: await giftAccountName(next, state) }));
        return;
      }
      case 'items':
        await show(renderItemPicker(p, cats, tap.page));
        return;
      case 'item':
        await show(renderCategoryPicker(p, tap.n, cats, null));
        return;
      case 'parent':
        await show(renderCategoryPicker(p, tap.n, cats, tap.categoryId));
        return;
      case 'set': {
        if (!cats.some((c) => c.id === tap.categoryId) || !p.items[tap.n]) {
          await ui.answer(RECEIPT_COPY.gone);
          return;
        }
        const next = moveItem(p, tap.n, tap.categoryId);
        await save(next);
        await show(renderProposal(next, cats, { giftAccountName: await giftAccountName(next, state) }));
        return;
      }
      case 'gift-account':
        await withState((s) => ({ state: { ...s, giftAccounts: { ...s.giftAccounts, [giftAccountKey(p)]: tap.accountId } }, result: undefined }));
        await confirm(p, ui);
        return;
      case 'charge':
        await confirm(p, ui, tap.activityId);
        return;
      case 'confirm':
        await confirm(p, ui);
        return;
    }
  }

  async function confirm(p: ReceiptProposal, ui: ReceiptUi, chargeId?: string): Promise<void> {
    if (!fullyCategorized(p)) {
      await ui.answer(RECEIPT_COPY.needsCategory);
      return;
    }
    await ui.answer();
    let outcome: FileOutcome;
    try {
      outcome = await fileProposal(p, await readState(), chargeId);
    } catch (err) {
      deps.log(`Receipt reader: filing failed: ${(err as Error).message}`);
      outcome = { kind: 'error', text: `Couldn't file it: ${(err as Error).message}. Nothing was filed.` };
    }
    switch (outcome.kind) {
      case 'ask':
        await ui.edit(outcome.view.text, outcome.view.keyboard);
        return;
      case 'error':
        if (outcome.forgetGiftAccount) await forgetGiftAccount(p);
        await ui.edit(escapeMarkdown(outcome.text), renderProposal(p, deps.categories()).keyboard);
        return;
      case 'waiting':
        await withState((s) => ({
          state: { ...s, proposals: s.proposals.filter((x) => x.id !== p.id), waiting: [...s.waiting, { ...p, confirmedAt: deps.now().toISOString() }] },
          result: undefined,
        }));
        await ui.edit(escapeMarkdown(outcome.text));
        void drain();
        return;
      case 'filed':
        await withState((s) => ({ state: recordFiled(s, p, outcome.filed), result: undefined }));
        await ui.edit(escapeMarkdown(outcome.filed.text), undoKeyboard(p.id));
    }
    // A slot opened: read the next queued photo, if the reader was paused on it.
    void drain();
  }

  /**
   * After a sync: files each confirmed receipt whose card charge has now been
   * imported. More than one match asks; a receipt still unmatched after 7 days
   * is dropped with a message (`withState`). Never rejects.
   */
  async function retryWaiting(): Promise<void> {
    try {
      await sweep();
      for (const p of (await readState()).waiting) {
        const outcome = await fileProposal(p, await readState());
        if (outcome.kind === 'filed') {
          await withState((s) => ({ state: recordFiled(s, p, outcome.filed), result: undefined }));
          await deps.send(escapeMarkdown(outcome.filed.text), undoKeyboard(p.id));
        } else if (outcome.kind === 'ask') {
          // The person answers on this message: the receipt moves back to the open list, with a fresh week to answer in.
          const reopened = { ...p, createdAt: deps.now().toISOString() };
          await withState((s) => ({ state: { ...s, waiting: s.waiting.filter((x) => x.id !== p.id), proposals: [...s.proposals, reopened] }, result: undefined }));
          await deps.send(outcome.view.text, outcome.view.keyboard);
        } else if (outcome.kind === 'error' && outcome.forgetGiftAccount) {
          await forgetGiftAccount(p);
        }
      }
    } catch (err) {
      deps.log(`Receipt reader: filing waiting receipts failed: ${(err as Error).message}`);
    }
  }

  /**
   * Looks at the model host for the settings card: reachable, and with the
   * model installed. Written when the answer changes, and hourly otherwise, so
   * the card can say when it last looked. Never rejects.
   */
  async function check(): Promise<void> {
    try {
      const config = await readConfig();
      if (!config) return;
      let error: string | null;
      let look: HostLook;
      try {
        look = await lookAtHost(config, true);
        error = look.state === 'ok' ? modelProblem(look.list, config.model, config.provider)
          : look.state === 'refused' ? 'the model host refused the API key'
            : look.status && look.status >= 300 && look.status < 400
              // Redirects are not followed while a key is sent: say which address to use.
              ? `the model host answered ${look.status}, a redirect: enter the address it redirects to (often https:// or a trailing /)`
              : look.status ? `the model host answered ${look.status}` : `Can't reach the model host at ${config.url}`;
      } catch {
        error = `Can't reach the model host at ${config.url}`;
      }
      const now = deps.now();
      const prev = parseReceiptHostStatus(await deps.io.get(RECEIPT_STATUS_SECRET_KEY));
      if (!prev || prev.error !== error || now.getTime() - Date.parse(prev.checkedAt) >= STATUS_REFRESH_MS) {
        await deps.io.set(RECEIPT_STATUS_SECRET_KEY, JSON.stringify({ checkedAt: now.toISOString(), error }));
      }
    } catch (err) {
      deps.log(`Receipt reader: checking the model host failed: ${(err as Error).message}`);
    }
  }

  /** The 5-minute tick: look at the host, then read whatever is queued. */
  async function tick(): Promise<void> {
    await check();
    await drain();
  }

  return { onPhoto, drain, handles, onCallback, retryWaiting, check, tick, categorizeItems };
}
