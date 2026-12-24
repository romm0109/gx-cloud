import { deviceLabel, getPushState, urlBase64ToUint8Array } from './push';

describe('push helpers', () => {
  it('labels devices from the user agent', () => {
    expect(
      deviceLabel(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
      ),
    ).toBe('Chrome on macOS');
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iPhone');
    expect(deviceLabel('')).toBe('This browser');
  });

  it('decodes a base64url VAPID key', () => {
    expect(Array.from(urlBase64ToUint8Array('AQID_-8'))).toEqual([
      1, 2, 3, 255, 239,
    ]);
  });

  it('reports unsupported without service workers or PushManager', async () => {
    expect(await getPushState()).toBe('unsupported');
  });
});
