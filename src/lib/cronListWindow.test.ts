import { describe, expect, it } from 'vitest';
import {
  computeCronWindow,
  CRON_COMPACT_ROW_HEIGHT,
  CRON_DEFAULT_ROW_HEIGHT,
  CRON_FETCH_OVERSCAN,
  CRON_RENDER_OVERSCAN,
  CRON_ROW_GAP,
  CRON_VIRTUALIZE_THRESHOLD,
  jobRunFingerprint,
  shouldFetchJobRun,
  type CachedLastRun,
} from './cronListWindow';
import type { JobRecord } from './types';

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    name: 'Monitor',
    prompt: 'Check status',
    scheduleDisplay: '0 9 * * *',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    timezone: null,
    enabled: true,
    state: 'scheduled',
    model: null,
    provider: null,
    nextRunAt: null,
    lastRunAt: '2030-03-14T06:30:00Z',
    lastStatus: 'ok',
    lastError: null,
    running: false,
    pausedReason: null,
    ...overrides,
  };
}

describe('jobRunFingerprint & shouldFetchJobRun', () => {
  it('returns null when a job has never run and skips fetching', () => {
    const job = makeJob({ lastRunAt: null });
    expect(jobRunFingerprint(job)).toBeNull();
    expect(shouldFetchJobRun(job, undefined, 1)).toBe(false);
  });

  it('stays stable across unrelated edits and changes on lastRunAt, status, error, or running flips', () => {
    const base = makeJob();
    const fp = jobRunFingerprint(base)!;
    expect(jobRunFingerprint(makeJob({ name: 'Renamed', prompt: 'Other', enabled: false }))).toBe(fp);
    expect(jobRunFingerprint(makeJob({ lastRunAt: '2030-03-15T06:30:00Z' }))).not.toBe(fp);
    expect(jobRunFingerprint(makeJob({ lastStatus: 'error' }))).not.toBe(fp);
    expect(jobRunFingerprint(makeJob({ lastError: 'timeout' }))).not.toBe(fp);
    expect(jobRunFingerprint(makeJob({ running: true }))).not.toBe(fp);
  });

  it('skips healthy cached entries and retries failed or lineFailed entries only when retryEpoch advances', () => {
    const job = makeJob();
    const fp = jobRunFingerprint(job)!;
    const okCache: CachedLastRun = { fingerprint: fp, history: 'read', run: { sessionId: 's1' }, line: 'OK' };
    expect(shouldFetchJobRun(job, okCache, 1)).toBe(false);
    expect(shouldFetchJobRun(job, okCache, 5)).toBe(false);

    const failedCache: CachedLastRun = {
      fingerprint: fp,
      history: 'failed',
      run: null,
      line: null,
      failedEpoch: 2,
    };
    expect(shouldFetchJobRun(job, failedCache, 2)).toBe(false);
    expect(shouldFetchJobRun(job, failedCache, 3)).toBe(true);

    const lineFailedCache: CachedLastRun = {
      fingerprint: fp,
      history: 'read',
      run: { sessionId: 's1' },
      line: null,
      lineFailed: true,
      failedEpoch: 2,
    };
    expect(shouldFetchJobRun(job, lineFailedCache, 2)).toBe(false);
    expect(shouldFetchJobRun(job, lineFailedCache, 3)).toBe(true);
  });
});

describe('computeCronWindow', () => {
  const keysOf = (n: number) => Array.from({ length: n }, (_, i) => `agent-alpha:job-${i}`);

  it('returns an empty window for zero jobs', () => {
    const win = computeCronWindow({ keys: [], heights: new Map(), scrollTop: 0, viewportHeight: 800 });
    expect(win).toEqual({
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
    });
  });

  it('bypasses virtualization at or below threshold while keeping a tight fetch window', () => {
    const keys = keysOf(CRON_VIRTUALIZE_THRESHOLD);
    const win = computeCronWindow({
      keys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 800,
    });
    expect(win.virtualized).toBe(false);
    expect(win.renderStart).toBe(0);
    expect(win.renderEnd).toBe(CRON_VIRTUALIZE_THRESHOLD);
    expect(win.topSpacerPx).toBe(0);
    expect(win.bottomSpacerPx).toBe(0);
    // Only visible rows + fetch overscan are requested for last-run RPCs.
    expect(win.fetchStart).toBe(0);
    expect(win.fetchEnd).toBe(win.visibleEnd + CRON_FETCH_OVERSCAN);
    expect(win.fetchEnd).toBeLessThan(CRON_VIRTUALIZE_THRESHOLD);
  });

  it('virtualizes large lists with exact spacer math across top, middle, and bottom scroll positions', () => {
    const keys = keysOf(200);
    const heights = new Map<string, number>();
    for (let i = 0; i < 200; i++) heights.set(keys[i], 120 + (i % 5) * 15);

    for (const scrollTop of [0, 5000, 14000, 999999]) {
      const win = computeCronWindow({ keys, heights, scrollTop, viewportHeight: 840 });
      expect(win.virtualized).toBe(true);
      expect(win.renderEnd - win.renderStart).toBeLessThanOrEqual(
        win.visibleEnd - win.visibleStart + CRON_RENDER_OVERSCAN * 2,
      );
      expect(win.renderEnd - win.renderStart).toBeLessThan(20);
      expect(win.fetchEnd - win.fetchStart).toBeLessThan(15);

      // Verify exact total height reconstruction: topSpacer + rendered cards/gaps + bottomSpacer.
      let renderedPx = 0;
      for (let i = win.renderStart; i < win.renderEnd; i++) {
        renderedPx += heights.get(keys[i])!;
        if (i + 1 < win.renderEnd) renderedPx += CRON_ROW_GAP;
      }
      expect(win.topSpacerPx + renderedPx + win.bottomSpacerPx).toBe(win.totalHeightPx);
    }
  });

  it('adapts unmeasured fallback height from measured rows and compact defaults', () => {
    const keys = keysOf(80);
    const compact = computeCronWindow({
      keys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 800,
      defaultRowHeight: CRON_COMPACT_ROW_HEIGHT,
    });
    const desktop = computeCronWindow({
      keys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 800,
      defaultRowHeight: CRON_DEFAULT_ROW_HEIGHT,
    });
    expect(compact.visibleEnd).toBeLessThan(desktop.visibleEnd);

    const measured = new Map([[keys[0], 260], [keys[1], 280]]);
    const adapted = computeCronWindow({
      keys,
      heights: measured,
      scrollTop: 0,
      viewportHeight: 800,
      defaultRowHeight: CRON_DEFAULT_ROW_HEIGHT,
    });
    expect(adapted.visibleEnd).toBeLessThan(desktop.visibleEnd);
  });
});
