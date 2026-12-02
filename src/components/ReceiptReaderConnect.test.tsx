import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ReceiptReaderConnect } from './ReceiptReaderConnect';
import type { SecretsStore } from '../utils/secrets';
import { DEFAULT_RECEIPT_MODEL, type ReceiptHostStatus, type ReceiptReaderSettings } from '../../shared/receipt-flow';
import { OPENAI_RECEIPTS_SINCE } from '../../shared/version';

const SAVED: ReceiptReaderSettings = { enabled: true, url: 'http://192.168.1.20:11434', provider: 'ollama', model: DEFAULT_RECEIPT_MODEL, hasApiKey: false };
const EMPTY: ReceiptReaderSettings = { enabled: true, url: '', provider: 'ollama', model: DEFAULT_RECEIPT_MODEL, hasApiKey: false };
// What the store write carries: the settings the card holds, minus hasApiKey, which is store-side state.
const SAVED_SETTINGS = { enabled: SAVED.enabled, url: SAVED.url, provider: SAVED.provider, model: SAVED.model };

function storeWith(config: ReceiptReaderSettings, host: ReceiptHostStatus | null = null, companion: string | null = '1.72.0') {
  return {
    getReceiptReaderConfig: vi.fn(async () => config),
    setReceiptReaderConfig: vi.fn(async () => {}),
    getReceiptHostStatus: vi.fn(async () => host),
    getCompanionVersion: vi.fn(async () => companion),
  };
}
const renderCard = (store: ReturnType<typeof storeWith>) =>
  render(<ReceiptReaderConnect store={store as unknown as SecretsStore} isOpen={() => true} toggleCard={vi.fn()} />);

describe('ReceiptReaderConnect', () => {
  it('saves the host with the default model', async () => {
    const store = storeWith(EMPTY);
    renderCard(store);
    const save = await screen.findByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Model host (Ollama)'), { target: { value: SAVED.url } });
    fireEvent.click(save);
    await waitFor(() => expect(store.setReceiptReaderConfig).toHaveBeenCalledWith(SAVED_SETTINGS, { kind: 'keep' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/within 5 minutes/);
  });

  it('says what is wrong with a host address that is not an http or https URL, and will not save it', async () => {
    const store = storeWith(EMPTY);
    renderCard(store);
    const save = await screen.findByRole('button', { name: 'Save' });
    const input = screen.getByLabelText('Model host (Ollama)');
    fireEvent.change(input, { target: { value: '192.168.1.20:11434' } });
    expect(screen.getByText(/starting with http:\/\/ or https:\/\//)).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: SAVED.url } });
    expect(save).toBeEnabled();
  });

  it("shows the companion's last look at the host", async () => {
    renderCard(storeWith(SAVED, { checkedAt: new Date().toISOString(), error: `${DEFAULT_RECEIPT_MODEL} isn't installed on the model host` }));
    expect(await screen.findByText(/Problem \(checked just now\): .*isn't installed/)).toBeInTheDocument();
    expect(screen.getByText('Problem')).toBeInTheDocument();
  });

  it('asks for a newer companion instead of fields it would never read', async () => {
    renderCard(storeWith(EMPTY, null, '1.70.0'));
    expect(await screen.findByText(/Needs the companion container 1.72.0 or newer/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Model host (Ollama)')).toBeNull();
  });

  it('shows Ollama selected for an old saved config, and save without touching the key keeps the stored one', async () => {
    const store = storeWith(SAVED);
    renderCard(store);
    expect(await screen.findByLabelText('Model server')).toHaveValue('ollama');
    // Dirty the settings without touching the key.
    fireEvent.click(screen.getByLabelText('Read receipts sent to the bot'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(store.setReceiptReaderConfig).toHaveBeenCalledWith({ ...SAVED_SETTINGS, enabled: false }, { kind: 'keep' }));
  });

  it('saves an OpenAI-compatible server with the typed key, and the key never reaches the status', async () => {
    const store = storeWith(EMPTY, null, OPENAI_RECEIPTS_SINCE);
    renderCard(store);
    fireEvent.change(await screen.findByLabelText('Model server'), { target: { value: 'openai' } });
    fireEvent.change(screen.getByLabelText('Server address'), { target: { value: 'http://192.168.1.20:8000' } });
    fireEvent.change(screen.getByLabelText('Vision model'), { target: { value: 'llava-7b' } });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-typed-456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(store.setReceiptReaderConfig).toHaveBeenCalledWith(
      { enabled: true, provider: 'openai', url: 'http://192.168.1.20:8000', model: 'llava-7b' },
      { kind: 'set', key: 'sk-typed-456' },
    ));
    expect(await screen.findByRole('status')).not.toHaveTextContent('sk-typed-456');
  });

  it('says a saved key is kept until Remove is clicked, and Undo returns to keep', async () => {
    const store = storeWith({ ...SAVED, hasApiKey: true });
    renderCard(store);
    expect(await screen.findByLabelText('API key')).toHaveAttribute('placeholder', 'Saved — type a new key to replace it');
    fireEvent.click(screen.getByRole('button', { name: 'Remove saved key' }));
    expect(screen.getByText('The saved key will be removed when you save.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.queryByText('The saved key will be removed when you save.')).toBeNull();
    fireEvent.click(screen.getByLabelText('Read receipts sent to the bot'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(store.setReceiptReaderConfig).toHaveBeenCalledWith({ ...SAVED_SETTINGS, enabled: false }, { kind: 'keep' }));
  });

  it('says a saved key stays behind when the address changes, and shows none saved afterwards', async () => {
    const store = storeWith({ ...SAVED, hasApiKey: true });
    renderCard(store);
    const url = await screen.findByLabelText('Model host (Ollama)');
    expect(screen.queryByText(/only sent to the address it was saved for/)).toBeNull();
    fireEvent.change(url, { target: { value: 'http://192.168.1.21:11434' } });
    expect(screen.getByText(/only sent to the address it was saved for/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove saved key' })).toBeNull());
    expect(screen.queryByText(/only sent to the address it was saved for/)).toBeNull();
  });

  it('sends remove when the saved key is left removed', async () => {
    const store = storeWith({ ...SAVED, hasApiKey: true });
    renderCard(store);
    await screen.findByLabelText('API key');
    fireEvent.click(screen.getByRole('button', { name: 'Remove saved key' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(store.setReceiptReaderConfig).toHaveBeenCalledWith(SAVED_SETTINGS, { kind: 'remove' }));
  });

  it('typing a key after Remove replaces the saved key: the remove line goes and the save sends the typed key', async () => {
    const store = storeWith({ ...SAVED, hasApiKey: true });
    renderCard(store);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove saved key' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-new' } });
    expect(screen.queryByText('The saved key will be removed when you save.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(store.setReceiptReaderConfig).toHaveBeenCalledWith(SAVED_SETTINGS, { kind: 'set', key: 'sk-new' }));
  });

  it('offers Remove right after a key is saved, and hides it right after the key is removed', async () => {
    const store = storeWith(SAVED);
    renderCard(store);
    fireEvent.change(await screen.findByLabelText('API key'), { target: { value: 'sk-new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove saved key' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove saved key' })).toBeNull());
    expect(screen.queryByText(/will be removed when you save/)).toBeNull();
  });

  it('typing a key alone enables Save', async () => {
    const store = storeWith(SAVED);
    renderCard(store);
    const save = await screen.findByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-new' } });
    expect(save).toBeEnabled();
  });

  it('disables the OpenAI option below the companion gate, and enables it at the gate', async () => {
    const [maj, min] = OPENAI_RECEIPTS_SINCE.split('.').map(Number);
    renderCard(storeWith(EMPTY, null, `${maj}.${min - 1}.9`));
    expect(await screen.findByRole('option', { name: /OpenAI-compatible/ })).toBeDisabled();
    expect(screen.getByText(/OpenAI-compatible servers need the companion container/)).toBeInTheDocument();
    cleanup();
    renderCard(storeWith(EMPTY, null, OPENAI_RECEIPTS_SINCE));
    expect(await screen.findByRole('option', { name: /OpenAI-compatible/ })).toBeEnabled();
    expect(screen.queryByText(/OpenAI-compatible servers need the companion container/)).toBeNull();
  });

  it('clears the default model when switching to OpenAI and restores it when switching back', async () => {
    const store = storeWith(EMPTY, null, OPENAI_RECEIPTS_SINCE);
    renderCard(store);
    const select = await screen.findByLabelText('Model server');
    const model = screen.getByLabelText('Vision model');
    expect(model).toHaveValue(DEFAULT_RECEIPT_MODEL);
    fireEvent.change(select, { target: { value: 'openai' } });
    expect(model).toHaveValue('');
    expect(model).toHaveAttribute('placeholder', 'The model id the server lists');
    // A typed model is kept on the way back to Ollama…
    fireEvent.change(model, { target: { value: 'llava-7b' } });
    fireEvent.change(select, { target: { value: 'ollama' } });
    expect(model).toHaveValue('llava-7b');
    // …and a blank one gets the default back.
    fireEvent.change(model, { target: { value: '' } });
    fireEvent.change(select, { target: { value: 'openai' } });
    fireEvent.change(select, { target: { value: 'ollama' } });
    expect(model).toHaveValue(DEFAULT_RECEIPT_MODEL);
  });
});
