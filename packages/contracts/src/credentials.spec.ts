import {
  ANTHROPIC_KEY_RE,
  OPENAI_KEY_RE,
  openaiKeyHint,
  SaveOpenAIKeyBody,
} from './index.js';

describe('OpenAI keys', () => {
  it.each([
    'sk-proj-AbCdEfGhIjKlMnOpQrStUvWx_12-34',
    'sk-svcacct-AbCdEfGhIjKlMnOpQrStUvWx',
    'sk-valid-dev-0000000000000000',
    'sk-AbCdEfGhIjKlMnOpQrStUvWx',
  ])('accepts %s', (key) => {
    expect(OPENAI_KEY_RE.test(key)).toBe(true);
    expect(SaveOpenAIKeyBody.safeParse({ apiKey: ` ${key} ` }).success).toBe(
      true,
    );
  });

  it.each([
    'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx',
    'sk-ant-valid-api03-AbCdEfGhIjKlMnOp',
    'sk-short',
    'pk-proj-AbCdEfGhIjKlMnOpQrStUvWx',
    'sk-proj-has spaces in it 0123456789',
  ])('rejects %s', (key) => {
    expect(OPENAI_KEY_RE.test(key)).toBe(false);
    expect(SaveOpenAIKeyBody.safeParse({ apiKey: key }).success).toBe(false);
  });

  it('an Anthropic key is still an Anthropic key', () => {
    expect(ANTHROPIC_KEY_RE.test('sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx')).toBe(
      true,
    );
  });

  it('the hint is sk-… and the last 4 characters', () => {
    expect(openaiKeyHint('sk-proj-AbCdEfGhIjKlMnOpQrStUvWx_9F2z')).toBe(
      'sk-…9F2z',
    );
  });
});
