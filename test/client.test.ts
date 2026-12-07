import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { LlmClient, errorText } from '../src/llm/client.js';
import { startFakeServer } from './fake-server.js';

describe('server errors', () => {
  it('says which model names exist when the configured one is unknown', async () => {
    const s = await startFakeServer([{ status: 404, body: JSON.stringify({ error: { message: 'The model `qwen4` does not exist.', code: 'model_not_found' } }) }]);
    try {
      const c = new LlmClient({ ...DEFAULT_SETTINGS, baseUrl: s.url, model: 'qwen4' });
      await expect(c.chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow('The server has no model "qwen4". It has: fake-model.');
    } finally {
      await s.close();
    }
  });

  it('shows the message from an error body, not raw JSON', () => {
    expect(errorText('{"error":{"message":"context too long"}}')).toBe('context too long');
    expect(errorText('Bad Gateway')).toBe('Bad Gateway');
  });
});
