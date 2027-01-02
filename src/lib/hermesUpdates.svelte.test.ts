import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describeHermesUpdates,
  hasHermesUpdate,
  HERMES_UPDATE_INTERVAL_MS,
  HermesUpdates,
  type HermesUpdate,
} from './hermesUpdates.svelte';
import { invokeCommand } from './transport';

vi.mock('./transport', () => ({ invokeCommand: vi.fn() }));
const ask = vi.mocked(invokeCommand);

const UPDATE: HermesUpdate = {
  stable: { state: 'ahead', behind: 0, version: '2.3.0' },
  main: { state: 'behind', behind: 12, version: null },
  activeChannel: 'main',
  command: 'hermes update',
  behind: 12,
  version: null,
};
const CURRENT_ON_STABLE: HermesUpdate = {
  stable: { state: 'current', behind: 0, version: '2.4.0' },
  main: { state: 'behind', behind: 6, version: null },
  activeChannel: 'stable',
  command: 'hermes update',
  behind: null,
  version: null,
};
const RELEASE_UPDATE: HermesUpdate = {
  stable: { state: 'behind', behind: null, version: '2.4.0' },
  main: null,
  activeChannel: 'stable',
  command: null,
  behind: null,
  version: '2.4.0',
};
const host = (hostId: string, over: { online?: boolean; version?: string } = {}) => ({
  hostId, name: `Host ${hostId}`, online: true, version: '1.0.0', ...over,
});
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); ask.mockReset().mockResolvedValue(UPDATE); });
afterEach(() => vi.useRealTimers());

describe('asking the gateways', () => {
  it('asks each online gateway once an hour, and never one that is away', async () => {
    const updates = new HermesUpdates();
    const hosts = [host('a'), host('b', { online: false })];
    for (let i = 0; i < 5; i += 1) updates.check(hosts);
    await settle();
    expect(ask).toHaveBeenCalledExactlyOnceWith('get_hermes_update', { hostId: 'a' });
    expect(updates.byHost).toEqual({ a: UPDATE });
    vi.advanceTimersByTime(HERMES_UPDATE_INTERVAL_MS);
    updates.check(hosts);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('asks again at once after a new version or a restart, and then clears the note', async () => {
    const updates = new HermesUpdates();
    updates.check([host('a')]);
    await settle();
    ask.mockResolvedValue(null);
    updates.check([host('a', { version: '1.1.0' })]);
    await settle();
    expect(updates.byHost.a).toBeNull();
    updates.check([host('a', { online: false })]);
    updates.check([host('a', { version: '1.1.0' })]);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('keeps what was known when a gateway fails to answer', async () => {
    const updates = new HermesUpdates();
    updates.check([host('a')]);
    await settle();
    ask.mockRejectedValue(new Error('offline'));
    vi.advanceTimersByTime(HERMES_UPDATE_INTERVAL_MS);
    updates.check([host('a')]);
    await settle();
    expect(updates.byHost.a).toEqual(UPDATE);
  });
});

describe('the status bar note', () => {
  it('is absent when nothing is due, current on active channel, known or online', () => {
    expect(hasHermesUpdate(CURRENT_ON_STABLE)).toBe(false);
    expect(hasHermesUpdate(UPDATE)).toBe(true);
    expect(hasHermesUpdate(RELEASE_UPDATE)).toBe(true);
    expect(describeHermesUpdates([host('a')], {})).toBeNull();
    expect(describeHermesUpdates([host('a')], { a: null })).toBeNull();
    expect(describeHermesUpdates([host('a')], { a: CURRENT_ON_STABLE })).toBeNull();
    expect(describeHermesUpdates([host('a', { online: false })], { a: UPDATE })).toBeNull();
  });

  it('is quiet, and names the gateway only when there are several', () => {
    expect(describeHermesUpdates([host('a')], { a: UPDATE })).toMatchObject({
      text: 'Hermes update available', tone: 'dim', action: 'open-hosts',
    });
    const hosts = [host('a'), host('b'), host('c')];
    expect(describeHermesUpdates(hosts, { b: UPDATE })?.text).toBe('Hermes update available · Host b');
    const both = describeHermesUpdates(hosts, { a: UPDATE, c: RELEASE_UPDATE });
    expect(both?.text).toBe('Hermes update available · Host a +1');
    expect(both?.tooltip).toContain('Host a: 12 commits behind');
    expect(both?.tooltip).toContain('Host c: Hermes 2.4.0');
  });
});
