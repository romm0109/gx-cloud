export interface AnthropicClient {
  /** One cheap call to check a user's API key. */
  checkKey(apiKey: string): Promise<'valid' | 'invalid'>;
}
