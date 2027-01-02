import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describeGatewayHermesCard,
  formatChannelStatus,
  formatHermesVersionTag,
  hasHermesUpdate,
  HERMES_UPDATE_INTERVAL_MS,
  hermesBehindSummary,
  hermesUpdateDetail,
  HermesUpdates,
  orderHermesHosts,
  type HermesUpdate,
} from './hermesUpdates.svelte';
import { invokeCommand } from './transport';
import type { HostHealthStatus } from './types';

vi.mock('./transport', () => ({ invokeCommand: vi.fn() }));
const ask = vi.mocked(invokeCommand);

const BEHIND_MAIN: HermesUpdate = {
  stable: { state: 'ahead', behind: 0, version: '2.3.0' },
  main: { state: 'behind', behind: 14, version: null },
  activeChannel: 'main',
  command: 'hermes update',
  behind: 14,
  version: null,
};
const BEHIND_BOTH: HermesUpdate = {
  stable: { state: 'behind', behind: 2, version: '1.2.0' },
  main: { state: 'behind', behind: 14, version: null },
  activeChannel: 'stable',
  command: 'hermes update',
  behind: 2,
  version: '1.2.0',
};
const BEHIND_STABLE_COUNT: HermesUpdate = {
  stable: { state: 'behind', behind: 2, version: '1.2.0' },
  main: { state: 'current', behind: 0, version: null },
  activeChannel: 'stable',
  command: 'hermes update',
  behind: 2,
  version: '1.2.0',
};
const BEHIND_STABLE_TAG_ONLY: HermesUpdate = {
  stable: { state: 'behind', behind: null, version: '1.2.0' },
  main: null,
  activeChannel: 'stable',
  command: null,
  behind: null,
  version: '1.2.0',
};
const CURRENT_ALL: HermesUpdate = {
  stable: { state: 'current', behind: 0, version: '1.2.0' },
  main: { state: 'current', behind: 0, version: null },
  activeChannel: 'stable',
  command: 'hermes update',
  behind: null,
  version: null,
};

const host = (hostId: string, over: { online?: boolean; version?: string; baseUrl?: string } = {}) => ({
  hostId,
  name: `Host ${hostId}`,
  baseUrl: over.baseUrl ?? `https://${hostId}.example.test:8642`,
  online: true,
  status: 'ok' as const,
  version: '1.0.0',
  gatewayState: 'running',
  activeRuns: 0,
  latencyMs: 10,
  hasSecret: true,
  error: null,
  issues: [],
  ...over,
}) satisfies HostHealthStatus;

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  ask.mockReset().mockResolvedValue(BEHIND_MAIN);
});
afterEach(() => vi.useRealTimers());

describe('asking the gateways', () => {
  it('asks each online gateway once an hour, and never one that is away', async () => {
    const updates = new HermesUpdates();
    const hosts = [host('a'), host('b', { online: false })];
    for (let i = 0; i < 5; i += 1) updates.check(hosts);
    await settle();
    expect(ask).toHaveBeenCalledExactlyOnceWith('get_hermes_update', { hostId: 'a' });
    expect(updates.byHost).toEqual({ a: BEHIND_MAIN });
    vi.advanceTimersByTime(HERMES_UPDATE_INTERVAL_MS);
    updates.check(hosts);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('asks again at once after a new version, a restart, or an explicit refresh', async () => {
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
    updates.refresh([host('a', { version: '1.1.0' })]);
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('keeps what was known when a gateway fails to answer', async () => {
    const updates = new HermesUpdates();
    updates.check([host('a')]);
    await settle();
    ask.mockRejectedValue(new Error('offline'));
    vi.advanceTimersByTime(HERMES_UPDATE_INTERVAL_MS);
    updates.check([host('a')]);
    await settle();
    expect(updates.byHost.a).toEqual(BEHIND_MAIN);
  });
});

describe('plain-text behind summaries and channel formatting', () => {
  it('formats version tags cleanly', () => {
    expect(formatHermesVersionTag('1.2.0')).toBe('v1.2.0');
    expect(formatHermesVersionTag('v1.2.0')).toBe('v1.2.0');
    expect(formatHermesVersionTag('unknown')).toBeNull();
    expect(formatHermesVersionTag('  ')).toBeNull();
    expect(formatHermesVersionTag(null)).toBeNull();
  });

  it('summarizes non-zero behind counts concisely without treating ahead or current as behind', () => {
    expect(hermesBehindSummary(null)).toBeNull();
    expect(hermesBehindSummary(CURRENT_ALL)).toBeNull();
    expect(hasHermesUpdate(CURRENT_ALL)).toBe(false);

    expect(hermesBehindSummary(BEHIND_MAIN)).toBe('14 behind main');
    expect(hermesBehindSummary(BEHIND_BOTH)).toBe('2 stable, 14 main');
    expect(hermesBehindSummary(BEHIND_STABLE_COUNT)).toBe('2 behind stable');
    expect(hermesBehindSummary(BEHIND_STABLE_TAG_ONLY)).toBe('v1.2.0 stable');
    expect(hasHermesUpdate(BEHIND_MAIN)).toBe(true);
    expect(hasHermesUpdate(BEHIND_BOTH)).toBe(true);
  });

  it('formats individual stable and main channel rows cleanly', () => {
    expect(formatChannelStatus(null, 'stable')).toEqual({ text: '—', tone: 'dim' });
    expect(formatChannelStatus({ state: 'unknown', behind: null, version: null }, 'main')).toEqual({
      text: '—',
      tone: 'dim',
    });
    expect(formatChannelStatus({ state: 'current', behind: 0, version: '1.2.0' }, 'stable')).toEqual({
      text: 'Up to date',
      tone: 'ok',
    });
    expect(formatChannelStatus({ state: 'ahead', behind: 0, version: '1.1.2' }, 'stable')).toEqual({
      text: 'Ahead of v1.1.2',
      tone: 'dim',
    });
    expect(formatChannelStatus({ state: 'behind', behind: 2, version: '1.2.0' }, 'stable')).toEqual({
      text: '2 behind (v1.2.0)',
      tone: 'normal',
    });
    expect(formatChannelStatus({ state: 'behind', behind: null, version: '1.2.0' }, 'stable')).toEqual({
      text: 'Update available (v1.2.0)',
      tone: 'normal',
    });
    expect(formatChannelStatus({ state: 'behind', behind: 14, version: null }, 'main')).toEqual({
      text: '14 behind',
      tone: 'normal',
    });
    expect(formatChannelStatus({ state: 'behind', behind: null, version: null }, 'main')).toEqual({
      text: 'Update available',
      tone: 'normal',
    });
  });

  it('formats readable Gateways details and respects activeChannel before offering an update command', () => {
    expect(hermesUpdateDetail(CURRENT_ALL)).toBe('');
    expect(describeGatewayHermesCard(CURRENT_ALL)).toBeNull();

    expect(hermesUpdateDetail(BEHIND_MAIN)).toBe('14 behind main');
    expect(describeGatewayHermesCard(BEHIND_MAIN)).toEqual({
      kind: 'update',
      detail: '14 behind main',
      command: 'hermes update',
    });

    expect(hermesUpdateDetail(BEHIND_BOTH)).toBe('2 behind stable (v1.2.0); 14 behind main');
    expect(describeGatewayHermesCard(BEHIND_BOTH)).toEqual({
      kind: 'update',
      detail: '2 behind stable (v1.2.0); 14 behind main',
      command: 'hermes update',
    });
    expect(hermesUpdateDetail(BEHIND_STABLE_TAG_ONLY)).toBe('stable v1.2.0');

    // Tracking stable, current on stable, behind main: no update offered and no command shown.
    const stableCurrentMainBehind: HermesUpdate = {
      stable: { state: 'current', behind: 0, version: '2026.12.1' },
      main: { state: 'behind', behind: 6, version: null },
      activeChannel: 'stable',
      command: 'hermes update',
      behind: null,
      version: null,
    };
    expect(hasHermesUpdate(stableCurrentMainBehind)).toBe(false);
    expect(hermesBehindSummary(stableCurrentMainBehind)).toBe('6 behind main');
    expect(describeGatewayHermesCard(stableCurrentMainBehind)).toEqual({
      kind: 'info',
      text: 'Hermes is up to date on stable (6 behind main).',
    });

    // When activeChannel is null (older single-channel bridge), either behind channel triggers update.
    const legacyBehind: HermesUpdate = {
      stable: null,
      main: { state: 'behind', behind: 9, version: null },
      activeChannel: null,
      command: 'hermes update',
      behind: 9,
      version: null,
    };
    expect(hasHermesUpdate(legacyBehind)).toBe(true);
    expect(describeGatewayHermesCard(legacyBehind)).toEqual({
      kind: 'update',
      detail: '9 behind main',
      command: 'hermes update',
    });

    // Tracked channel unknown with the other channel behind must NOT claim "up to date".
    const stableUnknownMainBehind: HermesUpdate = {
      stable: { state: 'unknown', behind: null, version: null },
      main: { state: 'behind', behind: 6, version: null },
      activeChannel: 'stable',
      command: 'hermes update',
      behind: null,
      version: null,
    };
    expect(hasHermesUpdate(stableUnknownMainBehind)).toBe(false);
    expect(describeGatewayHermesCard(stableUnknownMainBehind)).toEqual({
      kind: 'info',
      text: 'Hermes status on stable is unknown (6 behind main).',
    });

    const mainUnknownStableBehind: HermesUpdate = {
      stable: { state: 'behind', behind: 2, version: '1.2.0' },
      main: { state: 'unknown', behind: null, version: null },
      activeChannel: 'main',
      command: 'hermes update',
      behind: null,
      version: null,
    };
    expect(hasHermesUpdate(mainUnknownStableBehind)).toBe(false);
    expect(describeGatewayHermesCard(mainUnknownStableBehind)).toEqual({
      kind: 'info',
      text: 'Hermes status on main is unknown (2 behind stable (v1.2.0)).',
    });

    // Tracked stable ahead with main behind reports "ahead of" neutrally.
    const stableAheadMainBehind: HermesUpdate = {
      stable: { state: 'ahead', behind: 0, version: '1.1.2' },
      main: { state: 'behind', behind: 4, version: null },
      activeChannel: 'stable',
      command: 'hermes update',
      behind: null,
      version: null,
    };
    expect(hasHermesUpdate(stableAheadMainBehind)).toBe(false);
    expect(describeGatewayHermesCard(stableAheadMainBehind)).toEqual({
      kind: 'info',
      text: 'Hermes is ahead of stable (4 behind main).',
    });
  });

  it('orders the primary or local host first without disturbing other hosts', () => {
    const remoteA = host('remote-a');
    const local = host('local', { baseUrl: 'http://127.0.0.1:8642' });
    const remoteB = host('remote-b');
    expect(orderHermesHosts([remoteA, local, remoteB], null).map((h) => h.hostId)).toEqual([
      'local',
      'remote-a',
      'remote-b',
    ]);
    expect(orderHermesHosts([remoteA, local, remoteB], 'remote-b').map((h) => h.hostId)).toEqual([
      'remote-b',
      'remote-a',
      'local',
    ]);
  });
});
