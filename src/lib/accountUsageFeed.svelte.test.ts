// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountUsageFeed, USAGE_READ_INTERVAL_MS, USAGE_SECOND_LOOK_MS, USAGE_STORAGE_KEY } from './accountUsageFeed.svelte';
import { getAccountUsage } from './ipc';
import type { ProviderUsage } from './types';

vi.mock('./ipc', () => ({ getAccountUsage: vi.fn() }));
const read = vi.mocked(getAccountUsage);

function usage(percent: number | null): ProviderUsage[] {
  const windows = percent === null ? [] : [{ label: 'Weekly', usedPercent: percent, resetsAt: null, scope: 'account' }];
  return [{
    provider: 'anthropic', name: 'Anthropic',
    accounts: [{ id: '', label: '', state: percent === null ? 'unknown' : 'ready', resetsAt: null, asOf: null, windows }],
  }];
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers(); read.mockReset(); localStorage.clear(); });
afterEach(() => vi.useRealTimers());

it('reads at most once a minute while a turn runs, and once more after it', async () => {
  read.mockResolvedValue(usage(10));
  const feed = new AccountUsageFeed();
  for (let i = 0; i < 20; i += 1) { feed.show('agent-alpha'); await pass(1000); }
  expect(read).toHaveBeenCalledTimes(1);
  expect(feed.items[0].percent).toBe(10);
  read.mockResolvedValue(usage(11));
  await pass(USAGE_READ_INTERVAL_MS);
  expect(read).toHaveBeenCalledTimes(2);
  expect(feed.items[0].percent).toBe(11);
  await pass(10 * USAGE_READ_INTERVAL_MS);
  expect(read).toHaveBeenCalledTimes(2);
});

it('looks a second time, once, when the gateway had no figure yet', async () => {
  read.mockResolvedValueOnce(usage(null)).mockResolvedValue(usage(42));
  const feed = new AccountUsageFeed();
  feed.show('agent-alpha');
  await pass(0);
  expect(feed.items).toEqual([]);
  await pass(USAGE_SECOND_LOOK_MS);
  expect(feed.items[0].percent).toBe(42);

  read.mockReset().mockResolvedValue(usage(null));
  feed.refresh('agent-alpha');
  await pass(10 * USAGE_READ_INTERVAL_MS);
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps each agent apart, ignores a late answer, and keeps the figure when a read fails', async () => {
  let late!: (value: ProviderUsage[]) => void;
  read.mockReturnValueOnce(new Promise((resolve) => { late = resolve; })).mockResolvedValueOnce(usage(20));
  const feed = new AccountUsageFeed();
  feed.show('agent-alpha');
  feed.show('agent-beta');
  await pass(0);
  late(usage(99));
  await pass(0);
  expect(feed.items[0].percent).toBe(20);

  read.mockRejectedValueOnce(new Error('offline'));
  feed.refresh('agent-beta');
  await pass(0);
  expect(feed.refreshing).toBe(false);
  expect(feed.items[0].percent).toBe(20);
  expect(feed.items[0].tooltip).toContain('As of ');
});

it('keeps an earlier figure over a restart, without account names in storage', async () => {
  const named = usage(55);
  named[0].accounts[0].label = 'main@example.test';
  read.mockResolvedValueOnce(named).mockResolvedValue(usage(null));
  new AccountUsageFeed().show('agent-alpha');
  await pass(0);
  expect(localStorage.getItem(USAGE_STORAGE_KEY)).not.toContain('example.test');

  const restarted = new AccountUsageFeed();
  restarted.show('agent-alpha');
  expect(restarted.items).toEqual([]);
  await pass(0);
  expect(restarted.items[0].percent).toBe(55);
  expect(restarted.items[0].tooltip).toContain('As of ');

  for (const broken of ['{', '{}', '[["agent-alpha",[{}]]]', '[null]']) {
    localStorage.setItem(USAGE_STORAGE_KEY, broken);
    expect(() => new AccountUsageFeed()).not.toThrow();
  }
});
