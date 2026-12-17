// @vitest-environment jsdom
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
});
