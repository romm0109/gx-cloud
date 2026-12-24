import type { FastifyBaseLogger } from 'fastify';
import { graphileLogger } from './logger.js';

describe('graphileLogger', () => {
  it('logs the job without its payload', () => {
    const lines: unknown[] = [];
    const fake = {
      info: (obj: unknown) => lines.push(obj),
    } as unknown as FastifyBaseLogger;
    graphileLogger(fake).info('Completed task 1', {
      job: {
        id: '1',
        task_identifier: 'send_email',
        attempts: 1,
        payload: { data: { link: 'http://x/verify?token=secret' } },
      },
    } as never);
    const out = JSON.stringify(lines);
    expect(out).toContain('send_email');
    expect(out).not.toContain('token=secret');
  });
});
