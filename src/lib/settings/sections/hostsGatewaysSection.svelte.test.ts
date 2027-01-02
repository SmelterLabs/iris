// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type {
  BridgeUpdatePlan,
  BridgeUpdateResponse,
  DeployActionResult,
  HostHealthStatus,
  SessionLinkStatus,
} from '../../types';
import type { HostView, WorkspaceSnapshot } from '../workspace';

const ipc = vi.hoisted(() => ({
  getDeployStatus: vi.fn(async () => ({ restartingGateway: false, lastError: null as string | null })),
  getHostHealth: vi.fn<(hostId: string) => Promise<HostHealthStatus>>(),
  getHostsHealth: vi.fn<() => Promise<HostHealthStatus[]>>(async () => []),
  getSessionLinks: vi.fn<() => Promise<SessionLinkStatus[]>>(async () => []),
  inspectHostBridgeUpdate: vi.fn<(hostId: string) => Promise<BridgeUpdatePlan>>(),
  installLocalBridgePlugin: vi.fn<(hostId?: string | null) => Promise<DeployActionResult>>(),
  startHostBridgeUpdate: vi.fn<
    (hostId: string, options?: { channel?: string | null; interrupt?: boolean }) => Promise<BridgeUpdateResponse>
  >(),
  interruptHostBridgeUpdate: vi.fn<(hostId: string) => Promise<BridgeUpdateResponse>>(),
  cancelHostBridgeUpdate: vi.fn<(hostId: string) => Promise<BridgeUpdateResponse>>(),
}));
const restartGuard = vi.hoisted(() => ({
  confirmGatewayRestart: vi.fn<() => Promise<boolean>>(async () => true),
}));
const transportMock = vi.hoisted(() => ({
  isWebBackendRuntime: vi.fn<() => boolean>(() => false),
  onEventsMissed: vi.fn(() => () => {}),
}));
vi.mock('../../transport', () => transportMock);
vi.mock('../../ipc', () => ipc);
vi.mock('../../gatewayRestartGuard.svelte', () => restartGuard);
vi.mock('../../components/FolderChooser.svelte', () => ({ default: () => {} }));
const commands = vi.hoisted(() => ({
  clearHostToken: vi.fn(),
  createAgent: vi.fn(),
  createHost: vi.fn(),
  getWorkspace: vi.fn(),
  listHostProfiles: vi.fn<(hostId: string) => Promise<{ profiles: string[]; source: string }>>(
    async () => ({ profiles: [], source: 'none' }),
  ),
  listenConfigChanged: vi.fn(),
  removeHost: vi.fn(),
  setHostToken: vi.fn(),
  testHostConnection: vi.fn(),
  updateHost: vi.fn(),
}));
vi.mock('../workspaceIpc', () => commands);

import { hermesUpdates } from '../../hermesUpdates.svelte';
import { settingsFocus } from '../settingsFocus.svelte';
import HostsGatewaysSection from './HostsGatewaysSection.svelte';

const HOST: HostView = {
  id: 'host-remote',
  name: 'Remote',
  baseUrl: 'https://gw.example.test:8642',
  hermesHome: null,
  gatewayRestartCommand: null,
  gatewayRestartTimeoutSecs: null,
  sessionConnection: 'auto',
  isLocal: false,
  tokenSet: true,
  tokenEnvVar: null,
  tokenError: null,
};
const NEW_ADDRESS = 'https://other.example.test:8642';

let mounted: ReturnType<typeof mount> | null = null;
let onConfigChanged: (() => void) | null = null;

function snapshot(host: Partial<HostView> = {}): WorkspaceSnapshot {
  return { hosts: [{ ...HOST, ...host }], agents: [], projects: [] };
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

async function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

async function openEdit(host: Partial<HostView> = {}) {
  commands.getWorkspace.mockResolvedValue(snapshot(host));
  mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
  await settle();
  button('Edit')!.click();
  await settle();
}

beforeEach(() => {
  for (const command of Object.values(commands)) command.mockReset();
  commands.listHostProfiles.mockResolvedValue({ profiles: [], source: 'none' });
  commands.listenConfigChanged.mockImplementation(async (handler: () => void) => {
    onConfigChanged = handler;
    return () => {};
  });
  commands.updateHost.mockResolvedValue(snapshot({ baseUrl: NEW_ADDRESS, tokenSet: false }));
  commands.setHostToken.mockResolvedValue(snapshot({ baseUrl: NEW_ADDRESS }));
  settingsFocus.takeAddAgentHostId();
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('the token of a host whose address is edited', () => {
  it('is replaced in place while the address stays the same', async () => {
    await openEdit();
    await type('host-host-remote-url', 'https://GW.example.test:8642/');
    expect(button('Replace')).toBeDefined();
    expect(button('Clear')).toBeDefined();
    expect(document.body.textContent).not.toContain('only for the saved address');
  });

  it('is announced as deleted, and cannot be sent to the old address by mistake', async () => {
    await openEdit();
    await type('host-host-remote-url', NEW_ADDRESS);
    expect(document.body.textContent).toContain('only for the saved address');
    // Replace acts at once, on the address the host still has.
    expect(button('Replace')).toBeUndefined();
    expect(button('Clear')).toBeUndefined();
  });

  it('is saved with the new address, after it', async () => {
    await openEdit();
    await type('host-host-remote-url', NEW_ADDRESS);
    await type('host-host-remote-token', 'made-up-token');
    button('Save gateway')!.click();
    await settle();
    expect(commands.updateHost.mock.calls[0][1].baseUrl).toBe(NEW_ADDRESS);
    expect(commands.setHostToken.mock.calls).toEqual([['host-remote', 'made-up-token', NEW_ADDRESS]]);
    expect(commands.updateHost.mock.invocationCallOrder[0]).toBeLessThan(
      commands.setHostToken.mock.invocationCallOrder[0],
    );
    expect(button('Save gateway')).toBeUndefined();
  });

  it('is not saved when the address is refused, and its own failure is shown', async () => {
    await openEdit();
    await type('host-host-remote-url', NEW_ADDRESS);
    await type('host-host-remote-token', 'made-up-token');
    commands.updateHost.mockRejectedValueOnce({ message: 'Not saved.', fields: [] });
    button('Save gateway')!.click();
    await settle();
    expect(commands.setHostToken).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Not saved.');
    // The typed token is still there: a second try must not save the host without it.
    expect((document.getElementById('host-host-remote-token') as HTMLInputElement).value).toBe('made-up-token');

    commands.setHostToken.mockRejectedValueOnce({ message: 'The store is locked.', fields: [] });
    button('Save gateway')!.click();
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('The store is locked.');
    // The address is saved, so the token can now be set on its own.
    expect(button('Set')).toBeDefined();
  });

  it('is not saved for an address another device gave the host meanwhile', async () => {
    await openEdit();
    await type('host-host-remote-token', 'made-up-token');
    expect(button('Replace')).toBeDefined();
    commands.getWorkspace.mockResolvedValue(snapshot({ baseUrl: NEW_ADDRESS, tokenSet: true }));
    onConfigChanged!();
    await settle();
    expect(button('Replace')).toBeUndefined();
    expect(document.body.textContent).toContain('only for the saved address');
  });

  it('can be entered for a host that read it from an environment variable', async () => {
    await openEdit({ tokenEnvVar: 'IRIS_GATEWAY_TOKEN' });
    expect(document.getElementById('host-host-remote-token')).toBeNull();
    await type('host-host-remote-url', NEW_ADDRESS);
    expect(document.getElementById('host-host-remote-token')).not.toBeNull();
    expect(document.body.textContent).toContain('does not get the gateway key from');
  });

  it('places local connection and restart options under Advanced, closed by default', async () => {
    await openEdit({ isLocal: true, baseUrl: 'http://127.0.0.1:8642' });
    const advanced = document.querySelector<HTMLDetailsElement>('[data-gateway-advanced]')!;
    expect(advanced).not.toBeNull();
    expect(advanced.open).toBe(false);
    expect(advanced.textContent).toContain('Hermes home');
    expect(advanced.textContent).toContain('Gateway restart command');
    expect(advanced.textContent).toContain('Connection mode');
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function hostView(id: string, name: string, baseUrl: string): HostView {
  return { ...HOST, id, name, baseUrl };
}

function healthStatus(
  host: HostView,
  overrides: Partial<HostHealthStatus> = {},
): HostHealthStatus {
  return {
    hostId: host.id,
    name: host.name,
    baseUrl: host.baseUrl,
    online: true,
    status: 'ok',
    version: '0.9.0',
    gatewayState: 'running',
    activeRuns: 0,
    latencyMs: 12,
    hasSecret: true,
    error: null,
    issues: [],
    ...overrides,
  };
}

function cardFor(hostName: string): HTMLElement {
  const card = [...document.querySelectorAll<HTMLElement>('[data-host-row]')].find((el) =>
    el.textContent?.includes(hostName),
  );
  if (!card) throw new Error(`Missing card for ${hostName}`);
  return card;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

describe('progressive per-host health polling', () => {
  const FAST_A = hostView('host-fast-1', 'Alpha Host', 'https://alpha.example.test:8642');
  const FAST_B = hostView('host-fast-2', 'Beta Host', 'https://beta.example.test:8642');
  const HUNG = hostView('host-hung', 'Hung Host', 'https://hung.example.test:8642');

  let rectsSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    ipc.getHostHealth.mockReset();
    ipc.getHostsHealth.mockReset();
    ipc.getHostsHealth.mockResolvedValue([]);
    ipc.getSessionLinks.mockReset();
    ipc.getSessionLinks.mockResolvedValue([]);
    rectsSpy = vi
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockReturnValue([{ width: 320, height: 240 }] as unknown as DOMRectList);
  });

  afterEach(() => {
    rectsSpy?.mockRestore();
    rectsSpy = null;
    vi.useRealTimers();
  });

  it('renders healthy hosts immediately while a hung host probe is still unresolved', async () => {
    const hungProbe = deferred<HostHealthStatus>();
    ipc.getHostHealth.mockImplementation((hostId: string) => {
      if (hostId === FAST_A.id) return Promise.resolve(healthStatus(FAST_A, { latencyMs: 11 }));
      if (hostId === FAST_B.id) return Promise.resolve(healthStatus(FAST_B, { latencyMs: 18 }));
      return hungProbe.promise;
    });
    commands.getWorkspace.mockResolvedValue({
      hosts: [FAST_A, FAST_B, HUNG],
      agents: [],
      projects: [],
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    expect(ipc.getHostsHealth).not.toHaveBeenCalled();
    expect(ipc.getHostHealth.mock.calls.map(([id]) => id)).toEqual([FAST_A.id, FAST_B.id, HUNG.id]);
    expect(cardFor(FAST_A.name).textContent).toContain('Online');
    expect(cardFor(FAST_A.name).textContent).toContain('11 ms');
    expect(cardFor(FAST_B.name).textContent).toContain('Online');
    expect(cardFor(FAST_B.name).textContent).toContain('18 ms');
    expect(cardFor(HUNG.name).textContent).toContain('Checking…');
  });

  it('does not discard or duplicate an in-flight hung probe across 10 s poll ticks and recovers on next cycle', async () => {
    vi.useFakeTimers();
    let fastCalls = 0;
    let hungCalls = 0;
    const firstHung = deferred<HostHealthStatus>();
    const secondHung = deferred<HostHealthStatus>();

    ipc.getHostHealth.mockImplementation((hostId: string) => {
      if (hostId === FAST_A.id) {
        fastCalls += 1;
        return Promise.resolve(healthStatus(FAST_A, { latencyMs: 10 + fastCalls }));
      }
      hungCalls += 1;
      return hungCalls === 1 ? firstHung.promise : secondHung.promise;
    });
    commands.getWorkspace.mockResolvedValue({
      hosts: [FAST_A, HUNG],
      agents: [],
      projects: [],
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await flushMicrotasks();

    expect(fastCalls).toBe(1);
    expect(hungCalls).toBe(1);
    expect(cardFor(FAST_A.name).textContent).toContain('11 ms');
    expect(cardFor(HUNG.name).textContent).toContain('Checking…');

    // Two 10 s poll ticks pass while Hung Host is still in flight: healthy host refreshes,
    // hung host is NOT re-probed concurrently and its original probe is NOT invalidated.
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();

    expect(fastCalls).toBe(3);
    expect(hungCalls).toBe(1);
    expect(cardFor(FAST_A.name).textContent).toContain('13 ms');
    expect(cardFor(HUNG.name).textContent).toContain('Checking…');

    // Original hung probe settles to Offline: applied cleanly instead of discarded.
    firstHung.resolve(healthStatus(HUNG, { online: false, status: 'offline', error: 'timed out' }));
    await flushMicrotasks();
    expect(cardFor(HUNG.name).textContent).toContain('Offline');
    expect(cardFor(HUNG.name).textContent).toContain('timed out');
    expect(cardFor(FAST_A.name).textContent).toContain('Online');

    // Next 10 s tick probes Hung Host again; it recovers cleanly to Online.
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(hungCalls).toBe(2);
    secondHung.resolve(healthStatus(HUNG, { online: true, status: 'ok', latencyMs: 7 }));
    await flushMicrotasks();
    expect(cardFor(HUNG.name).textContent).toContain('Online');
    expect(cardFor(HUNG.name).textContent).toContain('7 ms');
  });

  it('falls back once to getHostsHealth when get_host_health is unknown on an older backend', async () => {
    vi.useFakeTimers();
    ipc.getHostHealth.mockRejectedValue("unknown command 'get_host_health'");
    const firstBulk = deferred<HostHealthStatus[]>();
    ipc.getHostsHealth.mockReturnValueOnce(firstBulk.promise).mockResolvedValue([
      healthStatus(FAST_A, { latencyMs: 21 }),
      healthStatus(FAST_B, { latencyMs: 22 }),
    ]);
    commands.getWorkspace.mockResolvedValue({
      hosts: [FAST_A, FAST_B],
      agents: [],
      projects: [],
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await flushMicrotasks();

    // Both hosts rejected with unknown command, yet bulk fallback fired only ONCE.
    expect(ipc.getHostHealth).toHaveBeenCalledTimes(2);
    expect(ipc.getHostsHealth).toHaveBeenCalledTimes(1);

    // Even in bulk fallback mode, a 10 s tick does not discard or duplicate an in-flight call.
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(ipc.getHostsHealth).toHaveBeenCalledTimes(1);

    firstBulk.resolve([
      healthStatus(FAST_A, { latencyMs: 14 }),
      healthStatus(FAST_B, { latencyMs: 15 }),
    ]);
    await flushMicrotasks();
    expect(cardFor(FAST_A.name).textContent).toContain('14 ms');
    expect(cardFor(FAST_B.name).textContent).toContain('15 ms');

    // Next tick goes straight to getHostsHealth without retrying getHostHealth.
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(ipc.getHostHealth).toHaveBeenCalledTimes(2);
    expect(ipc.getHostsHealth).toHaveBeenCalledTimes(2);
    expect(cardFor(FAST_A.name).textContent).toContain('21 ms');
  });

  it('does not trigger bulk fallback on unknown host id errors', async () => {
    ipc.getHostHealth.mockRejectedValue("unknown host id 'host-fast-1'");
    commands.getWorkspace.mockResolvedValue({ hosts: [FAST_A], agents: [], projects: [] });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    expect(ipc.getHostHealth).toHaveBeenCalledTimes(1);
    expect(ipc.getHostsHealth).not.toHaveBeenCalled();
  });

  it('force-probes an edited host and ignores stale responses from its previous address or removed hosts', async () => {
    const staleHung = deferred<HostHealthStatus>();
    const freshFixed = deferred<HostHealthStatus>();
    let hungCalls = 0;
    ipc.getHostHealth.mockImplementation((hostId: string) => {
      if (hostId === FAST_A.id) return Promise.resolve(healthStatus(FAST_A, { latencyMs: 9 }));
      hungCalls += 1;
      return hungCalls === 1 ? staleHung.promise : freshFixed.promise;
    });
    commands.getWorkspace.mockResolvedValue({ hosts: [FAST_A, HUNG], agents: [], projects: [] });
    const FIXED = { ...HUNG, baseUrl: 'https://fixed.example.test:8642' };
    commands.updateHost.mockResolvedValue({ hosts: [FAST_A, FIXED], agents: [], projects: [] });
    commands.removeHost.mockResolvedValue({ hosts: [FAST_A], agents: [], projects: [] });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();
    expect(hungCalls).toBe(1);

    // Edit Hung Host while its first probe is still in flight.
    const hungCard = cardFor(HUNG.name);
    const editBtn = [...hungCard.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit')!;
    editBtn.click();
    await settle();
    await type(`host-${HUNG.id}-url`, FIXED.baseUrl);
    button('Save gateway')!.click();
    await settle();

    expect(hungCalls).toBe(2);
    freshFixed.resolve(healthStatus(FIXED, { online: true, status: 'ok', latencyMs: 6 }));
    await settle();
    expect(cardFor(HUNG.name).textContent).toContain('Online');
    expect(cardFor(HUNG.name).textContent).toContain('6 ms');

    // Stale first probe finishes later as Offline -> ignored, does not overwrite Online.
    staleHung.resolve(healthStatus(HUNG, { online: false, status: 'offline', error: 'old timeout' }));
    await settle();
    expect(cardFor(HUNG.name).textContent).toContain('Online');
    expect(cardFor(HUNG.name).textContent).not.toContain('old timeout');

    // Remove host cleanly mid-session.
    const removeBtn = [...cardFor(HUNG.name).querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Remove',
    )!;
    removeBtn.click();
    await settle();
    button('Remove gateway')!.click();
    await settle();
    expect(document.body.textContent).not.toContain(HUNG.name);
  });

  it('cancels in-flight probes and stops polling cleanly on unmount', async () => {
    vi.useFakeTimers();
    const pendingHealth = deferred<HostHealthStatus>();
    const pendingLinks = deferred<SessionLinkStatus[]>();
    ipc.getHostHealth.mockReturnValue(pendingHealth.promise);
    ipc.getSessionLinks.mockReturnValue(pendingLinks.promise);
    commands.getWorkspace.mockResolvedValue({ hosts: [FAST_A], agents: [], projects: [] });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await flushMicrotasks();
    expect(ipc.getHostHealth).toHaveBeenCalledTimes(1);

    await unmount(mounted);
    mounted = null;

    // Late resolutions and subsequent timer ticks must not throw or trigger new probes.
    pendingHealth.resolve(healthStatus(FAST_A));
    pendingLinks.resolve([]);
    await vi.advanceTimersByTimeAsync(30_000);
    await flushMicrotasks();
    expect(ipc.getHostHealth).toHaveBeenCalledTimes(1);
  });

  it('shows bridge plugin status per host: current, behind with named agent, not installed, and unknown when offline', async () => {
    const hCurrent = hostView('h-current', 'Local Box', 'http://127.0.0.1:8642');
    const hBehind = hostView('h-behind', 'Studio Box', 'https://studio.example.test:8642');
    const hNone = hostView('h-none', 'Stock Box', 'https://stock.example.test:8642');
    const hOffline = hostView('h-offline', 'Down Box', 'https://down.example.test:8642');

    commands.getWorkspace.mockResolvedValue({
      hosts: [hCurrent, hBehind, hNone, hOffline],
      agents: [],
      projects: [],
    });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockImplementation(async (id: string) => {
      if (id === 'h-current') {
        return healthStatus(hCurrent, {
          bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0' },
        });
      }
      if (id === 'h-behind') {
        return healthStatus(hBehind, {
          bridgePlugin: {
            state: 'behind',
            version: '0.13.0',
            expectedVersion: '0.14.0',
            behindAgents: ['Juniper'],
            agents: [
              { agentId: 'a1', agentName: 'Atlas', profile: null, state: 'current', version: '0.14.0' },
              { agentId: 'a2', agentName: 'Juniper', profile: 'research', state: 'behind', version: '0.13.0' },
            ],
          },
        });
      }
      if (id === 'h-none') {
        return healthStatus(hNone, {
          bridgePlugin: { state: 'not_installed', version: null, expectedVersion: '0.14.0' },
        });
      }
      return healthStatus(hOffline, {
        online: false,
        status: 'offline',
        error: 'Connection refused',
        bridgePlugin: { state: 'unknown', version: null, expectedVersion: '0.14.0' },
      });
    });

    const onHostHealthUpdate = vi.fn();
    mounted = mount(HostsGatewaysSection, {
      target: document.body,
      props: { onHostHealthUpdate } as never,
    });
    await settle();

    const card = (name: string) =>
      [...document.querySelectorAll('[data-host-row]')].find((el) => el.textContent?.includes(name))!;

    expect(card('Local Box').querySelector('[data-bridge-plugin]')?.getAttribute('data-bridge-state')).toBe('current');
    expect(card('Local Box').textContent).toContain('Bridge plugin: v0.14.0 · current');

    expect(card('Studio Box').querySelector('[data-bridge-plugin]')?.getAttribute('data-bridge-state')).toBe('behind');
    expect(card('Studio Box').textContent).toContain('Bridge plugin: v0.13.0 · behind (Iris carries v0.14.0)');
    expect(card('Studio Box').querySelector('[data-bridge-detail]')?.textContent).toContain('Behind on Juniper (v0.13.0).');

    expect(card('Stock Box').querySelector('[data-bridge-plugin]')?.getAttribute('data-bridge-state')).toBe('not_installed');
    expect(card('Stock Box').textContent).toContain('Bridge plugin: not installed');

    expect(card('Down Box').querySelector('[data-bridge-plugin]')?.getAttribute('data-bridge-state')).toBe('unknown');
    expect(card('Down Box').textContent).toContain('Bridge plugin: unknown');
    expect(card('Down Box').textContent).not.toContain('current');
    expect(card('Down Box').textContent).not.toContain('behind');
    expect(onHostHealthUpdate).toHaveBeenCalledTimes(4);
  });

  it('opens confirmation with running chats and tasks, waits for idle by default, and allows explicit interrupt', async () => {
    const hUpdatable = hostView('h-upd', 'Build Box', 'https://build.example.test:8642');
    commands.getWorkspace.mockResolvedValue({ hosts: [hUpdatable], agents: [], projects: [] });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockResolvedValue(
      healthStatus(hUpdatable, {
        bridgePlugin: {
          state: 'behind',
          version: '0.14.0',
          expectedVersion: '0.15.0',
          selfUpdateSupported: true,
        },
      }),
    );
    ipc.inspectHostBridgeUpdate.mockResolvedValue({
      hostId: 'h-upd',
      hostName: 'Build Box',
      channel: 'stable',
      online: true,
      bridgeState: 'behind',
      fromVersion: '0.14.0',
      toVersion: '0.15.0',
      fingerprintMismatch: false,
      behindAgents: ['Agent Alpha'],
      selfUpdateSupported: true,
      selfUpdateReason: null,
      updateState: null,
      runningChats: [
        { agentId: 'a1', agentName: 'Agent Alpha', sessionId: 'sess-1', title: 'Deploy checklist' },
      ],
      runningTasks: [
        { agentId: 'a1', agentName: 'Agent Alpha', taskId: 'task-1', label: 'cargo build', state: 'running' },
      ],
      activeRuns: 1,
    });
    ipc.startHostBridgeUpdate.mockResolvedValue({
      hostId: 'h-upd',
      supported: true,
      update: {
        status: 'waiting_for_idle',
        fromVersion: '0.14.0',
        toVersion: '0.15.0',
        liveSessions: 1,
        canInterrupt: true,
        message: 'Waiting for 1 live chat to finish before restarting the gateway…',
        updatedAt: 2000,
      },
    });
    ipc.interruptHostBridgeUpdate.mockResolvedValue({
      hostId: 'h-upd',
      supported: true,
      update: {
        status: 'restarting',
        toVersion: '0.15.0',
        canInterrupt: false,
        message: 'Interrupting live chats to restart the gateway now…',
        updatedAt: 2001,
      },
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    // Nothing is updated automatically before the user clicks Update and confirms.
    expect(ipc.startHostBridgeUpdate).not.toHaveBeenCalled();
    const updateBtn = document.querySelector<HTMLButtonElement>('[data-bridge-update-btn="h-upd"]');
    expect(updateBtn?.textContent?.trim()).toBe('Update');

    updateBtn!.click();
    await settle();

    const dialog = document.querySelector('[data-bridge-update-dialog]')!;
    expect(dialog.textContent).toContain('Build Box');
    expect(dialog.textContent).toContain('v0.14.0');
    expect(dialog.textContent).toContain('v0.15.0');
    expect(dialog.textContent).toContain('restart its gateway');
    expect(dialog.textContent).toContain('Deploy checklist');
    expect(dialog.textContent).toContain('cargo build');

    // Cancel starts nothing.
    dialog.querySelector<HTMLButtonElement>('[data-bridge-update-cancel]')!.click();
    await settle();
    expect(document.querySelector('[data-bridge-update-dialog]')).toBeNull();
    expect(ipc.startHostBridgeUpdate).not.toHaveBeenCalled();

    // Open again and confirm with default wait-for-idle (`interrupt: false`).
    document.querySelector<HTMLButtonElement>('[data-bridge-update-btn="h-upd"]')!.click();
    await settle();
    const checkbox = document.querySelector<HTMLInputElement>('[data-bridge-update-interrupt]')!;
    expect(checkbox.checked).toBe(false);
    document.querySelector<HTMLButtonElement>('[data-bridge-update-confirm]')!.click();
    await settle();

    expect(ipc.startHostBridgeUpdate).toHaveBeenCalledWith('h-upd', {
      channel: 'stable',
      interrupt: false,
    });
    expect(document.querySelector('[data-bridge-update-status="waiting_for_idle"]')).not.toBeNull();

    // Interrupting while waiting requires a second explicit click.
    document.querySelector<HTMLButtonElement>('[data-bridge-interrupt-btn="h-upd"]')!.click();
    await settle();
    expect(ipc.interruptHostBridgeUpdate).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('[data-bridge-interrupt-confirm="h-upd"]')!.click();
    await settle();
    expect(ipc.interruptHostBridgeUpdate).toHaveBeenCalledWith('h-upd');
  });

  it('shows manual steps instead of Update button on an older plugin, and surfaces failed_restored / updated results', async () => {
    const hOld = hostView('h-old', 'Legacy Box', 'https://legacy.example.test:8642');
    const hRestored = hostView('h-restored', 'Canary Box', 'https://canary.example.test:8642');
    const hUpdated = hostView('h-updated', 'Fresh Box', 'https://fresh.example.test:8642');

    commands.getWorkspace.mockResolvedValue({
      hosts: [hOld, hRestored, hUpdated],
      agents: [],
      projects: [],
    });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockImplementation(async (id: string) => {
      if (id === 'h-old') {
        return healthStatus(hOld, {
          bridgePlugin: {
            state: 'behind',
            version: '0.13.0',
            expectedVersion: '0.14.0',
            selfUpdateSupported: false,
          },
        });
      }
      if (id === 'h-restored') {
        return healthStatus(hRestored, {
          bridgePlugin: {
            state: 'behind',
            version: '0.14.0',
            expectedVersion: '0.15.0',
            selfUpdateSupported: true,
            updateState: {
              status: 'failed_restored',
              fromVersion: '0.14.0',
              toVersion: '0.15.0',
              message:
                'The gateway did not come back healthy after updating to v0.15.0. The v0.14.0 bridge plugin was restored and the gateway is running again.',
            },
          },
        });
      }
      return healthStatus(hUpdated, {
        bridgePlugin: {
          state: 'current',
          version: '0.15.0',
          expectedVersion: '0.15.0',
          selfUpdateSupported: true,
          updateState: {
            status: 'updated',
            fromVersion: '0.14.0',
            toVersion: '0.15.0',
            message: 'Updated bridge plugin from v0.14.0 to v0.15.0.',
          },
        },
      });
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    // Old plugin: NO Update button, shows manual steps.
    expect(document.querySelector('[data-bridge-update-btn="h-old"]')).toBeNull();
    const manual = document.querySelector('[data-bridge-manual-steps="h-old"]');
    expect(manual).not.toBeNull();
    expect(manual?.textContent).toContain('hermes gateway restart');

    // Failed & restored host: shows plain-English restore result + Update button to retry.
    const restoredBox = document.querySelector('[data-bridge-update-status="failed_restored"]');
    expect(restoredBox?.textContent).toContain('previous bridge plugin restored');
    expect(restoredBox?.textContent).toContain('v0.14.0 bridge plugin was restored');
    expect(document.querySelector('[data-bridge-update-btn="h-restored"]')).not.toBeNull();

    // Updated host: shows updated result and no Update button.
    const updatedBox = document.querySelector('[data-bridge-update-status="updated"]');
    expect(updatedBox?.textContent).toContain('Updated bridge plugin to v0.15.0');
    expect(document.querySelector('[data-bridge-update-btn="h-updated"]')).toBeNull();
  });

  it('shows "latest on Stable" when the remote target version is not known ahead of time', async () => {
    const hUnknownTo = hostView('h-unk', 'Edge Box', 'https://edge.example.test:8642');
    commands.getWorkspace.mockResolvedValue({ hosts: [hUnknownTo], agents: [], projects: [] });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockResolvedValue(
      healthStatus(hUnknownTo, {
        bridgePlugin: {
          state: 'behind',
          version: '0.13.0',
          expectedVersion: '0.15.0',
          selfUpdateSupported: true,
        },
      }),
    );
    ipc.inspectHostBridgeUpdate.mockResolvedValue({
      hostId: 'h-unk',
      hostName: 'Edge Box',
      channel: 'stable',
      online: true,
      bridgeState: 'behind',
      fromVersion: '0.13.0',
      toVersion: null,
      bundledVersion: '0.15.0',
      fingerprintMismatch: false,
      behindAgents: [],
      selfUpdateSupported: true,
      selfUpdateReason: null,
      updateState: null,
      runningChats: [],
      runningTasks: [],
      activeRuns: 0,
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    document.querySelector<HTMLButtonElement>('[data-bridge-update-btn="h-unk"]')!.click();
    await settle();

    const versions = document.querySelector('[data-bridge-update-versions]')?.textContent ?? '';
    expect(versions).toContain('v0.13.0');
    expect(versions).toContain('latest on Stable');
    expect(versions).not.toContain('v0.15.0');
  });

  it('shows Cancel update while waiting for idle and cancels cleanly', async () => {
    const hWait = hostView('h-wait', 'Studio Server', 'https://studio.example.test:8642');
    commands.getWorkspace.mockResolvedValue({ hosts: [hWait], agents: [], projects: [] });
    ipc.getSessionLinks.mockResolvedValue([]);
    let cancelled = false;
    ipc.getHostHealth.mockImplementation(async () =>
      healthStatus(hWait, {
        bridgePlugin: {
          state: 'behind',
          version: '0.14.0',
          expectedVersion: '0.15.0',
          selfUpdateSupported: true,
          updateState: cancelled
            ? {
                status: 'cancelled',
                message: 'Bridge plugin update cancelled. The previous bridge plugin was kept.',
                canInterrupt: false,
                canCancel: false,
                updatedAt: Date.now() / 1000,
              }
            : {
                status: 'waiting_for_idle',
                liveSessions: 1,
                canInterrupt: true,
                canCancel: true,
                message: 'Waiting for 1 running chat to finish before restarting the gateway…',
                updatedAt: Date.now() / 1000 - 5,
              },
        },
      }),
    );
    ipc.cancelHostBridgeUpdate.mockImplementation(async () => {
      cancelled = true;
      return {
        hostId: 'h-wait',
        supported: true,
        update: {
          status: 'cancelled',
          message: 'Bridge plugin update cancelled. The previous bridge plugin was kept.',
          canInterrupt: false,
          canCancel: false,
          updatedAt: Date.now() / 1000,
        },
      };
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    const cancelBtn = document.querySelector<HTMLButtonElement>('[data-bridge-cancel-btn="h-wait"]');
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn?.textContent).toContain('Cancel update');
    expect(document.querySelector('[data-bridge-interrupt-btn="h-wait"]')).not.toBeNull();

    cancelBtn!.click();
    await settle();

    expect(ipc.cancelHostBridgeUpdate).toHaveBeenCalledWith('h-wait');
    expect(document.querySelector('[data-bridge-update-status="cancelled"]')?.textContent).toContain(
      'Bridge plugin update cancelled',
    );
    expect(document.querySelector('[data-bridge-update-btn="h-wait"]')).not.toBeNull();
  });

  it('shows one-click Install bridge on local hosts when bundled files are available and guards restart', async () => {
    const hLocal: HostView = {
      ...hostView('h-local', 'Local Gateway', 'http://127.0.0.1:8642'),
      isLocal: true,
    };
    commands.getWorkspace.mockResolvedValue({ hosts: [hLocal], agents: [], projects: [] });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockResolvedValue(
      healthStatus(hLocal, {
        bridgePlugin: {
          state: 'not_installed',
          version: null,
          expectedVersion: '0.16.0',
          bundledAvailable: true,
        },
      }),
    );
    ipc.installLocalBridgePlugin.mockResolvedValue({
      action: 'restarting_gateway',
      message: 'Installed iris-gateway-bridge (v0.16.0). Restarting local gateway…',
    });
    restartGuard.confirmGatewayRestart.mockReset();

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    const installBtn = document.querySelector<HTMLButtonElement>('[data-bridge-install-btn="h-local"]');
    expect(installBtn?.textContent?.trim()).toBe('Install bridge');
    const info = document.querySelector('[data-bridge-install-info="h-local"]')?.textContent ?? '';
    expect(info).toContain('Optional for chat');
    expect(info).toContain('folder metadata');
    expect(info).toContain('account pools');
    expect(info).toContain('gateway-wide approvals');
    expect(info).toContain('sub-agent continuation');
    expect(document.querySelector('[data-bridge-install-instructions="h-local"]')).toBeNull();

    // Cancelling the restart safety guard aborts without installing.
    restartGuard.confirmGatewayRestart.mockResolvedValueOnce(false);
    installBtn!.click();
    await settle();
    expect(restartGuard.confirmGatewayRestart).toHaveBeenCalledTimes(1);
    expect(ipc.installLocalBridgePlugin).not.toHaveBeenCalled();

    // Confirming installs and shows the restart status notice.
    restartGuard.confirmGatewayRestart.mockResolvedValueOnce(true);
    installBtn!.click();
    await settle();
    expect(ipc.installLocalBridgePlugin).toHaveBeenCalledWith('h-local');
    expect(document.querySelector('[data-bridge-install-notice="h-local"]')?.textContent).toContain(
      'Installed iris-gateway-bridge (v0.16.0)',
    );

    // A restart that fails afterwards replaces "Restarting" with its reason.
    ipc.getDeployStatus.mockResolvedValueOnce({ restartingGateway: false, lastError: 'Gateway restart failed: no such service' });
    await vi.waitFor(() => {
      flushSync();
      expect(document.querySelector('[data-bridge-install-error="h-local"]')?.textContent).toContain('no such service');
    }, 4000);
    expect(document.querySelector('[data-bridge-install-notice="h-local"]')).toBeNull();

    // Another restart was under way: nothing was installed, and that is said.
    ipc.installLocalBridgePlugin.mockResolvedValueOnce({
      action: 'already_in_progress',
      message: 'Local gateway restart is already in progress.',
    });
    document.querySelector<HTMLButtonElement>('[data-bridge-install-btn="h-local"]')!.click();
    await settle();
    expect(document.querySelector('[data-bridge-install-error="h-local"]')?.textContent).toContain('was not installed');
    expect(document.querySelector('[data-bridge-install-notice="h-local"]')).toBeNull();

    // Failures surface an actionable error alert.
    ipc.installLocalBridgePlugin.mockRejectedValueOnce(
      'Could not find your Hermes home folder (~/.hermes).',
    );
    restartGuard.confirmGatewayRestart.mockResolvedValueOnce(true);
    installBtn!.click();
    await settle();
    expect(document.querySelector('[data-bridge-install-error="h-local"]')?.textContent).toContain(
      'Could not find your Hermes home folder',
    );
  });

  it('shows verified copyable Install instructions and Re-check on remote hosts without bridge', async () => {
    const hRemote = hostView('h-remote-none', 'Build Server', 'https://build.example.test:8642');
    const hLocalNoBundle: HostView = {
      ...hostView('h-local-nobundle', 'Local Server', 'http://127.0.0.1:8642'),
      isLocal: true,
    };
    commands.getWorkspace.mockResolvedValue({
      hosts: [hRemote, hLocalNoBundle],
      agents: [],
      projects: [],
    });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockImplementation(async (id: string) =>
      healthStatus(id === hRemote.id ? hRemote : hLocalNoBundle, {
        bridgePlugin: {
          state: 'not_installed',
          version: null,
          expectedVersion: '0.16.0',
          bundledAvailable: id === hRemote.id,
        },
      }),
    );

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    // Remote host has NO one-click Install button even when bundled files exist locally.
    expect(document.querySelector('[data-bridge-install-btn="h-remote-none"]')).toBeNull();
    // Local host without bundled files also falls back to instructions + Re-check.
    expect(document.querySelector('[data-bridge-install-btn="h-local-nobundle"]')).toBeNull();

    const details = document.querySelector<HTMLDetailsElement>(
      '[data-bridge-install-instructions="h-remote-none"]',
    );
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    const cmdText =
      document.querySelector('[data-bridge-install-cmd="h-remote-none"]')?.textContent ?? '';
    expect(cmdText).toContain('iris-gateway-bridge.tar.gz');
    expect(cmdText).toContain('iris-gateway-bridge.tar.gz.sha256');
    expect(cmdText).toContain('sha256sum -c');
    expect(cmdText).toContain('hermes plugins enable iris-gateway-bridge && hermes gateway restart');

    // Copying the command writes the verified snippet and updates the button label.
    const copyBtn = document.querySelector<HTMLButtonElement>(
      '[data-bridge-copy-cmd="h-remote-none"]',
    )!;
    copyBtn.click();
    await settle();
    expect(writeText).toHaveBeenCalledWith(cmdText);
    expect(copyBtn.textContent?.trim()).toBe('Copied');

    // Clicking Re-check forces a fresh host health probe.
    const callsBefore = ipc.getHostHealth.mock.calls.filter(([id]) => id === hRemote.id).length;
    document
      .querySelector<HTMLButtonElement>('[data-bridge-recheck-btn="h-remote-none"]')!
      .click();
    await settle();
    const callsAfter = ipc.getHostHealth.mock.calls.filter(([id]) => id === hRemote.id).length;
    expect(callsAfter).toBe(callsBefore + 1);
  });

  it('hides misleading Key not set on Native local gateways and passes mode into Test connection', async () => {
    const hNative: HostView = {
      ...hostView('h-native', 'Local Native', 'http://127.0.0.1:8642'),
      isLocal: true,
      sessionConnection: 'auto',
      tokenSet: false,
    };
    const hHttp: HostView = {
      ...hostView('h-http', 'Local HTTP', 'http://127.0.0.1:8643'),
      isLocal: true,
      sessionConnection: 'api',
      tokenSet: false,
    };
    commands.getWorkspace.mockResolvedValue({ hosts: [hNative, hHttp], agents: [], projects: [] });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockImplementation(async (id: string) =>
      healthStatus(id === hNative.id ? hNative : hHttp),
    );
    commands.testHostConnection.mockResolvedValue({
      outcome: 'native_ready',
      message: 'Native gateway connection is ready. No gateway key is required for local native connections.',
      latencyMs: 5,
      version: '0.9.5',
      status: 'ok',
      tokenChecked: false,
      transportMode: 'native',
    });

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    // Native local host without key does NOT display "Key not set".
    expect(cardFor('Local Native').querySelector('[data-host-token-status="h-native"]')).toBeNull();
    expect(cardFor('Local Native').textContent).not.toContain('Key not set');
    // HTTP API local host without key DOES display "Key not set".
    expect(cardFor('Local HTTP').querySelector('[data-host-token-status="h-http"]')?.textContent).toContain(
      'Key not set',
    );

    // Clicking Test connection on Local Native passes sessionConnection: 'auto' and shows Native badge.
    const editBtn = [...cardFor('Local Native').querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    editBtn.click();
    await settle();
    button('Test connection')!.click();
    await settle();
    expect(commands.testHostConnection).toHaveBeenCalledWith(
      'http://127.0.0.1:8642',
      null,
      'h-native',
      { sessionConnection: 'auto', hermesHome: null },
    );
    expect(document.querySelector('[data-connection-test-result="native_ready"]')?.textContent).toContain(
      'Native connection ready',
    );
    expect(document.querySelector('[data-connection-test-mode="native"]')?.textContent).toContain(
      'Native gateway',
    );
  });

  it('offers one-click default profile attachment and Add named profile with preselected host after adding a gateway', async () => {
    const existing = hostView('h-existing', 'Existing', 'http://127.0.0.1:8642');
    const created: HostView = {
      ...hostView('h-new', 'Lab Server', 'https://lab.example.test:8642'),
      isLocal: false,
      tokenSet: true,
    };
    const existingAgent = {
      id: 'a-existing',
      hostId: 'h-existing',
      profile: null,
      name: 'Primary',
      color: '#6366f1',
      defaultProject: null,
    };
    commands.getWorkspace.mockResolvedValue({
      hosts: [existing],
      agents: [existingAgent],
      projects: [],
    });
    commands.createHost.mockResolvedValue({
      hosts: [existing, created],
      agents: [existingAgent],
      projects: [],
    });
    commands.listHostProfiles.mockImplementation(async (hostId: string) =>
      hostId === 'h-new'
        ? { profiles: ['research', 'writing'], source: 'gateway' }
        : { profiles: [], source: 'none' },
    );
    commands.createAgent.mockResolvedValue({
      hosts: [existing, created],
      agents: [
        existingAgent,
        {
          id: 'a-lab',
          hostId: 'h-new',
          profile: null,
          name: 'Lab Server',
          color: '#9080f8',
          defaultProject: null,
        },
      ],
      projects: [],
    });
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockImplementation(async (id: string) =>
      healthStatus(id === 'h-new' ? created : existing),
    );
    const onOpenSection = vi.fn();

    mounted = mount(HostsGatewaysSection, {
      target: document.body,
      props: { onOpenSection } as never,
    });
    await settle();

    // Open Add gateway and save a new host.
    button('Add gateway')!.click();
    await settle();
    await type('host-new-name', 'Lab Server');
    await type('host-new-url', 'https://lab.example.test:8642');
    document.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click();
    await settle();

    const prompt = document.querySelector('[data-host-attach-prompt="h-new"]');
    expect(prompt).not.toBeNull();
    expect(prompt?.textContent).toContain('Gateway added');
    expect(document.querySelector('[data-host-discovered-profiles="h-new"]')?.textContent).toContain(
      'research, writing',
    );

    // Clicking Add named profile preselects the new host and opens Settings -> Agents.
    document.querySelector<HTMLButtonElement>('[data-host-attach-named="h-new"]')!.click();
    await settle();
    expect(onOpenSection).toHaveBeenCalledWith('agents');
    expect(settingsFocus.takeAddAgentHostId()).toBe('h-new');

    // Clicking Use default profile creates a root-profile agent on that gateway in one click.
    document.querySelector<HTMLButtonElement>('[data-host-attach-default="h-new"]')!.click();
    await settle();
    expect(commands.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Lab Server',
        hostId: 'h-new',
        profile: null,
      }),
    );
    expect(document.querySelector('[data-host-attach-prompt="h-new"]')).toBeNull();
    expect(document.querySelector('[data-host-attach-notice="h-new"]')?.textContent).toContain(
      'Lab Server',
    );
  });

  it('reflects secrets.json when running on iris-web and system credential store on desktop', async () => {
    commands.getWorkspace.mockResolvedValue(snapshot());
    ipc.getSessionLinks.mockResolvedValue([]);
    ipc.getHostHealth.mockResolvedValue(healthStatus(HOST));

    // Desktop default -> OS keyring wording.
    transportMock.isWebBackendRuntime.mockReturnValue(false);
    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();
    expect(document.body.textContent).toContain('system credential store');
    expect(document.body.textContent).not.toContain('secrets.json');
    unmount(mounted);
    mounted = null;
    document.body.innerHTML = '';

    // Web backend (iris-web) -> secrets.json wording.
    transportMock.isWebBackendRuntime.mockReturnValue(true);
    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();
    expect(document.body.textContent).toContain('secrets.json');
    button('Add gateway')!.click();
    await settle();
    expect(document.body.textContent).toContain('Stored in secrets.json');
    transportMock.isWebBackendRuntime.mockReturnValue(false);
  });
});

describe('remote native gateway mode (HTTPS)', () => {
  let rectsSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    ipc.getHostHealth.mockReset();
    ipc.getHostsHealth.mockReset();
    ipc.getHostsHealth.mockResolvedValue([]);
    ipc.getSessionLinks.mockReset();
    ipc.getSessionLinks.mockResolvedValue([]);
    rectsSpy = vi
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockReturnValue([{ width: 320, height: 240 }] as unknown as DOMRectList);
  });

  afterEach(() => {
    rectsSpy?.mockRestore();
    rectsSpy = null;
  });

  async function selectMode(id: string, value: 'native' | 'api') {
    const select = document.getElementById(id) as HTMLSelectElement;
    expect(select).not.toBeNull();
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
  }

  it('lets the user add a remote host in Native gateway connection (HTTPS) mode and validates HTTPS inline', async () => {
    const created: HostView = {
      ...HOST,
      id: 'host-prod',
      name: 'Prod Gateway',
      baseUrl: 'https://prod.example.test:9120',
      sessionConnection: 'native',
      tokenSet: true,
    };
    commands.getWorkspace.mockResolvedValue({ hosts: [HOST], agents: [], projects: [] });
    commands.createHost.mockResolvedValue({ hosts: [HOST, created], agents: [], projects: [] });
    ipc.getHostHealth.mockResolvedValue(healthStatus(HOST));
    ipc.getSessionLinks.mockResolvedValue([]);

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    button('Add gateway')!.click();
    await settle();
    await type('host-new-name', 'Prod Gateway');
    await type('host-new-url', 'http://prod.example.test:9120');

    // Remote Connection mode selector is visible directly (not hidden in local-only Advanced).
    expect(document.querySelector('[data-remote-connection-mode]')).not.toBeNull();
    expect(document.querySelector('[data-gateway-advanced]')).toBeNull();

    // Selecting Remote Native with a plain http:// URL triggers immediate inline HTTPS validation.
    await selectMode('host-new-remote-connection', 'native');
    expect(document.body.textContent).toContain('require an https:// address');
    expect(document.body.textContent).toContain('~/.hermes/webapp/session-token');
    expect(document.getElementById('host-new-url')?.getAttribute('aria-invalid')).toBe('true');

    // Submitting while plain http:// is blocked without calling createHost.
    document.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click();
    await settle();
    expect(commands.createHost).not.toHaveBeenCalled();

    // Switching to https:// clears the inline error and submits sessionConnection: 'native'.
    await type('host-new-url', 'https://prod.example.test:9120');
    expect(document.getElementById('host-new-url')?.getAttribute('aria-invalid')).toBeNull();
    await type('host-new-token', 'remote-session-tok-123');
    document.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click();
    await settle();

    expect(commands.createHost).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Prod Gateway',
        baseUrl: 'https://prod.example.test:9120',
        sessionConnection: 'native',
      }),
      'remote-session-tok-123',
    );
  });

  it('shows webapp troubleshooting hints on 404/405 and served profiles/bridge info on native_ready', async () => {
    await openEdit({
      baseUrl: 'https://prod.example.test:9120',
      sessionConnection: 'native',
      tokenSet: true,
    });

    // 404/405 -> native_unsupported_use_http troubleshooting guidance.
    commands.testHostConnection.mockResolvedValueOnce({
      outcome: 'native_unsupported_use_http',
      message: 'Remote gateway returned HTTP 404.',
      latencyMs: 22,
      version: null,
      status: null,
      tokenChecked: true,
      transportMode: 'native',
    });
    button('Test connection')!.click();
    await settle();
    expect(commands.testHostConnection).toHaveBeenCalledWith(
      'https://prod.example.test:9120',
      null,
      'host-remote',
      { sessionConnection: 'native', hermesHome: null },
    );
    const unsupportedBox = document.querySelector('[data-connection-test-result="native_unsupported_use_http"]');
    expect(unsupportedBox).not.toBeNull();
    expect(unsupportedBox?.textContent).toContain('Native gateway (HTTPS)');
    expect(unsupportedBox?.textContent).toContain('webapp.enabled: true');
    expect(unsupportedBox?.textContent).toContain('HTTP API — older mode (:8642)');

    // Ready -> displays latency, gateway version, profiles, and bridge version.
    commands.testHostConnection.mockResolvedValueOnce({
      outcome: 'native_ready',
      message: 'Remote native gateway connection is ready. Profiles: ops, work. Bridge v0.15.1.',
      latencyMs: 19,
      version: '0.14.0',
      status: 'ok',
      tokenChecked: true,
      transportMode: 'native',
      profiles: ['ops', 'work'],
      bridgeInstalled: true,
      bridgeVersion: '0.15.1',
    });
    button('Test connection')!.click();
    await settle();
    const readyBox = document.querySelector('[data-connection-test-result="native_ready"]');
    expect(readyBox).not.toBeNull();
    expect(readyBox?.textContent).toContain('Native connection ready');
    expect(readyBox?.textContent).toContain('profiles: ops, work');
    expect(readyBox?.textContent).toContain('bridge v0.15.1');
  });

  it('displays HTTPS native pill and shared native connection status badge on remote native host cards', async () => {
    const remoteNativeHost: HostView = {
      ...HOST,
      id: 'host-prod',
      name: 'Prod Remote',
      baseUrl: 'https://prod.example.test:9120',
      sessionConnection: 'native',
      tokenSet: true,
    };
    const legacyRemoteHost: HostView = {
      ...HOST,
      id: 'host-legacy',
      name: 'Legacy Remote',
      baseUrl: 'https://legacy.example.test:8642',
      sessionConnection: 'auto',
      tokenSet: true,
    };
    commands.getWorkspace.mockResolvedValue({
      hosts: [remoteNativeHost, legacyRemoteHost],
      agents: [
        {
          id: 'agent-prod-1',
          hostId: 'host-prod',
          profile: null,
          name: 'Prod Default',
          color: '#6366f1',
          defaultProject: null,
        },
        {
          id: 'agent-prod-2',
          hostId: 'host-prod',
          profile: 'ops',
          name: 'Prod Ops',
          color: '#5fd39a',
          defaultProject: null,
        },
        {
          id: 'agent-legacy-1',
          hostId: 'host-legacy',
          profile: null,
          name: 'Legacy Agent',
          color: '#ebb565',
          defaultProject: null,
        },
      ],
      projects: [],
    });
    ipc.getHostHealth.mockImplementation(async (id: string) =>
      healthStatus(id === 'host-prod' ? remoteNativeHost : legacyRemoteHost),
    );
    ipc.getSessionLinks.mockResolvedValue([
      { agentId: 'agent-prod-1', hostId: 'host-prod', mode: 'session', state: 'connected', detail: null },
      { agentId: 'agent-prod-2', hostId: 'host-prod', mode: 'session', state: 'connected', detail: null },
      { agentId: 'agent-legacy-1', hostId: 'host-legacy', mode: 'api', state: 'off', detail: null },
    ]);

    mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
    await settle();

    const prodCard = cardFor('Prod Remote');
    expect(prodCard.querySelector('[data-host-remote-native-pill="host-prod"]')?.textContent?.trim()).toBe(
      'HTTPS native',
    );
    expect(prodCard.querySelector('[data-session-link]')?.textContent).toContain(
      'Native connection: connected (1 shared connection for 2 agents)',
    );
    expect(prodCard.querySelector('[data-host-token-status="host-prod"]')?.textContent).toContain(
      'Session token set',
    );

    const legacyCard = cardFor('Legacy Remote');
    expect(legacyCard.querySelector('[data-host-remote-native-pill="host-legacy"]')).toBeNull();
    expect(legacyCard.querySelector('[data-session-link]')).toBeNull();
  });

  it('shows neutral status without update command when a gateway is current on its tracked stable channel', async () => {
    const localHost: HostView = {
      ...HOST,
      id: 'host-local',
      name: 'Local Gateway',
      baseUrl: 'http://127.0.0.1:8642',
      isLocal: true,
    };
    const remoteHost: HostView = {
      ...HOST,
      id: 'host-studio',
      name: 'Studio Server',
      baseUrl: 'https://studio.example.test:8642',
      isLocal: false,
    };
    commands.getWorkspace.mockResolvedValue({
      hosts: [localHost, remoteHost],
      agents: [],
      projects: [],
    });
    ipc.getHostHealth.mockImplementation(async (id: string) =>
      healthStatus(id === 'host-local' ? localHost : remoteHost),
    );
    ipc.getSessionLinks.mockResolvedValue([]);
    hermesUpdates.byHost = {
      'host-local': {
        stable: { state: 'current', behind: 0, version: '2026.12.1' },
        main: { state: 'behind', behind: 6, version: null },
        activeChannel: 'stable',
        command: 'hermes update',
        behind: null,
        version: null,
      },
      'host-studio': {
        stable: { state: 'behind', behind: 2, version: '2026.12.1' },
        main: { state: 'behind', behind: 14, version: null },
        activeChannel: 'main',
        command: 'hermes update',
        behind: 14,
        version: null,
      },
    };

    try {
      mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
      await settle();

      const localRow = document.querySelector('[data-host-row="host-local"]')!;
      expect(localRow.querySelector('[data-hermes-update="host-local"]')).toBeNull();
      const localInfo = localRow.querySelector('[data-hermes-status="host-local"]');
      expect(localInfo?.textContent?.trim()).toBe('Hermes is up to date on stable (6 behind main).');
      expect(localInfo?.textContent).not.toContain('hermes update');

      const remoteRow = document.querySelector('[data-host-row="host-studio"]')!;
      const remoteUpdate = remoteRow.querySelector('[data-hermes-update="host-studio"]');
      expect(remoteUpdate).not.toBeNull();
      expect(remoteUpdate?.textContent).toContain(
        'Hermes update available (14 behind main; 2 behind stable (v2026.12.1)).',
      );
      expect(remoteUpdate?.textContent).toContain('hermes update');
    } finally {
      hermesUpdates.byHost = {};
    }
  });
});
