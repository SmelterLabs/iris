import type { JobRecord } from './types';

/** Lists at or below this size render directly without virtualization spacers. */
export const CRON_VIRTUALIZE_THRESHOLD = 40;
/** Estimated card height in px on desktop before ResizeObserver measures real rows. */
export const CRON_DEFAULT_ROW_HEIGHT = 128;
/** Estimated card height in px in a compact/phone viewport where row actions wrap. */
export const CRON_COMPACT_ROW_HEIGHT = 264;
/** Matches Tailwind `gap-2.5` / `space-y-2.5` (0.625rem = 10px). */
export const CRON_ROW_GAP = 10;
/** Extra rows kept mounted above and below the viewport when virtualized. */
export const CRON_RENDER_OVERSCAN = 3;
/** Extra rows prefetched above and below the viewport for last-run details. */
export const CRON_FETCH_OVERSCAN = 1;
/** Viewport height fallback when layout has not been measured yet (e.g., jsdom). */
export const CRON_FALLBACK_VIEWPORT_HEIGHT = 900;

export interface CachedLastRun {
  fingerprint: string;
  history: 'read' | 'unsupported' | 'failed';
  /** A run was found; `sessionId` is null when it left no chat. */
  run: { sessionId: string | null } | null;
  /** The first line of its reply. */
  line: string | null;
  /** True when `getSessionMessages` failed so a later reconnect/refresh can retry the reply line. */
  lineFailed?: boolean;
  /** Retry epoch active when a failure occurred; retried once epoch advances or row leaves view. */
  failedEpoch?: number;
}

export interface CronWindowInput {
  keys: readonly string[];
  heights: ReadonlyMap<string, number>;
  scrollTop: number;
  viewportHeight: number;
  defaultRowHeight?: number;
  gap?: number;
  virtualizeThreshold?: number;
  renderOverscan?: number;
  fetchOverscan?: number;
}

export interface CronWindow {
  virtualized: boolean;
  visibleStart: number;
  visibleEnd: number;
  renderStart: number;
  renderEnd: number;
  fetchStart: number;
  fetchEnd: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
}

/**
 * Identity of a job's last-run state. Changes whenever a new run finishes, its status or error
 * changes, or live running state flips; stays stable across unrelated edits or `cron-changed`
 * pushes for other jobs. Null when the job has never run.
 */
export function jobRunFingerprint(job: JobRecord): string | null {
  if (!job.lastRunAt) return null;
  return `${job.lastRunAt}\0${job.lastStatus ?? ''}\0${job.lastError ?? ''}\0${job.running ? '1' : '0'}`;
}

/** Whether a visible job needs a last-run fetch under the current cache and retry epoch. */
export function shouldFetchJobRun(
  job: JobRecord,
  cached: CachedLastRun | undefined,
  retryEpoch: number,
): boolean {
  const fp = jobRunFingerprint(job);
  if (!fp) return false;
  if (!cached || cached.fingerprint !== fp) return true;
  if ((cached.history === 'failed' || cached.lineFailed) && (cached.failedEpoch ?? -1) < retryEpoch) {
    return true;
  }
  return false;
}

function fallbackRowHeight(heights: ReadonlyMap<string, number>, defaultRowHeight: number): number {
  if (heights.size === 0) return defaultRowHeight;
  let sum = 0;
  let count = 0;
  for (const h of heights.values()) {
    if (h > 0 && Number.isFinite(h)) {
      sum += h;
      count += 1;
    }
  }
  return count > 0 ? Math.round(sum / count) : defaultRowHeight;
}

/**
 * Compute the visible, rendered (virtualized), and last-run prefetch slices for a job list.
 * Lists at or below `virtualizeThreshold` render every row directly with zero spacer padding,
 * while still returning the tight visible + overscan fetch window so off-screen jobs are never
 * fetched eagerly.
 */
export function computeCronWindow(input: CronWindowInput): CronWindow {
  const count = input.keys.length;
  if (count === 0) {
    return {
      virtualized: false,
      visibleStart: 0,
      visibleEnd: 0,
      renderStart: 0,
      renderEnd: 0,
      fetchStart: 0,
      fetchEnd: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0,
    };
  }

  const gap = input.gap ?? CRON_ROW_GAP;
  const threshold = input.virtualizeThreshold ?? CRON_VIRTUALIZE_THRESHOLD;
  const renderOverscan = input.renderOverscan ?? CRON_RENDER_OVERSCAN;
  const fetchOverscan = input.fetchOverscan ?? CRON_FETCH_OVERSCAN;
  const effectiveViewport = input.viewportHeight > 0 ? input.viewportHeight : CRON_FALLBACK_VIEWPORT_HEIGHT;
  const fallback = fallbackRowHeight(input.heights, input.defaultRowHeight ?? CRON_DEFAULT_ROW_HEIGHT);

  // Compute per-item top/bottom offsets in a single O(N) pass.
  const tops = new Float64Array(count);
  const bottoms = new Float64Array(count);
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const measured = input.heights.get(input.keys[i]);
    const h = measured && measured > 0 ? measured : fallback;
    tops[i] = cursor;
    cursor += h;
    bottoms[i] = cursor;
    if (i + 1 < count) cursor += gap;
  }
  const totalHeightPx = cursor;

  const maxScroll = Math.max(0, totalHeightPx - effectiveViewport);
  const viewTop = Math.max(0, Math.min(input.scrollTop, maxScroll));
  const viewBottom = viewTop + effectiveViewport;

  // First item whose bottom extends into the viewport.
  let visibleStart = 0;
  while (visibleStart < count - 1 && bottoms[visibleStart] <= viewTop) {
    visibleStart += 1;
  }
  // First item starting at or past the bottom of the viewport.
  let visibleEnd = visibleStart + 1;
  while (visibleEnd < count && tops[visibleEnd] < viewBottom) {
    visibleEnd += 1;
  }

  const virtualized = count > threshold;
  const renderStart = virtualized ? Math.max(0, visibleStart - renderOverscan) : 0;
  const renderEnd = virtualized ? Math.min(count, visibleEnd + renderOverscan) : count;
  const fetchStart = Math.max(0, visibleStart - fetchOverscan);
  const fetchEnd = Math.min(count, visibleEnd + fetchOverscan);

  const topSpacerPx = virtualized && renderStart > 0 ? tops[renderStart] : 0;
  const bottomSpacerPx = virtualized && renderEnd < count ? Math.max(0, totalHeightPx - bottoms[renderEnd - 1]) : 0;

  return {
    virtualized,
    visibleStart,
    visibleEnd,
    renderStart,
    renderEnd,
    fetchStart,
    fetchEnd,
    topSpacerPx,
    bottomSpacerPx,
    totalHeightPx,
  };
}
