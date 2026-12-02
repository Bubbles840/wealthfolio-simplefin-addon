import { describe, it, expect } from 'vitest';
import { answerContent, chatRequest, chatUrl, imageMime, modelHeaders, modelsUrl, type OllamaChatBody } from './receipt-model-api.js';
import { receiptChatRequest } from './receipt-prompt.js';

const OLLAMA = { url: 'http://192.168.1.20:11434', provider: 'ollama' as const };
const OPENAI = { url: 'http://192.168.1.20:8000', provider: 'openai' as const };

describe('urls', () => {
  it('points at Ollama’s /api/chat and /api/tags', () => {
    expect(chatUrl(OLLAMA)).toBe('http://192.168.1.20:11434/api/chat');
    expect(modelsUrl(OLLAMA)).toBe('http://192.168.1.20:11434/api/tags');
  });

  it('points at the OpenAI-compatible /v1/chat/completions and /v1/models', () => {
    expect(chatUrl(OPENAI)).toBe('http://192.168.1.20:8000/v1/chat/completions');
    expect(modelsUrl(OPENAI)).toBe('http://192.168.1.20:8000/v1/models');
  });
});

describe('modelHeaders', () => {
  it('sets Content-Type only for a json call, and the key only when there is one', () => {
    expect(modelHeaders({ apiKey: '' }, true)).toEqual({ 'Content-Type': 'application/json' });
    expect(modelHeaders({ apiKey: '' }, false)).toEqual({});
    expect(modelHeaders({ apiKey: 'test-key-123' }, true)).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-key-123',
    });
    expect(modelHeaders({ apiKey: 'test-key-123' }, false)).toEqual({ Authorization: 'Bearer test-key-123' });
  });
});

describe('chatRequest', () => {
  it('returns the Ollama body unchanged, the same object', () => {
    const body = receiptChatRequest('example-vl-model', '/9j/AAAA');
    expect(chatRequest('ollama', body)).toBe(body);
  });

  it('sends an OpenAI-compatible request from the receipt builder’s body', () => {
    const body = receiptChatRequest('example-vl-model', '/9j/AAAA');
    expect(chatRequest('openai', body)).toEqual({
      model: 'example-vl-model',
      stream: false,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: body.format } },
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: body.messages[0].content },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/AAAA' } },
        ],
      }],
    });
  });

  it('keeps a text-only message a plain string, and carries the temperature and the schema', () => {
    const body: OllamaChatBody = {
      model: 'example-vl-model',
      stream: false,
      format: { properties: { categories: { type: 'array' } } },
      options: { temperature: 0.2 },
      messages: [{ role: 'user', content: 'Categorize these items.' }],
    };
    expect(chatRequest('openai', body)).toEqual({
      model: 'example-vl-model',
      stream: false,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: { properties: { categories: { type: 'array' } } } } },
      messages: [{ role: 'user', content: 'Categorize these items.' }],
    });
  });
});

describe('imageMime', () => {
  it('tells a PNG, a WebP and everything else (a JPEG) apart from the base64', () => {
    expect(imageMime('iVBORw0KGgoAAAANS')).toBe('image/png');
    expect(imageMime('UklGRi4AAABX')).toBe('image/webp');
    expect(imageMime('/9j/AAAAAAAD')).toBe('image/jpeg');
    expect(imageMime('')).toBe('image/jpeg');
  });
});

describe('answerContent', () => {
  it('reads the answer out of either reply shape', () => {
    expect(answerContent('ollama', { message: { content: '{"store":"Corner Market"}' } })).toBe('{"store":"Corner Market"}');
    expect(answerContent('openai', { choices: [{ message: { content: '[groceries]' } }] })).toBe('[groceries]');
  });

  it('comes back empty, without throwing, for a reply that is not one', () => {
    expect([answerContent('openai', null), answerContent('openai', {}), answerContent('openai', { choices: [] }), answerContent('openai', { choices: null })])
      .toEqual(['', '', '', '']);
    expect([answerContent('ollama', null), answerContent('ollama', {}), answerContent('ollama', { message: null })])
      .toEqual(['', '', '']);
  });
});

describe('answerContent with content parts', () => {
  it('joins the text parts some servers send instead of one string', () => {
    const json = { choices: [{ message: { content: [{ type: 'text', text: '{"a":' }, { type: 'other' }, { type: 'text', text: '1}' }] } }] };
    expect(answerContent('openai', json)).toBe('{"a":1}');
  });
});

describe('answerContent with a code fence', () => {
  const openai = (content: unknown) => answerContent('openai', { choices: [{ message: { content } }] });

  it('takes the JSON out of one fence, with or without a language, also across content parts', () => {
    expect(openai('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(openai('  ```\n{"a":\n1}\n```\n')).toBe('{"a":\n1}');
    expect(openai('```JSON\r\n{"a":1}\r\n```')).toBe('{"a":1}');
    expect(openai([{ type: 'text', text: '```json\n{"a":' }, { type: 'text', text: '1}\n```' }])).toBe('{"a":1}');
  });

  it('leaves an answer without a whole fence, and the Ollama path, as they are', () => {
    expect(openai('{"a":"```"}')).toBe('{"a":"```"}');
    expect(openai('Here it is:\n```json\n{"a":1}\n```')).toBe('Here it is:\n```json\n{"a":1}\n```');
    expect(answerContent('ollama', { message: { content: '```json\n{"a":1}\n```' } })).toBe('```json\n{"a":1}\n```');
  });
});
