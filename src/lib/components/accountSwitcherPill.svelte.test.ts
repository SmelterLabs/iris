// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { AccountPoolSnapshot } from '../types';

const ipc = vi.hoisted(() => ({
  getAccountPool: vi.fn(),
  setAccountPoolPriority: vi.fn(),
  resetAccountPoolCooldowns: vi.fn(),
}));

vi.mock('../ipc', () => ipc);

import AccountSwitcherPill from './AccountSwitcherPill.svelte';

function makeSnapshot(accountCount: number): AccountPoolSnapshot {
  const accounts = Array.from({ length: accountCount }, (_, i) => ({
    id: `acc-${i + 1}`,
    label: `Account ${i + 1}`,
    authType: 'oauth',
    priority: i + 1,
    active: i === 0,
    status: 'ready' as const,
    statusDetail: null,
    requestCount: 0,
  }));
  return {
    agentId: 'agent-alpha',
    hostName: 'Local Gateway',
    bridgeAvailable: true,
    providers: accountCount > 0 ? [{ provider: 'openai', name: 'OpenAI', accounts }] : [],
  };
}

const mounted: Array<ReturnType<typeof mount>> = [];

async function settle() {
  flushSync();
  await tick();
  await Promise.resolve();
  flushSync();
  await tick();
}

beforeEach(() => {
  vi.useFakeTimers();
  ipc.getAccountPool.mockReset();
  ipc.setAccountPoolPriority.mockReset();
  ipc.resetAccountPoolCooldowns.mockReset();
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('AccountSwitcherPill background polling', () => {
  it('does not poll every 60s when no provider has multiple accounts', async () => {
    ipc.getAccountPool.mockResolvedValue(makeSnapshot(1));
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(mount(AccountSwitcherPill, { target, props: { agentId: 'agent-alpha' } }));
    await settle();

    expect(ipc.getAccountPool).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(ipc.getAccountPool).toHaveBeenCalledTimes(1);
  });

  it('polls every 60s when a provider has multiple accounts', async () => {
    ipc.getAccountPool.mockResolvedValue(makeSnapshot(2));
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(mount(AccountSwitcherPill, { target, props: { agentId: 'agent-alpha' } }));
    await settle();

    expect(ipc.getAccountPool).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ipc.getAccountPool).toHaveBeenCalledTimes(3);
  });

  it('retries after an initial fetch failure and renders the pill once the gateway recovers', async () => {
    ipc.getAccountPool
      .mockRejectedValueOnce(new Error('gateway offline'))
      .mockResolvedValue(makeSnapshot(2));
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(mount(AccountSwitcherPill, { target, props: { agentId: 'agent-alpha' } }));
    await settle();

    expect(ipc.getAccountPool).toHaveBeenCalledTimes(1);
    expect(target.querySelector('button')).toBeNull();

    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(ipc.getAccountPool).toHaveBeenCalledTimes(2);
    expect(target.querySelector('button')).not.toBeNull();
  });

  it('labels the cooldown-reset action "Try limited accounts again" to match Settings', async () => {
    const limited: AccountPoolSnapshot = {
      ...makeSnapshot(2),
      providers: [
        {
          provider: 'openai',
          name: 'OpenAI',
          accounts: [
            {
              id: 'acc-1',
              label: 'Primary',
              authType: 'oauth',
              priority: 1,
              active: true,
              status: 'cooldown',
              statusDetail: 'Rate limited',
              requestCount: 4,
            },
            {
              id: 'acc-2',
              label: 'Backup',
              authType: 'oauth',
              priority: 2,
              active: false,
              status: 'ready',
              statusDetail: null,
              requestCount: 0,
            },
          ],
        },
      ],
    };
    ipc.getAccountPool.mockResolvedValue(limited);
    ipc.resetAccountPoolCooldowns.mockResolvedValue(makeSnapshot(2).providers[0]);

    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(mount(AccountSwitcherPill, { target, props: { agentId: 'agent-alpha' } }));
    await settle();

    target.querySelector<HTMLButtonElement>('button')!.click();
    await settle();

    const resetBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Try limited accounts again',
    );
    expect(resetBtn).toBeDefined();
    expect(document.body.textContent).not.toContain('Reset cooldowns');

    resetBtn!.click();
    await settle();
    expect(ipc.resetAccountPoolCooldowns).toHaveBeenCalledWith('openai', 'agent-alpha');
  });
});
