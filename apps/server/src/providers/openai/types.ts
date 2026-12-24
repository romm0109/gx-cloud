export interface OpenAIClient {
  /**
   * One cheap call to check a user's API key: `valid`, or throws
   * `400 invalid_key` (OpenAI refused it) or `502 provider_unreachable`.
   */
  checkKey(apiKey: string): Promise<'valid'>;
}
