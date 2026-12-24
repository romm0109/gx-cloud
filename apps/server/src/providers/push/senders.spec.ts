import * as webpush from 'web-push';
import { WebPushSender } from './senders.js';

vi.mock('web-push', () => ({ sendNotification: vi.fn() }));

describe('WebPushSender', () => {
  const sender = new WebPushSender({
    publicKey: 'pub',
    privateKey: 'priv',
    subject: 'mailto:ops@example.test',
  });
  const keys = { p256dh: 'p', auth: 'a' };

  it('drops an endpoint that is not a browser push service without calling it', async () => {
    const result = await sender.send(
      { endpoint: 'https://169.254.169.254/latest/meta-data/', keys },
      { title: 'x' },
    );
    expect(result).toBe('gone');
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it('sends to a push service endpoint', async () => {
    const result = await sender.send(
      { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys },
      { title: 'x' },
    );
    expect(result).toBe('sent');
    expect(webpush.sendNotification).toHaveBeenCalledOnce();
  });
});
