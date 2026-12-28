import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGpuPoller, describeGpu, gpuTone, GPU_EMPTY_INTERVAL_MS, GPU_IDLE_INTERVAL_MS, GPU_STREAMING_INTERVAL_MS, type GpuDevice } from './gpuStatus';

const gb = 1024 ** 3;
const device: GpuDevice = {
  index: 0,
  name: 'Demo GPU',
  utilization: 13,
  memoryUsedBytes: Math.round(5.6 * gb),
  memoryTotalBytes: 32 * gb,
  temperature: 48,
};

describe('GPU status formatting', () => {
  it('shows the requested full and narrow figures and omits unsupported hosts', () => {
    expect(describeGpu([device])).toMatchObject({
      text: 'GPU 13% · 5.6/32 GB',
      compactText: '13% · 5.6G',
      tone: 'normal',
      action: 'open-gpus',
    });
    expect(describeGpu([])).toBeNull();
    expect(describeGpu([], true)).toMatchObject({ text: 'GPU —', tone: 'dim', action: 'open-gpus' });
  });

  it('uses inclusive VRAM thresholds and dims idle utilization', () => {
    const total = 100;
    const reading = { ...device, utilization: 0, memoryTotalBytes: total };
    expect(gpuTone({ ...reading, memoryUsedBytes: 84 })).toBe('dim');
    expect(gpuTone({ ...reading, memoryUsedBytes: 85 })).toBe('warn');
    expect(gpuTone({ ...reading, memoryUsedBytes: 94 })).toBe('warn');
    expect(gpuTone({ ...reading, memoryUsedBytes: 95 })).toBe('danger');
  });

  it('sums memory across devices and warns for a single full device', () => {
    const second = { ...device, index: 1, utilization: 80, memoryUsedBytes: 16 * gb, memoryTotalBytes: 16 * gb };
    expect(describeGpu([device, second])).toMatchObject({ text: 'GPU 80% · 21.6/48 GB', tone: 'danger' });
  });
});

describe('GPU polling scope', () => {
  afterEach(() => vi.useRealTimers());

  it('reads only the chat host until opened, changes cadence and stops when hidden or blurred', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_id: string) => [device]);
    const publish = vi.fn();
    const poll = createGpuPoller(read, publish);
    poll.setTargets(['host-local'], GPU_IDLE_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(5999);
    expect(read.mock.calls).toEqual([['host-local']]);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    poll.setTargets(['host-local', 'host-remote'], GPU_STREAMING_INTERVAL_MS);
    expect(read).toHaveBeenLastCalledWith('host-remote');
    await vi.advanceTimersByTimeAsync(3000);
    expect(read.mock.calls.filter(([id]) => id === 'host-remote')).toHaveLength(2);
    poll.setTargets(['host-local'], GPU_STREAMING_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(3000);
    expect(read.mock.calls.filter(([id]) => id === 'host-remote')).toHaveLength(2);
    const count = read.mock.calls.length;
    poll.setTargets([], GPU_IDLE_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(12000);
    expect(read).toHaveBeenCalledTimes(count);
  });

  it('reads a polled host again on request, and never a host it is not polling', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_id: string) => [device]);
    const poll = createGpuPoller(read, vi.fn());
    poll.setTargets(['host-local'], GPU_IDLE_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    poll.refresh('host-local');
    poll.refresh('host-remote');
    await vi.advanceTimersByTimeAsync(0);
    expect(read.mock.calls).toEqual([['host-local'], ['host-local']]);
    // The interval restarts from the refresh.
    await vi.advanceTimersByTimeAsync(GPU_IDLE_INTERVAL_MS - 1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    poll.setTargets([], GPU_IDLE_INTERVAL_MS);
  });

  it('ignores a late reading after the chat host changes and does not overlap slow reads', async () => {
    vi.useFakeTimers();
    let finish!: (devices: GpuDevice[]) => void;
    const read = vi.fn((id: string) => id === 'old-host'
      ? new Promise<GpuDevice[]>((resolve) => { finish = resolve; })
      : Promise.resolve([device]));
    const publish = vi.fn();
    const poll = createGpuPoller(read, publish);
    poll.setTargets(['old-host'], GPU_STREAMING_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(9000);
    expect(read).toHaveBeenCalledTimes(1);
    poll.setTargets(['new-host'], GPU_IDLE_INTERVAL_MS);
    finish([device]);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish.mock.calls).toEqual([['new-host', [device]]]);
    poll.setTargets([], GPU_IDLE_INTERVAL_MS);
  });

  it('backs off empty hosts after one retry and resumes immediately on refresh or device discovery', async () => {
    vi.useFakeTimers();
    let available: GpuDevice[] = [];
    const read = vi.fn(async (_id: string) => available);
    const publish = vi.fn();
    const poll = createGpuPoller(read, publish);

    // Even while streaming (3 s cadence), empty hosts retry once at 6 s, then wait 5 minutes.
    poll.setTargets(['host-no-gpu'], GPU_STREAMING_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(GPU_IDLE_INTERVAL_MS - 1);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);

    // Toggling streaming/idle does not wake an empty backed-off host during the 5-minute window.
    poll.setTargets(['host-no-gpu'], GPU_IDLE_INTERVAL_MS);
    poll.setTargets(['host-no-gpu'], GPU_STREAMING_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(GPU_EMPTY_INTERVAL_MS - 1);
    expect(read).toHaveBeenCalledTimes(2);

    // Once the backoff elapses, discovering a GPU resumes normal live cadence immediately.
    available = [device];
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith('host-no-gpu', [device]);

    await vi.advanceTimersByTimeAsync(GPU_STREAMING_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(4);

    // Manual refresh bypasses empty backoff immediately.
    available = [];
    await vi.advanceTimersByTimeAsync(GPU_STREAMING_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(GPU_IDLE_INTERVAL_MS);
    const backedOffCount = read.mock.calls.length;
    poll.refresh('host-no-gpu');
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(backedOffCount + 1);

    poll.setTargets([], GPU_IDLE_INTERVAL_MS);
  });
});
