// @vitest-environment jsdom
import { hermesUpdates } from '../hermesUpdates.svelte';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import StatusBar from './StatusBar.svelte';

const read = vi.hoisted(() => vi.fn());
vi.mock('../gpuStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpuStatus')>()),
  getHostGpus: read,
}));

let component: ReturnType<typeof mount> | undefined;
const button = () => document.querySelector<HTMLButtonElement>('[data-segment="gpu"]');
const panel = () => document.querySelector<HTMLElement>('[aria-label="GPU status across connected hosts"]');

import { beforeEach } from 'vitest';
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  if (component) await unmount(component);
  component = undefined;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  read.mockReset();
});

describe('GPU status bar interaction', () => {
  it('opens a body-portaled host panel, polls only connected hosts, and restores focus on Escape', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const gb = 1024 ** 3;
    read.mockImplementation(async (hostId: string) => [{
      index: 0,
      name: hostId === 'host-local' ? 'Demo GPU' : 'Remote GPU',
      utilization: 13,
      memoryUsedBytes: Math.round(5.6 * gb),
      memoryTotalBytes: 32 * gb,
      temperature: 48,
    }]);
    const props = $state({
      density: 'comfortable' as const,
      sessionActive: true,
      metrics: null,
      lastUsage: null,
      sessionModel: null,
      liveRate: null,
      lastRate: null,
      streaming: false,
      appVersion: '0.1.0',
      buildSha: 'unstamped',
      buildDate: 'unstamped',
      deployStatus: null,
      deployCheckedAtMs: null,
      onOpenUpdate: () => {},
      gpuHostId: 'host-local',
      gpuHosts: [{ hostId: 'host-local', name: 'Local' }, { hostId: 'host-remote', name: 'Remote' }],
      gpuFocused: true,
      hiddenItems: [] as string[],
    });
    component = mount(StatusBar, { target: document.body, props });
    flushSync();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(read.mock.calls).toEqual([['host-local']]);
    expect(button()?.textContent).toContain('GPU 13% · 5.6/32 GB');
    button()?.click();
    flushSync();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(panel()?.parentElement).toBe(document.body);
    expect(panel()?.textContent).toContain('Remote GPU');
    expect(panel()?.querySelectorAll('[role="meter"]')).toHaveLength(2);
    expect(button()?.getAttribute('aria-expanded')).toBe('true');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    flushSync();
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(button());
    await vi.advanceTimersByTimeAsync(6000);
    expect(read.mock.calls.filter(([id]) => id === 'host-remote')).toHaveLength(1);
    props.gpuFocused = false;
    flushSync();
    const beforeBlur = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(12000);
    expect(read).toHaveBeenCalledTimes(beforeBlur);
    props.gpuFocused = true;
    flushSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(beforeBlur + 1);
    props.hiddenItems = ['gpu'];
    flushSync();
    expect(button()).toBeNull();
    const count = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(12000);
    expect(read).toHaveBeenCalledTimes(count);
  });

  it('pauses GPU polling when document is hidden and backs off hosts reporting no GPUs', async () => {
    vi.useFakeTimers();
    let isHidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => isHidden);
    read.mockResolvedValue([]);
    const props = $state({
      density: 'comfortable' as const,
      sessionActive: true,
      metrics: null,
      lastUsage: null,
      sessionModel: null,
      liveRate: null,
      lastRate: null,
      streaming: true,
      appVersion: '0.1.0',
      buildSha: 'unstamped',
      buildDate: 'unstamped',
      deployStatus: null,
      deployCheckedAtMs: null,
      onOpenUpdate: () => {},
      gpuHostId: 'host-local',
      gpuHosts: [{ hostId: 'host-local', name: 'Local' }],
      gpuFocused: true,
      hiddenItems: [] as string[],
    });
    component = mount(StatusBar, { target: document.body, props });
    flushSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    // Over 1 minute of streaming on a non-GPU host, only 1 retry occurs (2 total vs 20 before).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);

    // Hiding the document stops polling even when returning to a GPU host.
    isHidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    flushSync();
    await vi.advanceTimersByTimeAsync(360_000);
    expect(read).toHaveBeenCalledTimes(2);

    // Becoming visible again triggers an immediate fresh probe.
    isHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    flushSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe('the status bar as a page of Settings', () => {
  const props = {
    asPage: true,
    density: 'comfortable' as const,
    sessionActive: false,
    metrics: null,
    lastUsage: null,
    sessionModel: null,
    liveRate: null,
    lastRate: null,
    streaming: false,
    appVersion: '0.1.0',
    buildSha: 'unstamped',
    buildDate: 'unstamped',
    deployStatus: null,
    deployCheckedAtMs: null,
    onOpenUpdate: () => {},
    hostStates: [
      { hostId: 'host-local', name: 'Local', online: true, version: '1.2.0' },
      { hostId: 'host-remote', name: 'Remote', online: false, error: 'Connection refused' },
    ],
  };
  const text = (selector: string) => document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();

  it('names every gateway with its state, and opens the page behind a card', async () => {
    const onOpenSection = vi.fn();
    component = mount(StatusBar, { target: document.body, props: { ...props, onOpenSection } as never });
    flushSync();
    expect(document.querySelector('footer')).toBeNull();
    expect(text('[data-status-host="host-local"]')).toContain('Local Online · Hermes 1.2.0');
    expect(text('[data-status-host="host-remote"]')).toContain('Offline Connection refused');
    expect(text('[data-status-page]')).toContain('Open a chat to see its figures here.');
    expect(text('[data-status-page]')).toContain('No connected gateway reports a GPU.');
    for (const button of document.querySelectorAll<HTMLButtonElement>('section h2 + button')) button.click();
    expect(onOpenSection.mock.calls.flat()).toEqual(['hosts', 'accounts', 'about']);
  });

  it('shows what the bar was told to hide, and reads the usage again when it opens', async () => {
    const onRefreshAccountUsage = vi.fn();
    read.mockResolvedValue([
      { index: 0, name: 'Demo GPU', utilization: 13, memoryUsedBytes: 1, memoryTotalBytes: 2, temperature: 48 },
    ]);
    component = mount(StatusBar, {
      target: document.body,
      props: {
        ...props,
        sessionActive: true,
        hiddenItems: ['gpu', 'cache', 'account-usage'],
        gpuHosts: [{ hostId: 'host-remote', name: 'Remote' }],
        onRefreshAccountUsage,
      } as never,
    });
    flushSync();
    expect(onRefreshAccountUsage).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(button()?.textContent).toContain('GPU 13%'));
    button()!.click();
    flushSync();
    expect(panel()?.textContent).toContain('Demo GPU');
    // The name of a reading is not said twice.
    for (const row of document.querySelectorAll('.iris-status-rows > [data-segment]')) {
      const label = row.querySelector('span')!.textContent!;
      expect(row.querySelector('p')!.textContent!.split('\n')[0]).not.toBe(label);
    }
  });

  it('shows the quiet bridge plugin behind signal on the bar and status page, opening the update dialog', () => {
    const onOpenSection = vi.fn();
    const onOpenUpdate = vi.fn();
    const behindHosts = [
      {
        hostId: 'host-local',
        name: 'Local Gateway',
        baseUrl: 'http://127.0.0.1:8642',
        online: true,
        status: 'ok',
        version: '1.2.0',
        gatewayState: 'running',
        activeRuns: 0,
        latencyMs: 5,
        hasSecret: true,
        error: null,
        issues: [],
        bridgePlugin: { state: 'current' as const, version: '0.14.0', expectedVersion: '0.14.0' },
      },
      {
        hostId: 'host-remote',
        name: 'Studio Server',
        baseUrl: 'https://studio.example.test:8642',
        online: true,
        status: 'ok',
        version: '1.2.0',
        gatewayState: 'running',
        activeRuns: 0,
        latencyMs: 18,
        hasSecret: true,
        error: null,
        issues: [],
        bridgePlugin: {
          state: 'behind' as const,
          version: '0.13.0',
          expectedVersion: '0.14.0',
          behindAgents: ['Orion'],
        },
      },
    ];

    // Desktop status bar shows the quiet behind button and opens the update dialog on click.
    component = mount(StatusBar, {
      target: document.body,
      props: { ...props, asPage: false, hostStates: behindHosts, onOpenSection, onOpenUpdate } as never,
    });
    flushSync();
    const barBtn = document.querySelector<HTMLButtonElement>('[data-segment="bridge-update"]');
    expect(barBtn).not.toBeNull();
    expect(barBtn?.textContent).toContain('Plugin behind · Studio Server');
    barBtn?.click();
    expect(onOpenUpdate).toHaveBeenCalledTimes(1);

    void unmount(component);
    component = undefined;
    document.body.innerHTML = '';
    onOpenSection.mockReset();

    // Phone status page shows the same quiet button and per-host bridge state.
    component = mount(StatusBar, {
      target: document.body,
      props: { ...props, asPage: true, hostStates: behindHosts, onOpenSection, onOpenUpdate } as never,
    });
    flushSync();
    const pageBtn = document.querySelector<HTMLButtonElement>('[data-segment="bridge-update"]');
    expect(pageBtn?.textContent).toContain('Plugin behind · Studio Server');
    expect(text('[data-status-host="host-remote"]')).toContain('Bridge plugin: v0.13.0 · behind');
    pageBtn?.click();
    expect(onOpenUpdate).toHaveBeenCalledTimes(2);
    expect(onOpenSection).not.toHaveBeenCalled();

    void unmount(component);
    component = undefined;
    document.body.innerHTML = '';

    // Nothing appears when all hosts are current or not installed.
    component = mount(StatusBar, {
      target: document.body,
      props: {
        ...props,
        asPage: false,
        hostStates: [behindHosts[0]],
        onOpenSection,
      } as never,
    });
    flushSync();
    expect(document.querySelector('[data-segment="bridge-update"]')).toBeNull();
  });

  it('renders Hermes version as plain text with behind counts and opens the multi-gateway popover', () => {
    const onOpenSection = vi.fn();
    const hostStates = [
      {
        hostId: 'host-remote',
        name: 'Studio Server',
        baseUrl: 'https://studio.example.test:8642',
        online: true,
        status: 'ok',
        version: '1.1.0',
        gatewayState: 'running',
        activeRuns: 0,
        latencyMs: 12,
        hasSecret: true,
        error: null,
        issues: [],
      },
      {
        hostId: 'host-local',
        name: 'Local Gateway',
        baseUrl: 'http://127.0.0.1:8642',
        online: true,
        status: 'ok',
        version: '1.1.2',
        gatewayState: 'running',
        activeRuns: 0,
        latencyMs: 4,
        hasSecret: true,
        error: null,
        issues: [],
      },
      {
        hostId: 'host-offline',
        name: 'Archive Box',
        baseUrl: 'https://archive.example.test:8642',
        online: false,
        status: 'offline',
        version: null,
        gatewayState: 'stopped',
        activeRuns: 0,
        latencyMs: null,
        hasSecret: true,
        error: 'Connection refused',
        issues: [],
      },
    ];
    hermesUpdates.byHost = {
      'host-local': {
        stable: { state: 'current', behind: 0, version: '1.1.2' },
        main: { state: 'behind', behind: 6, version: null },
        activeChannel: 'stable',
        command: 'hermes update',
        behind: null,
        version: null,
      },
      'host-remote': {
        stable: { state: 'behind', behind: 2, version: '1.2.0' },
        main: { state: 'behind', behind: 14, version: null },
        activeChannel: 'main',
        command: 'hermes update',
        behind: 14,
        version: null,
      },
    };

    component = mount(StatusBar, {
      target: document.body,
      props: {
        ...props,
        asPage: false,
        hostStates,
        hermesHostId: 'host-local',
        hermesVersion: '1.1.2',
        hermesHostName: 'Local Gateway',
        onOpenSection,
      } as never,
    });
    flushSync();

    // Separate `hermes-update` pill is completely gone.
    expect(document.querySelector('[data-segment="hermes-update"]')).toBeNull();

    // Plain-text Hermes readout uses quiet plain-action styling with no icon.
    const trigger = document.querySelector<HTMLButtonElement>('button[data-segment="hermes-version"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.classList.contains('iris-status-plain-action')).toBe(true);
    expect(trigger.classList.contains('iris-status-action')).toBe(false);
    expect(trigger.querySelector('svg')).toBeNull();
    expect(trigger.textContent).toContain('Hermes v1.1.2 · 6 behind main');
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // Click opens the multi-gateway popover with primary/local host listed first.
    trigger.click();
    flushSync();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Hermes status');

    const rows = [...dialog.querySelectorAll<HTMLElement>('[data-hermes-host]')];
    expect(rows.map((r) => r.dataset.hermesHost)).toEqual(['host-local', 'host-remote', 'host-offline']);
    expect(rows[0].textContent).toContain('Local Gateway');
    expect(rows[0].textContent).toContain('v1.1.2');
    expect(rows[0].querySelector('[data-hermes-channel="stable"]')?.textContent).toContain('Up to date');
    expect(rows[0].querySelector('[data-hermes-channel="main"]')?.textContent).toContain('6 behind');

    expect(rows[1].textContent).toContain('Studio Server');
    expect(rows[1].textContent).toContain('v1.1.0');
    expect(rows[1].querySelector('[data-hermes-channel="stable"]')?.textContent).toContain('2 behind (v1.2.0)');
    expect(rows[1].querySelector('[data-hermes-channel="main"]')?.textContent).toContain('14 behind');

    expect(rows[2].textContent).toContain('Archive Box');
    expect(rows[2].textContent).toContain('Offline');

    // Escape closes the popover and restores focus to the trigger.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    // Reopen and click Gateways settings.
    trigger.click();
    flushSync();
    const gatewaysBtn = document.querySelector<HTMLButtonElement>('[data-hermes-open-gateways]')!;
    gatewaysBtn.click();
    flushSync();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onOpenSection).toHaveBeenCalledExactlyOnceWith('hosts');

    // Outside click also closes the popover.
    trigger.click();
    flushSync();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    void unmount(component);
    component = undefined;
    document.body.innerHTML = '';

    // Phone Status page removes the old hermes-update card and embeds stable/main under Gateways.
    component = mount(StatusBar, {
      target: document.body,
      props: {
        ...props,
        asPage: true,
        hostStates,
        hermesHostId: 'host-local',
        hermesVersion: '1.1.2',
        hermesHostName: 'Local Gateway',
        onOpenSection,
      } as never,
    });
    flushSync();
    expect(document.querySelector('[data-segment="hermes-update"]')).toBeNull();
    expect(text('[data-status-host-hermes="host-local"]')).toBe('Stable: Up to date · Main: 6 behind');
    expect(text('[data-status-host-hermes="host-remote"]')).toBe('Stable: 2 behind (v1.2.0) · Main: 14 behind');
    expect(document.querySelector('[data-status-host-hermes="host-offline"]')).toBeNull();

    hermesUpdates.byHost = {};
  });

  it('shows single-channel fallback hint and ahead status inside the Hermes popover', () => {
    const hostStates = [
      {
        hostId: 'host-old',
        name: 'Older Bridge',
        baseUrl: 'https://old.example.test:8642',
        online: true,
        status: 'ok',
        version: '1.2.0',
        gatewayState: 'running',
        activeRuns: 0,
        latencyMs: 15,
        hasSecret: true,
        error: null,
        issues: [],
      },
    ];
    hermesUpdates.byHost = {
      'host-old': {
        stable: { state: 'ahead', behind: 0, version: '1.1.2' },
        main: null,
        activeChannel: 'stable',
        command: 'hermes update',
        behind: null,
        version: null,
      },
    };
    component = mount(StatusBar, {
      target: document.body,
      props: {
        ...props,
        asPage: false,
        hostStates,
        hermesHostId: 'host-old',
        hermesVersion: '1.2.0',
        hermesHostName: 'Older Bridge',
      } as never,
    });
    flushSync();
    const trigger = document.querySelector<HTMLButtonElement>('button[data-segment="hermes-version"]')!;
    // Ahead is never reported as behind.
    expect(trigger.textContent).toContain('Hermes v1.2.0');
    expect(trigger.textContent).not.toContain('behind');
    trigger.click();
    flushSync();
    const row = document.querySelector<HTMLElement>('[data-hermes-host="host-old"]')!;
    expect(row.querySelector('[data-hermes-channel="stable"]')?.textContent).toContain('Ahead of v1.1.2');
    expect(row.querySelector('[data-hermes-channel="main"]')?.textContent).toContain('—');
    expect(row.querySelector('[data-hermes-single-channel]')?.textContent).toContain('update bridge plugin');
    hermesUpdates.byHost = {};
  });
});
