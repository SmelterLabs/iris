import { describe, expect, it } from 'vitest';
import type { SeenMarkers, SessionStatus, SessionSummary } from './types';
import {
  forgetSeenMarker,
  isSessionUnread,
  parseSeenMarkers,
  pruneSeenMarkers,
  reconcileSeenMarkers,
  seenKey,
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
