import { startFakeOpenAI } from '@graph-execution-cloud/testing';
import { HttpOpenAIClient } from './http.js';

describe('HttpOpenAIClient', () => {
  it('checks keys against the fake', async () => {
    const fake = await startFakeOpenAI();
    try {
      const c = new HttpOpenAIClient({ OPENAI_API_URL: fake.url });
      expect(await c.checkKey('sk-valid-dev-0000000000000000')).toBe('valid');
      expect(fake.requests.at(-1)).toEqual({
        path: '/v1/models',
        apiKey: 'sk-valid-dev-0000000000000000',
      });
      await expect(c.checkKey('sk-proj-other0000000000000')).rejects.toMatchObject({
        status: 400,
        code: 'invalid_key',
        message: 'OpenAI didn’t accept this key.',
      });
      fake.failWith(500);
      await expect(c.checkKey('sk-valid-dev-0000000000000000')).rejects.toMatchObject({
        status: 502,
        code: 'provider_unreachable',
      });
    } finally {
      await fake.close();
    }
  });

  it('gives 502 provider_unreachable when OpenAI can’t be reached', async () => {
    const c = new HttpOpenAIClient({ OPENAI_API_URL: 'http://127.0.0.1:1/v1' });
    await expect(c.checkKey('sk-valid-dev-0000000000000000')).rejects.toMatchObject({
      status: 502,
      code: 'provider_unreachable',
    });
  });
});
