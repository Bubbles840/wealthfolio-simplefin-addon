/**
 * shared/receipt-model-api.ts
 *
 * The one place that knows how the two model hosts differ on the wire. The
 * receipt reader reads the same OllamaChatBody (built in ./receipt-prompt.ts
 * and ./receipt-categories.ts) on either, and `chatRequest` translates it to
 * the provider's /chat/completions shape: `format` becomes an OpenAI
 * `response_format`, and the per-message `images` list becomes `image_url`
 * parts with a data URL the provider can fetch (the mime is guessed from the
 * base64, `imageMime`). `answerContent` reads the answer back out of either
 * reply shape.
 */
import type { ReceiptProvider, ReceiptReaderConfig } from './receipt-flow.js';

/** The request body the existing builders return, for either host. */
export interface OllamaChatBody {
  model: string;
  stream: boolean;
  format: object;
  options: { temperature: number };
  messages: Array<{ role: string; content: string; images?: string[] }>;
}

/** Where the chat goes. */
export function chatUrl(config: Pick<ReceiptReaderConfig, 'url' | 'provider'>): string {
  return config.provider === 'openai' ? `${config.url}/v1/chat/completions` : `${config.url}/api/chat`;
}

/** Where the host's model list is. */
export function modelsUrl(config: Pick<ReceiptReaderConfig, 'url' | 'provider'>): string {
  return config.provider === 'openai' ? `${config.url}/v1/models` : `${config.url}/api/tags`;
}

/** The headers for a call to the host; the key is a secret and never appears anywhere else. */
export function modelHeaders(config: Pick<ReceiptReaderConfig, 'apiKey'>, json: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers['Content-Type'] = 'application/json';
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;
  return headers;
}

/** The request body for the host: the Ollama body as is, or the OpenAI-compatible one. */
export function chatRequest(provider: ReceiptProvider, body: OllamaChatBody): unknown {
  if (provider === 'ollama') return body;
  const messages = body.messages.map((m) => ({
    role: m.role,
    content: m.images && m.images.length
      ? [
        { type: 'text', text: m.content },
        ...m.images.map((b64) => ({ type: 'image_url', image_url: { url: `data:${imageMime(b64)};base64,${b64}` } })),
      ]
      : m.content,
  }));
  return {
    model: body.model,
    stream: false,
    temperature: body.options.temperature,
    // Thinking models (Qwen3.x) otherwise think at length before the JSON: a
    // small receipt went from seconds to over 5 minutes. Servers that run a
    // chat template (oMLX, vLLM, SGLang, llama.cpp) read this; others ignore it.
    chat_template_kwargs: { enable_thinking: false },
    response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: body.format } },
    messages,
  };
}

/** Which mime type a base64 image is, from its header: a PNG, a WebP, or a JPEG. */
export function imageMime(b64: string): string {
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
  if (b64.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

/**
 * The answer without one code fence around it (```json … ```): a server that
 * ignores `response_format` tends to wrap the JSON in one. Anything else is
 * returned as it is.
 */
function withoutCodeFence(text: string): string {
  const m = /^\s*```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/.exec(text);
  return m ? m[1] : text;
}

/** The model's answer out of the host's reply; '' when the reply is not one. */
export function answerContent(provider: ReceiptProvider, json: unknown): string {
  if (provider === 'openai') {
    const choices = (json as { choices?: unknown } | null)?.choices;
    const content = Array.isArray(choices)
      ? ((choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content ?? '')
      : '';
    // Some servers answer with content parts rather than one string.
    const text = Array.isArray(content)
      ? content.map((p) => (typeof (p as { text?: unknown })?.text === 'string' ? (p as { text: string }).text : '')).join('')
      : String(content);
    return withoutCodeFence(text);
  }
  return String(((json as { message?: { content?: unknown } } | null)?.message?.content ?? ''));
}
