import React, { useEffect, useState } from 'react';
import { Button, CollapsibleCard, Select, statusToneClass } from './ui';
import type { StatusMessage } from './ui';
import type { SecretsStore } from '../utils/secrets';
import {
  DEFAULT_RECEIPT_MODEL, modelHostUrlProblem, sameModelHost,
  type ReceiptHostStatus, type ReceiptProvider, type ReceiptReaderSettings,
} from '../../shared/receipt-flow';
import {
  companionReadsOpenAiReceipts, companionReadsReceipts,
  OPENAI_RECEIPTS_SINCE, RECEIPTS_SINCE,
} from '../../shared/version';

interface Props {
  store: SecretsStore;
  isOpen: (id: string) => boolean;
  toggleCard: (id: string) => void;
}

export const RECEIPT_READER_CARD = 'receipt-reader';

const EMPTY: ReceiptReaderSettings = {
  enabled: true, url: '', provider: 'ollama', model: DEFAULT_RECEIPT_MODEL, hasApiKey: false,
};

/** "3 min ago" for the checked line. */
function ago(iso: string, now = Date.now()): string {
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/**
 * The receipt reader (docs/superpowers/specs/2026-10-29-receipt-reader-design.md):
 * where the vision model runs. Photos sent to the Telegram bot are read there
 * by the companion, because an add-on cannot reach a computer on the home
 * network. The companion looks at the host every 5 minutes and the result
 * shows under the fields, so a wrong address or a missing model is visible
 * here rather than only in container logs.
 *
 * The card never holds the saved API key: it only knows whether one is saved,
 * and a save says "keep", "set" or "remove".
 */
export function ReceiptReaderConnect({ store, isOpen, toggleCard }: Props) {
  const [cfg, setCfg] = useState<ReceiptReaderSettings>(EMPTY);
  const [saved, setSaved] = useState<ReceiptReaderSettings>(EMPTY);
  const [keyInput, setKeyInput] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [host, setHost] = useState<ReceiptHostStatus | null>(null);
  const [companion, setCompanion] = useState<string | null | undefined>(undefined);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    // Deferred, so a store without these methods (an older mock) leaves the card empty instead of throwing.
    Promise.resolve().then(() => Promise.all([
      store.getReceiptReaderConfig(),
      store.getReceiptHostStatus(),
      store.getCompanionVersion().catch(() => null),
    ])).then(([c, h, v]) => {
      if (!live) return;
      setCfg((cur) => (JSON.stringify(cur) === JSON.stringify(EMPTY) ? c : cur));
      setSaved(c);
      setHost(h);
      setCompanion(v);
    }).catch(() => {});
    // The companion updates the host line every 5 minutes; follow it.
    const timer = setInterval(() => {
      Promise.resolve().then(() => store.getReceiptHostStatus()).then((h) => { if (live) setHost(h); }).catch(() => {});
    }, 30_000);
    return () => { live = false; clearInterval(timer); };
  }, [store]);

  const supported = companion === undefined || companionReadsReceipts(companion);
  // "Known" means a version was read at all: with none, the option stays enabled and saving stays possible.
  const openAiBlocked = companion !== undefined && companion !== null && !companionReadsOpenAiReceipts(companion);
  const urlProblem = cfg.url.trim() ? modelHostUrlProblem(cfg.url) : null;
  const complete = !!cfg.url.trim() && !urlProblem && !!cfg.model.trim();
  // hasApiKey is store-side state, not a field, so it is not part of dirty.
  const settingsChanged =
    cfg.enabled !== saved.enabled ||
    cfg.provider !== saved.provider ||
    cfg.url !== saved.url ||
    cfg.model !== saved.model;
  const dirty = settingsChanged || keyInput.trim() !== '' || removeKey;
  const savedOn = !!saved.url && saved.enabled;
  const summary = !savedOn ? 'Off' : host?.error ? 'Problem' : host ? 'Ready' : 'Not checked yet';
  const isOllama = cfg.provider === 'ollama';
  // A saved key is never carried to a new address (storedReceiptReaderConfig drops it there).
  const keyStaysBehind = saved.hasApiKey && !removeKey && !keyInput.trim() && !sameModelHost(saved.url, cfg.url);

  const switchProvider = (provider: ReceiptProvider) => {
    setCfg((c) => {
      if (provider === c.provider) return c;
      // The default Ollama model name is not a real model on an OpenAI server,
      // and a blank model on the way back to Ollama restores the default.
      const model = provider === 'openai'
        ? (c.model === DEFAULT_RECEIPT_MODEL ? '' : c.model)
        : (c.model.trim() === '' ? DEFAULT_RECEIPT_MODEL : c.model);
      return { ...c, provider, model };
    });
  };

  return (
    <CollapsibleCard
      id={RECEIPT_READER_CARD}
      title="Receipt reader"
      summary={summary}
      open={isOpen(RECEIPT_READER_CARD)}
      onToggle={() => toggleCard(RECEIPT_READER_CARD)}
    >
      <div className="sfin-subtle sfin-notif-intro">
        Send a receipt photo or an order screenshot to the Telegram bot. A vision model on your own computer reads it,
        and the bot proposes the rows by category for you to confirm: a card charge is split, a gift card gets rows in
        the account that tracks it.
      </div>

      {!supported ? (
        <div className="sfin-subtle">
          Needs the companion container {RECEIPTS_SINCE} or newer: only the companion can reach the computer running the model.
        </div>
      ) : (
        <div className="sfin-stack">
          <div className="sfin-fields">
            <div>
              <label htmlFor="sfin-rr-provider" className="sfin-subtle">Model server</label>
              <Select id="sfin-rr-provider" value={cfg.provider} onChange={(e) => switchProvider(e.target.value as ReceiptProvider)}>
                <option value="ollama">Ollama</option>
                <option value="openai" disabled={openAiBlocked}>OpenAI-compatible</option>
              </Select>
            </div>
            <div>
              <label htmlFor="sfin-rr-url" className="sfin-subtle">{isOllama ? 'Model host (Ollama)' : 'Server address'}</label>
              <input id="sfin-rr-url" type="url" className="sfin-select"
                placeholder={isOllama ? 'e.g. http://192.168.1.20:11434' : 'e.g. http://192.168.1.20:8000'}
                aria-invalid={urlProblem ? true : undefined} aria-describedby={urlProblem ? 'sfin-rr-url-problem' : undefined}
                value={cfg.url} onChange={(e) => setCfg((c) => ({ ...c, url: e.target.value }))} />
              {urlProblem && <div id="sfin-rr-url-problem" className="sfin-subtle">{urlProblem}</div>}
            </div>
            <div>
              <label htmlFor="sfin-rr-model" className="sfin-subtle">Vision model</label>
              <input id="sfin-rr-model" type="text" className="sfin-select"
                placeholder={isOllama ? DEFAULT_RECEIPT_MODEL : 'The model id the server lists'}
                value={cfg.model} onChange={(e) => setCfg((c) => ({ ...c, model: e.target.value }))} />
            </div>
            <div>
              <label htmlFor="sfin-rr-key" className="sfin-subtle">API key</label>
              <input id="sfin-rr-key" type="password" autoComplete="off" className="sfin-select"
                placeholder={saved.hasApiKey && !removeKey ? 'Saved — type a new key to replace it' : 'Leave blank if the server has none'}
                value={keyInput} onChange={(e) => { setKeyInput(e.target.value); setRemoveKey(false); }} />
              {saved.hasApiKey && (
                removeKey ? (
                  <div className="sfin-subtle">
                    The saved key will be removed when you save.{' '}
                    <Button variant="ghost" onClick={() => setRemoveKey(false)}>Undo</Button>
                  </div>
                ) : (
                  <Button variant="ghost" onClick={() => { setRemoveKey(true); setKeyInput(''); }}>Remove saved key</Button>
                )
              )}
              {keyStaysBehind && (
                <div className="sfin-subtle">
                  The saved key is only sent to the address it was saved for. Enter it again to use it with this address;
                  otherwise it is removed when you save.
                </div>
              )}
            </div>
          </div>

          {openAiBlocked && (
            <div className="sfin-subtle">
              OpenAI-compatible servers need the companion container {OPENAI_RECEIPTS_SINCE} or newer.
            </div>
          )}

          <label className="sfin-subtle">
            <input type="checkbox" checked={cfg.enabled} onChange={(e) => setCfg((c) => ({ ...c, enabled: e.target.checked }))} />
            {' '}Read receipts sent to the bot
          </label>
          <div className="sfin-subtle">
            {isOllama
              ? <>Ollama only answers its own computer unless OLLAMA_HOST says otherwise, and it has no password. Set it to that
                computer's home network or Tailscale address (e.g. OLLAMA_HOST=192.168.1.20:11434), not 0.0.0.0, and never
                forward its port to the internet.</>
              : "Any server with an OpenAI-style API works (oMLX, LM Studio, llama.cpp, vLLM). Use its home network or Tailscale address, and never forward its port to the internet. The key is sent only to this address."}
          </div>

          {savedOn && (
            <div className="sfin-subtle">
              {host?.error ? `Problem (checked ${ago(host.checkedAt)}): ${host.error}.`
                : host ? `Ready — checked ${ago(host.checkedAt)}.`
                  : 'Not checked yet: the companion looks every 5 minutes.'}
            </div>
          )}

          {status && (
            <div role="status" className={`sfin-status ${statusToneClass(status.tone)}`}>{status.text}</div>
          )}

          <div className="sfin-stack-actions">
            <Button
              disabled={busy || !dirty || (cfg.enabled && !complete) || (cfg.provider === 'openai' && openAiBlocked)}
              onClick={async () => {
                setBusy(true);
                try {
                  const change = keyInput.trim()
                    ? { kind: 'set' as const, key: keyInput }
                    : removeKey ? { kind: 'remove' as const } : { kind: 'keep' as const };
                  await store.setReceiptReaderConfig(
                    { enabled: cfg.enabled, provider: cfg.provider, url: cfg.url, model: cfg.model },
                    change,
                  );
                  setSaved({
                    ...cfg,
                    hasApiKey: change.kind === 'set' ? true : change.kind === 'remove' ? false : saved.hasApiKey && sameModelHost(saved.url, cfg.url),
                  });
                  setKeyInput('');
                  setRemoveKey(false);
                  setStatus({ text: 'Saved. The companion checks the model host within 5 minutes.', tone: 'ok' });
                } catch (err) {
                  setStatus({ text: `Couldn't save: ${(err as Error).message}`, tone: 'error' });
                } finally {
                  setBusy(false);
                }
              }}
            >
              Save
            </Button>
          </div>
        </div>
      )}
    </CollapsibleCard>
  );
}
