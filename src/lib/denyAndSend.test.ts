import { describe, expect, it, vi } from 'vitest';
import { ApprovalReplacedError, denyAndSend } from './denyAndSend';

function steps(over: Partial<Parameters<typeof denyAndSend>[0]> = {}) {
  const order: string[] = [];
  return {
    order,
    isOpen: vi.fn(() => true),
    send: vi.fn(async () => void order.push('send')),
    deny: vi.fn(async () => (order.push('deny'), true)),
    remaining: vi.fn(() => 0),
    ...over,
  };
}

describe('denyAndSend', () => {
  it('denies only after the message was taken', async () => {
    let accept!: () => void;
    const s = steps({ send: vi.fn(() => new Promise<void>((resolve) => (accept = resolve))) });
    const done = denyAndSend(s);
    await Promise.resolve();
    expect(s.deny).not.toHaveBeenCalled();
    accept();
    expect(await done).toEqual({ outcome: 'denied', remaining: 0 });
    expect(s.deny).toHaveBeenCalledTimes(1);
  });

  it('denies nothing when the message is refused', async () => {
    const s = steps({ send: vi.fn(async () => { throw new Error('steer rejected'); }) });
    await expect(denyAndSend(s)).rejects.toThrow(/not accepted, so the request was not denied. steer rejected/);
    expect(s.deny).not.toHaveBeenCalled();
  });

  it('sends nothing when the request is not the open one any more', async () => {
    const s = steps({ isOpen: () => false });
    await expect(denyAndSend(s)).rejects.toThrow(/Nothing was sent or denied/);
    expect(s.send).not.toHaveBeenCalled();
  });

  it('denies nothing when the request was settled while the message was on its way', async () => {
    const s = steps({ isOpen: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) });
    expect(await denyAndSend(s)).toEqual({ outcome: 'settled' });
    expect(s.deny).not.toHaveBeenCalled();
  });

  it('says what happened when the refusal comes too late, meets another request or fails', async () => {
    expect(await denyAndSend(steps({ deny: async () => false }))).toEqual({ outcome: 'settled' });
    expect(await denyAndSend(steps({ deny: async () => { throw new ApprovalReplacedError('x'); } }))).toEqual({ outcome: 'settled' });
    const failed = steps({ deny: async () => { throw new Error('HTTP 502'); } });
    expect(await denyAndSend(failed)).toEqual({ outcome: 'deny-failed', reason: 'HTTP 502' });
    expect(failed.send).toHaveBeenCalledTimes(1);
  });
});
