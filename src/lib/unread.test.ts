import { describe, expect, it } from 'vitest';
import type { SeenMarkers, SessionStatus, SessionSummary } from './types';
import {
  agentChipLabel,
  countUnreadByAgent,
  createSeenDelta,
  forgetSeenMarker,
  formatUnreadCount,
  hasPendingSeenDelta,
  isSessionUnread,
  markSessionRead,
  markSessionUnread,
  parseSeenMarkers,
  pruneSeenMarkers,
  reconcileSeenMarkers,
  recordSeenDelta,
  restoreSeenPatch,
  seenKey,
  takeSeenPatch,
} from './unread';

type Row = Pick<SessionSummary, 'agentId' | 'id' | 'updatedAt' | 'messageCount' | 'status'>;

function row(overrides: Partial<Row> = {}): Row {
  return {
    agentId: 'agent-alpha',
    id: 'session-1',
    updatedAt: 1_700_000_000,
    messageCount: 4,
    status: 'idle',
    ...overrides,
  };
}

const KEY = 'agent-alpha:session-1';

/**
 * One step of what the app does: bring the markers up to date, then ask whether the
 * session shows as unread. `onScreen` says whether it is open in a focused window.
 */
function step(markers: SeenMarkers, session: Row, onScreen: boolean) {
  const next = reconcileSeenMarkers(markers, [session], onScreen ? seenKey(session) : null);
  return { markers: next, unread: isSessionUnread(session, next[seenKey(session)], onScreen) };
}

describe('unread transitions', () => {
  it('treats a session as read the first time it is seen', () => {
    const first = step({}, row({ messageCount: 40 }), false);
    expect(first.unread).toBe(false);
    expect(first.markers[KEY]).toEqual({ updatedAt: 1_700_000_000, messageCount: 40 });
  });

  it('is never unread without a marker (markers not loaded yet)', () => {
    expect(isSessionUnread(row(), undefined, false)).toBe(false);
  });

  it('becomes unread when new activity arrives while it is not on screen', () => {
    const seen = step({}, row(), false).markers;
    const later = step(seen, row({ messageCount: 6, updatedAt: 1_700_000_500 }), false);
    expect(later.unread).toBe(true);
    // The marker is untouched until the session is opened.
    expect(later.markers).toBe(seen);
  });

  it('is marked read when it is opened', () => {
    const seen = step({}, row(), false).markers;
    const active = row({ messageCount: 6, updatedAt: 1_700_000_500 });
    expect(step(seen, active, false).unread).toBe(true);

    const opened = step(seen, active, true);
    expect(opened.unread).toBe(false);
    expect(opened.markers[KEY]).toEqual({ updatedAt: 1_700_000_500, messageCount: 6 });
    // And it stays read after the user moves on.
    expect(step(opened.markers, active, false).unread).toBe(false);
  });

  it('never becomes unread when it finishes while open in a focused window', () => {
    let state = step({}, row(), true);
    const working = row({ status: 'running', updatedAt: 1_700_000_100 });
    state = step(state.markers, working, true);
    expect(state.unread).toBe(false);

    const finished = row({ messageCount: 6, updatedAt: 1_700_000_200 });
    state = step(state.markers, finished, true);
    expect(state.unread).toBe(false);
    expect(step(state.markers, finished, false).unread).toBe(false);
  });

  it('becomes unread when it finishes while the window is not focused, until the user returns', () => {
    let state = step({}, row(), true);
    // The window loses focus while the session works: it is no longer on screen.
    state = step(state.markers, row({ status: 'running' }), false);
    expect(state.unread).toBe(false);

    const finished = row({ messageCount: 6, updatedAt: 1_700_000_200 });
    state = step(state.markers, finished, false);
    expect(state.unread).toBe(true);

    // Focus returns with the session still open.
    state = step(state.markers, finished, true);
    expect(state.unread).toBe(false);
  });

  it('is not unread while it is working, whatever arrived', () => {
    const seen = step({}, row(), false).markers;
    for (const status of ['running', 'needs_approval'] as SessionStatus[]) {
      expect(step(seen, row({ status, messageCount: 9 }), false).unread).toBe(false);
    }
    expect(step(seen, row({ status: 'error', messageCount: 9 }), false).unread).toBe(true);
  });

  it('ignores a change of the activity time alone (rename, pin, archive)', () => {
    const seen = step({}, row(), false).markers;
    expect(step(seen, row({ updatedAt: 1_700_009_000 }), false).unread).toBe(false);
  });

  it('follows a shortened history down so later activity is still noticed', () => {
    const seen = step({}, row({ messageCount: 10 }), false).markers;
    const shortened = step(seen, row({ messageCount: 4 }), false);
    expect(shortened.unread).toBe(false);
    expect(shortened.markers[KEY].messageCount).toBe(4);
    expect(step(shortened.markers, row({ messageCount: 6 }), false).unread).toBe(true);
  });
});

describe('reconcileSeenMarkers', () => {
  it('returns the same object when nothing changed', () => {
    const markers = reconcileSeenMarkers({}, [row()], null);
    expect(reconcileSeenMarkers(markers, [row()], null)).toBe(markers);
    expect(reconcileSeenMarkers(markers, [row()], KEY)).toBe(markers);
  });

  it('only marks the session on screen as seen', () => {
    const a = row({ id: 'a' });
    const b = row({ id: 'b' });
    const markers = reconcileSeenMarkers({}, [a, b], null);
    const next = reconcileSeenMarkers(
      markers,
      [
        { ...a, messageCount: 8 },
        { ...b, messageCount: 8 },
      ],
      'agent-alpha:a',
    );
    expect(next['agent-alpha:a'].messageCount).toBe(8);
    expect(next['agent-alpha:b'].messageCount).toBe(4);
  });
});

describe('pruneSeenMarkers', () => {
  const markers: SeenMarkers = {
    'agent-alpha:kept': { updatedAt: 30, messageCount: 1 },
    'agent-alpha:deleted': { updatedAt: 20, messageCount: 1 },
    'agent-beta:not-listed': { updatedAt: 10, messageCount: 1 },
    'agent-removed:old': { updatedAt: 5, messageCount: 1 },
  };

  it('drops markers of deleted sessions and of agents that are no longer configured', () => {
    const next = pruneSeenMarkers(markers, {
      agentIds: new Set(['agent-alpha', 'agent-beta']),
      completeAgentIds: new Set(['agent-alpha']),
      liveKeys: new Set(['agent-alpha:kept']),
    });
    expect(Object.keys(next).sort()).toEqual(['agent-alpha:kept', 'agent-beta:not-listed']);
  });

  it('keeps markers of an agent whose list was not loaded in full (offline or paged)', () => {
    const next = pruneSeenMarkers(markers, {
      agentIds: new Set(['agent-alpha', 'agent-beta', 'agent-removed']),
      completeAgentIds: new Set(),
      liveKeys: new Set(),
    });
    expect(next).toBe(markers);
  });

  it('drops the markers with the oldest activity beyond the limit', () => {
    const next = pruneSeenMarkers(markers, {
      agentIds: new Set(['agent-alpha', 'agent-beta', 'agent-removed']),
      completeAgentIds: new Set(),
      liveKeys: new Set(),
      limit: 2,
    });
    expect(Object.keys(next).sort()).toEqual(['agent-alpha:deleted', 'agent-alpha:kept']);
  });

  it('keeps session ids that contain a colon with their agent', () => {
    const next = pruneSeenMarkers(
      { 'agent-alpha:scope:42': { updatedAt: 1, messageCount: 1 } },
      {
        agentIds: new Set(['agent-alpha']),
        completeAgentIds: new Set(['agent-alpha']),
        liveKeys: new Set(['agent-alpha:scope:42']),
      },
    );
    expect(Object.keys(next)).toEqual(['agent-alpha:scope:42']);
  });

  it('keeps live session markers ahead of unlisted markers and does not churn past 5,000 live sessions', () => {
    const many: SeenMarkers = {};
    const liveKeys = new Set<string>();
    for (let i = 0; i < 5200; i += 1) {
      const key = `agent-alpha:live-${i}`;
      many[key] = { updatedAt: 1000 + i, messageCount: 2, ...(i === 0 ? { manualUnread: true } : {}) };
      liveKeys.add(key);
    }
    // Unlisted markers with newer timestamps should be dropped before any live marker.
    for (let i = 0; i < 50; i += 1) {
      many[`agent-alpha:unlisted-${i}`] = { updatedAt: 90_000 + i, messageCount: 2 };
    }

    const pruned = pruneSeenMarkers(many, {
      agentIds: new Set(['agent-alpha']),
      completeAgentIds: new Set(),
      liveKeys,
    });
    expect(Object.keys(pruned)).toHaveLength(5200);
    expect(pruned['agent-alpha:live-0']).toEqual({ updatedAt: 1000, messageCount: 2, manualUnread: true });
    expect(pruned['agent-alpha:unlisted-49']).toBeUndefined();
    // Calling prune again with the same live set is a no-op (no refresh churn).
    expect(
      pruneSeenMarkers(pruned, {
        agentIds: new Set(['agent-alpha']),
        completeAgentIds: new Set(),
        liveKeys,
      }),
    ).toBe(pruned);
  });
});

describe('seen marker delta tracking', () => {
  it('records only changed or removed keys instead of the whole map', () => {
    const prev: SeenMarkers = {};
    for (let i = 0; i < 1000; i += 1) {
      prev[`agent-alpha:s-${i}`] = { updatedAt: 1000 + i, messageCount: 2 };
    }
    const next = { ...prev, 'agent-alpha:s-42': { updatedAt: 9999, messageCount: 6 } };
    const delta = createSeenDelta();
    expect(recordSeenDelta(delta, prev, next)).toBe(true);
    expect(hasPendingSeenDelta(delta)).toBe(true);

    const patch = takeSeenPatch(delta);
    expect(patch).toEqual({
      upsert: { 'agent-alpha:s-42': { updatedAt: 9999, messageCount: 6 } },
    });
    expect(hasPendingSeenDelta(delta)).toBe(false);
    expect(takeSeenPatch(delta)).toBeNull();
  });

  it('coalesces upsert-then-remove and restores failed patches without clobbering newer edits', () => {
    const delta = createSeenDelta();
    const s1: SeenMarkers = { 'agent-alpha:a': { updatedAt: 1, messageCount: 1 } };
    const s2: SeenMarkers = {
      'agent-alpha:a': { updatedAt: 2, messageCount: 3 },
      'agent-alpha:b': { updatedAt: 1, messageCount: 1 },
    };
    recordSeenDelta(delta, s1, s2);
    const s3 = forgetSeenMarker(s2, 'agent-alpha:b');
    recordSeenDelta(delta, s2, s3);

    const patch = takeSeenPatch(delta)!;
    expect(patch).toEqual({
      upsert: { 'agent-alpha:a': { updatedAt: 2, messageCount: 3 } },
      remove: ['agent-alpha:b'],
    });

    // While the patch is in flight, key `a` gets a newer local edit; then the patch fails.
    const s4: SeenMarkers = { 'agent-alpha:a': { updatedAt: 5, messageCount: 8 } };
    recordSeenDelta(delta, s3, s4);
    restoreSeenPatch(delta, patch, s4);

    expect(takeSeenPatch(delta)).toEqual({
      upsert: { 'agent-alpha:a': { updatedAt: 5, messageCount: 8 } },
      remove: ['agent-alpha:b'],
    });
  });
});

describe('stored markers', () => {
  it('forgets one session', () => {
    const markers: SeenMarkers = { [KEY]: { updatedAt: 1, messageCount: 1 } };
    expect(forgetSeenMarker(markers, KEY)).toEqual({});
    expect(forgetSeenMarker(markers, 'agent-alpha:other')).toBe(markers);
  });

  it('reads well-formed entries and drops the rest', () => {
    expect(
      parseSeenMarkers({
        [KEY]: { updatedAt: 1_700_000_000, messageCount: 4 },
        'agent-alpha:no-time': { messageCount: 2 },
        'agent-alpha:bad-count': { updatedAt: 5, messageCount: 'four' },
        'agent-alpha:negative': { updatedAt: 5, messageCount: -1 },
        'agent-alpha:not-an-object': 7,
      }),
    ).toEqual({
      [KEY]: { updatedAt: 1_700_000_000, messageCount: 4 },
      'agent-alpha:no-time': { updatedAt: 0, messageCount: 2 },
    });
    expect(parseSeenMarkers(null)).toEqual({});
    expect(parseSeenMarkers(['x'])).toEqual({});
  });
});

describe('marking by hand', () => {
  const OTHER = 'agent-alpha:session-2';

  /** Reconcile with a separate selected session, then ask whether the row shows as unread. */
  function view(markers: SeenMarkers, session: Row, onScreenKey: string | null, selectedKey: string | null) {
    const next = reconcileSeenMarkers(markers, [session], onScreenKey, selectedKey);
    return {
      markers: next,
      unread: isSessionUnread(session, next[seenKey(session)], onScreenKey === seenKey(session)),
    };
  }

  it('toggles: mark as unread, then mark as read', () => {
    const seen = step({}, row(), false).markers;
    const marked = markSessionUnread(seen, row(), false);
    expect(step(marked, row(), false).unread).toBe(true);
    expect(marked[KEY]).toEqual({ updatedAt: 1_700_000_000, messageCount: 4, manualUnread: true });

    const cleared = markSessionRead(marked, row());
    expect(step(cleared, row(), false).unread).toBe(false);
    expect(cleared[KEY]).toEqual({ updatedAt: 1_700_000_000, messageCount: 4 });
  });

  it('marks a session with new activity as read without opening it', () => {
    const seen = step({}, row(), false).markers;
    const active = row({ messageCount: 9, updatedAt: 1_700_000_900 });
    expect(step(seen, active, false).unread).toBe(true);
    const cleared = markSessionRead(seen, active);
    expect(step(cleared, active, false).unread).toBe(false);
    expect(cleared[KEY]).toEqual({ updatedAt: 1_700_000_900, messageCount: 9 });
  });

  it('returns the same object when a read session is marked as read', () => {
    const seen = step({}, row(), false).markers;
    expect(markSessionRead(seen, row())).toBe(seen);
  });

  it('shows a marked session as unread even while it is working', () => {
    const marked = markSessionUnread(step({}, row(), false).markers, row(), false);
    expect(step(marked, row({ status: 'running' }), false).unread).toBe(true);
  });

  it('is read again once the session is opened', () => {
    const marked = markSessionUnread(step({}, row(), false).markers, row(), false);
    const opened = step(marked, row(), true);
    expect(opened.unread).toBe(false);
    expect(opened.markers[KEY]).toEqual({ updatedAt: 1_700_000_000, messageCount: 4 });
    expect(step(opened.markers, row(), false).unread).toBe(false);
  });

  it('keeps a mark made on the session in view until the user leaves and comes back', () => {
    const seen = step({}, row(), true).markers;
    const marked = markSessionUnread(seen, row(), true);

    // Still in view: the mark is not undone, and nothing is rewritten.
    let state = view(marked, row(), KEY, KEY);
    expect(state.unread).toBe(true);
    expect(state.markers).toBe(marked);

    // Looking away without leaving (window unfocused, Settings open) changes nothing.
    state = view(state.markers, row(), null, KEY);
    expect(state.unread).toBe(true);
    state = view(state.markers, row(), KEY, KEY);
    expect(state.unread).toBe(true);

    // Another session is selected: still unread, but the hold is over.
    state = view(state.markers, row(), OTHER, OTHER);
    expect(state.unread).toBe(true);
    expect(state.markers[KEY]).toEqual({ updatedAt: 1_700_000_000, messageCount: 4, manualUnread: true });

    // Coming back reads it.
    state = view(state.markers, row(), KEY, KEY);
    expect(state.unread).toBe(false);
    expect(state.markers[KEY].manualUnread).toBeUndefined();
  });

  it('survives being stored and loaded again', () => {
    const seen = step({}, row(), false).markers;
    const marked = markSessionUnread(seen, row(), false);
    const restored = parseSeenMarkers(JSON.parse(JSON.stringify(marked)));
    expect(restored).toEqual(marked);
    // After a restart no session is selected: the session is still unread.
    expect(view(restored, row(), null, null).unread).toBe(true);
  });

  it('keeps the mark of the session in view across a restart, without the hold', () => {
    const marked = markSessionUnread(step({}, row(), true).markers, row(), true);
    const restored = parseSeenMarkers(JSON.parse(JSON.stringify(marked)));
    expect(restored[KEY].heldInView).toBe(true);
    const started = view(restored, row(), null, null);
    expect(started.unread).toBe(true);
    expect(started.markers[KEY].heldInView).toBeUndefined();
    expect(view(started.markers, row(), KEY, KEY).unread).toBe(false);
  });

  it('drops malformed flags when loading', () => {
    const parsed = parseSeenMarkers({
      a: { messageCount: 1, updatedAt: 2, manualUnread: 'yes', heldInView: true },
      b: { messageCount: 1, updatedAt: 2, manualUnread: true, heldInView: 1 },
    });
    expect(parsed).toEqual({
      a: { messageCount: 1, updatedAt: 2 },
      b: { messageCount: 1, updatedAt: 2, manualUnread: true },
    });
  });
});

describe('countUnreadByAgent', () => {
  function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
      id: 'session-1',
      title: 'Demo session',
      preview: '',
      hostId: 'host-local',
      agentId: 'agent-alpha',
      agentName: 'Alpha',
      agentColor: '#6366f1',
      projectName: 'Demo App',
      cwd: '/workspace/demo-app',
      gitBranch: null,
      model: null,
      provider: null,
      status: 'idle',
      pinned: false,
      archived: false,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      messageCount: 2,
      ...overrides,
    };
  }

  it('counts unread sessions per agent and omits agents with zero unread', () => {
    const counts = countUnreadByAgent([
      summary({ id: 's1', agentId: 'agent-alpha', unread: true }),
      summary({ id: 's2', agentId: 'agent-alpha', unread: true }),
      summary({ id: 's3', agentId: 'agent-alpha', unread: false }),
      summary({ id: 's4', agentId: 'agent-beta' }),
      summary({ id: 's5', agentId: 'agent-gamma', hostId: 'host-remote', unread: true }),
    ]);
    expect(counts.get('agent-alpha')).toBe(2);
    expect(counts.has('agent-beta')).toBe(false);
    expect(counts.get('agent-gamma')).toBe(1);
  });

  it('excludes archived sessions unless showArchived is enabled', () => {
    const list = [
      summary({ id: 's1', unread: true, archived: true }),
      summary({ id: 's2', unread: true, status: 'archived' }),
      summary({ id: 's3', unread: true }),
    ];
    expect(countUnreadByAgent(list, { showArchived: false }).get('agent-alpha')).toBe(1);
    expect(countUnreadByAgent(list).get('agent-alpha')).toBe(1);
    expect(countUnreadByAgent(list, { showArchived: true }).get('agent-alpha')).toBe(3);
  });

  it('excludes automated sessions when hideAutomated is enabled and always excludes internal workers', () => {
    const list = [
      summary({ id: 's1', unread: true }),
      summary({ id: 's2', unread: true, source: 'cron' }),
      summary({ id: 's3', unread: true, title: 'Bot chat' }),
      summary({ id: 's4', unread: true, source: 'tool' }),
      summary({ id: 's5', unread: true, source: 'subagent' }),
      summary({ id: 's6', unread: true, source: 'delegate' }),
    ];
    expect(countUnreadByAgent(list, { hideAutomated: true }).get('agent-alpha')).toBe(1);
    expect(countUnreadByAgent(list, { hideAutomated: false }).get('agent-alpha')).toBe(3);
  });

  it('respects hostId scope when provided', () => {
    const list = [
      summary({ id: 's1', hostId: 'host-local', agentId: 'agent-alpha', unread: true }),
      summary({ id: 's2', hostId: 'host-remote', agentId: 'agent-gamma', unread: true }),
    ];
    const local = countUnreadByAgent(list, { hostId: 'host-local' });
    expect(local.get('agent-alpha')).toBe(1);
    expect(local.has('agent-gamma')).toBe(false);

    const all = countUnreadByAgent(list, { hostId: null });
    expect(all.get('agent-alpha')).toBe(1);
    expect(all.get('agent-gamma')).toBe(1);
  });

  it('leaves out sessions a separate Smart Folder holds, but not pins or shared folders', () => {
    const separate = {
      id: 'folder-a', name: 'Checks', titlePrefix: ' [check] ', alsoShowInRegular: false, open: false,
    };
    const shared = { ...separate, id: 'folder-b', name: 'Reports', titlePrefix: 'Report', alsoShowInRegular: true };
    const list = [
      summary({ id: 's1', unread: true, title: '  [Check] Links' }),
      summary({ id: 's2', unread: true, title: '[Check] Pinned', pinned: true }),
      summary({ id: 's3', unread: true, title: 'Report weekly' }),
      summary({ id: 's4', unread: true, title: 'Plain chat' }),
      summary({ id: 's5', unread: true, title: '[Check] Beta', agentId: 'agent-beta' }),
    ];
    const counts = countUnreadByAgent(list, { smartFolders: [separate, shared] });
    expect(counts.get('agent-alpha')).toBe(3);
    expect(counts.has('agent-beta')).toBe(false);
    expect(countUnreadByAgent(list, { smartFolders: [] }).get('agent-alpha')).toBe(4);
    expect(countUnreadByAgent(list).get('agent-beta')).toBe(1);
    // A blank rule is ignored rather than swallowing every session.
    const blank = { ...separate, titlePrefix: '  ' };
    expect(countUnreadByAgent(list, { smartFolders: [blank] }).get('agent-alpha')).toBe(4);
  });
});

describe('formatUnreadCount and agentChipLabel', () => {
  it('caps badge text at 99+', () => {
    expect(formatUnreadCount(1)).toBe('1');
    expect(formatUnreadCount(99)).toBe('99');
    expect(formatUnreadCount(100)).toBe('99+');
    expect(formatUnreadCount(250)).toBe('99+');
  });

  it('builds accessible chip titles and aria-labels for single-host and multi-host layouts', () => {
    expect(agentChipLabel('Alpha', 'Local Host', false, 0)).toEqual({
      title: undefined,
      ariaLabel: undefined,
    });
    expect(agentChipLabel('Alpha', 'Local Host', true, 0)).toEqual({
      title: 'Alpha on Local Host',
      ariaLabel: undefined,
    });
    expect(agentChipLabel('Alpha', 'Local Host', false, 2)).toEqual({
      title: 'Alpha · 2 unread',
      ariaLabel: 'Alpha · 2 unread',
    });
    expect(agentChipLabel('Alpha', 'Local Host', true, 2)).toEqual({
      title: 'Alpha on Local Host · 2 unread',
      ariaLabel: 'Alpha on Local Host · 2 unread',
    });
    expect(agentChipLabel('Alpha', null, true, 3)).toEqual({
      title: 'Alpha · 3 unread',
      ariaLabel: 'Alpha · 3 unread',
    });
  });
});
