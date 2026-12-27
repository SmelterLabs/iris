import { invokeCommand } from './transport';
import type { SegmentTone, StatusSegment } from './statusBar';

export interface GpuDevice {
  index: number;
  name: string;
  utilization: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  temperature: number | null;
}

export interface GpuHost {
  hostId: string;
  name: string;
}

export const GPU_STREAMING_INTERVAL_MS = 3000;
export const GPU_IDLE_INTERVAL_MS = 6000;
export const GPU_EMPTY_INTERVAL_MS = 300_000;

export function getHostGpus(hostId: string): Promise<GpuDevice[]> {
  return invokeCommand<GpuDevice[]>('get_host_gpus', { hostId });
}

export function gpuMemoryPercent(device: GpuDevice): number {
  return device.memoryUsedBytes / device.memoryTotalBytes * 100;
}

export function gpuTone(device: GpuDevice): SegmentTone {
  const percent = gpuMemoryPercent(device);
  return percent >= 95 ? 'danger' : percent >= 85 ? 'warn' : device.utilization === 0 ? 'dim' : 'normal';
}

export function gpuGb(bytes: number): string {
  return (bytes / (1024 ** 3)).toFixed(1).replace(/\.0$/, '');
}

/** Peak utilization and total memory for the active host. The fullest device governs color. */
export function describeGpu(devices: readonly GpuDevice[], canInspectHosts = false): StatusSegment | null {
  const base = {
    id: 'gpu',
    side: 'left' as const,
    label: 'GPU status',
    icon: 'chevron-up' as const,
    action: 'open-gpus' as const,
    tooltip: 'GPU utilization and video memory. Open all connected GPUs.',
  };
  if (!devices.length) {
    return canInspectHosts
      ? { ...base, text: 'GPU —', compactText: 'GPU —', tone: 'dim' }
      : null;
  }
  const utilization = Math.max(...devices.map((device) => device.utilization));
  const used = gpuGb(devices.reduce((sum, device) => sum + device.memoryUsedBytes, 0));
  const total = gpuGb(devices.reduce((sum, device) => sum + device.memoryTotalBytes, 0));
  const tones = devices.map(gpuTone);
  return {
    ...base,
    text: `GPU ${utilization}% · ${used}/${total} GB`,
    compactText: `${utilization}% · ${used}G`,
    tone: tones.includes('danger') ? 'danger' : tones.includes('warn') ? 'warn' : utilization === 0 ? 'dim' : 'normal',
  };
}

/**
 * One independent, non-overlapping poll per requested host. A dismissed panel or host
 * switch immediately drops its subscriptions, including any results still in flight.
 */
export function createGpuPoller(
  read: (hostId: string) => Promise<GpuDevice[]>,
  publish: (hostId: string, devices: GpuDevice[]) => void,
) {
  type Entry = {
    wanted: boolean;
    timer?: ReturnType<typeof setTimeout>;
    pending: boolean;
    startedAt: number;
    emptyCount: number;
  };
  const entries = new Map<string, Entry>();
  let interval = GPU_IDLE_INTERVAL_MS;

  function cadence(entry: Entry): number {
    if (entry.emptyCount === 0) return interval;
    if (entry.emptyCount === 1) return Math.max(interval, GPU_IDLE_INTERVAL_MS);
    return GPU_EMPTY_INTERVAL_MS;
  }

  function schedule(hostId: string, entry: Entry) {
    if (!entry.wanted || entry.pending) return;
    clearTimeout(entry.timer);
    const delay = Math.max(0, cadence(entry) - (Date.now() - entry.startedAt));
    entry.timer = setTimeout(() => run(hostId, entry), delay);
  }

  function run(hostId: string, entry: Entry) {
    entry.pending = true;
    entry.timer = undefined;
    entry.startedAt = Date.now();
    void read(hostId).then(
      (devices) => {
        entry.emptyCount = devices.length > 0 ? 0 : Math.min(entry.emptyCount + 1, 2);
        if (entry.wanted) publish(hostId, devices);
      },
      () => {
        entry.emptyCount = Math.min(entry.emptyCount + 1, 2);
        if (entry.wanted) publish(hostId, []);
      },
    ).finally(() => {
      entry.pending = false;
      if (entry.wanted) schedule(hostId, entry);
      else entries.delete(hostId);
    });
  }

  return {
    /** Read a polled host again now (after its memory was freed), without waiting out the interval. */
    refresh(hostId: string) {
      const entry = entries.get(hostId);
      if (!entry?.wanted) return;
      entry.emptyCount = 0;
      entry.startedAt = 0;
      schedule(hostId, entry);
    },
    setTargets(hostIds: readonly string[], delay: number) {
      interval = delay;
      for (const [hostId, entry] of entries) {
        entry.wanted = hostIds.includes(hostId);
        if (entry.wanted) schedule(hostId, entry);
        else {
          clearTimeout(entry.timer);
          if (!entry.pending) entries.delete(hostId);
        }
      }
      for (const hostId of hostIds) {
        if (entries.has(hostId)) continue;
        const entry: Entry = { wanted: true, pending: false, startedAt: 0, emptyCount: 0 };
        entries.set(hostId, entry);
        run(hostId, entry);
      }
    },
  };
}
