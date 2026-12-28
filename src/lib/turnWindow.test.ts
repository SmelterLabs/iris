import { describe, expect, it } from 'vitest';
import type { Turn } from './transcript';
import {
  CHUNK_MAX_TURNS,
  INITIAL_MAX_TURNS,
  INITIAL_MIN_TURNS,
  PROGRESSIVE_MIN_TURNS,
  SHORT_CHAT_MAX_TURNS,
  anchoredScrollTop,
  findWindowStartIndex,
  initialWindowStart,
  isFindInPageKey,
  nextWindowStart,
  transcriptKeyFlushAction,
  turnRenderWeight,
} from './turnWindow';

function makeTurn(index: number, replyChars: number, userChars = 60): Turn {
  return {
    id: `t-${index}`,
    live: false,
    ephemeral: false,
    outcome: 'completed',
    needsInput: null,
    startedAtMs: null,
    blocks: [
      {
        kind: 'user',
        id: `u-${index}`,
        text: 'u'.repeat(userChars),
        matchText: 'u'.repeat(userChars),
        atMs: null,
        steer: false,
        images: [],
        pictures: [],
        files: [],
      },
      {
        kind: 'reply',
        id: `r-${index}`,
        text: 'r'.repeat(replyChars),
        roleLabel: null,
        atMs: null,
        images: [],
        tokenCount: null,
      },
    ],
  };
}

describe('turnWindow', () => {
  it('bypasses progressive windowing for short chats (<= 6 turns or <= 20 short turns)', () => {
    const tiny = Array.from({ length: PROGRESSIVE_MIN_TURNS }, (_, i) => makeTurn(i, 6000));
    expect(initialWindowStart(tiny)).toBe(0);

    const short20 = Array.from({ length: SHORT_CHAT_MAX_TURNS }, (_, i) => makeTurn(i, 400));
    expect(initialWindowStart(short20)).toBe(0);
  });

  it('windows dense long-reply chats to only the newest turns on frame 1', () => {
    const dense100 = Array.from({ length: 100 }, (_, i) => makeTurn(i, 3000));
    const start = initialWindowStart(dense100);
    expect(dense100.length - start).toBe(INITIAL_MIN_TURNS);

    // Busy 10-turn chat with heavy multi-reply weight also activates progressive mounting.
    const busy10 = Array.from({ length: 10 }, (_, i) => makeTurn(i, 8000));
    const busyStart = initialWindowStart(busy10);
    expect(busyStart).toBeGreaterThan(0);
    expect(busy10.length - busyStart).toBe(INITIAL_MIN_TURNS);
  });

  it('includes more turns on frame 1 when the newest turns are very short', () => {
    const turns = Array.from({ length: 60 }, (_, i) => makeTurn(i, i >= 55 ? 40 : 3000));
    const start = initialWindowStart(turns);
    // 5 tiny tail turns are not enough to fill the viewport, so it walks further back.
    expect(turns.length - start).toBeGreaterThan(5);
    expect(turns.length - start).toBeLessThanOrEqual(INITIAL_MAX_TURNS);
  });

  it('caps the initial window at INITIAL_MAX_TURNS for long chats of 1-line messages', () => {
    const manyShort = Array.from({ length: 80 }, (_, i) => makeTurn(i, 50, 20));
    const start = initialWindowStart(manyShort);
    expect(manyShort.length - start).toBe(INITIAL_MAX_TURNS);
  });

  it('steps backwards in bounded chunks until reaching index 0', () => {
    const dense100 = Array.from({ length: 100 }, (_, i) => makeTurn(i, 3000));
    let start = initialWindowStart(dense100);
    const steps: number[] = [];
    while (start > 0) {
      const next = nextWindowStart(dense100, start);
      expect(next).toBeLessThan(start);
      steps.push(start - next);
      start = next;
    }
    expect(start).toBe(0);
    expect(steps.length).toBeGreaterThan(5);
    expect(Math.max(...steps)).toBeLessThanOrEqual(CHUNK_MAX_TURNS);
  });

  it('anchors start index by turn ID and falls back to 0 when absent', () => {
    const turns = Array.from({ length: 10 }, (_, i) => makeTurn(i, 500));
    expect(findWindowStartIndex(turns, null)).toBe(0);
    expect(findWindowStartIndex(turns, 't-7')).toBe(7);
    expect(findWindowStartIndex(turns, 'missing')).toBe(0);
  });

  it('computes pixel-pinned scrollTop for pinned-at-bottom, near-bottom, scrolled-up, and non-overflowing states', () => {
    // Pinned at exact bottom: snaps cleanly to afterScrollHeight (no sub-pixel drift).
    expect(
      anchoredScrollTop({ scrollHeight: 3000, scrollTop: 2100, clientHeight: 900 }, 7200, true),
    ).toBe(7200);

    // Pinned within follow gap (40px above bottom): preserves exact offset.
    expect(
      anchoredScrollTop({ scrollHeight: 3000, scrollTop: 2060, clientHeight: 900 }, 7200, true),
    ).toBe(6260);

    // User scrolled up mid-chat: preserves exact offset.
    expect(
      anchoredScrollTop({ scrollHeight: 3000, scrollTop: 500, clientHeight: 900 }, 7200, false),
    ).toBe(4700);

    // Not overflowing before prepend, pinned to bottom: snaps to bottom once overflowing.
    expect(
      anchoredScrollTop({ scrollHeight: 900, scrollTop: 0, clientHeight: 900 }, 4000, true),
    ).toBe(4000);

    // No height growth (e.g. jsdom): no adjustment.
    expect(
      anchoredScrollTop({ scrollHeight: 0, scrollTop: 0, clientHeight: 0 }, 0, true),
    ).toBeNull();
  });

  it('detects Ctrl/Cmd+F, Ctrl/Cmd+G, and F3 without matching Alt modifiers or plain keys', () => {
    expect(isFindInPageKey({ key: 'f', ctrlKey: true, metaKey: false, altKey: false })).toBe(true);
    expect(isFindInPageKey({ key: 'F', ctrlKey: false, metaKey: true, altKey: false })).toBe(true);
    expect(isFindInPageKey({ key: 'g', ctrlKey: true, metaKey: false, altKey: false })).toBe(true);
    expect(isFindInPageKey({ key: 'G', ctrlKey: false, metaKey: true, altKey: false })).toBe(true);
    expect(isFindInPageKey({ key: 'F3', ctrlKey: false, metaKey: false, altKey: false })).toBe(true);
    expect(isFindInPageKey({ key: 'f', ctrlKey: true, metaKey: false, altKey: true })).toBe(false);
    expect(isFindInPageKey({ key: 'g', ctrlKey: true, metaKey: false, altKey: true })).toBe(false);
    expect(isFindInPageKey({ key: 'f', ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
    expect(isFindInPageKey({ key: 'g', ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
  });

  it('maps navigation and selection keys to flush/chunk actions while respecting editable and modal focus', () => {
    const bare = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
    const idle = { inEditable: false, inTranscript: false, hasModal: false };
    // Find-in-page always flushes, even from editable fields or modals.
    expect(transcriptKeyFlushAction({ ...bare, key: 'f', ctrlKey: true }, { inEditable: true, inTranscript: false, hasModal: true })).toBe('flush');
    expect(transcriptKeyFlushAction({ ...bare, key: 'g', metaKey: true }, { inEditable: true, inTranscript: false, hasModal: false })).toBe('flush');
    // Home and Cmd+ArrowUp flush outside editable/modal focus.
    expect(transcriptKeyFlushAction({ ...bare, key: 'Home' }, idle)).toBe('flush');
    expect(transcriptKeyFlushAction({ ...bare, key: 'Home', ctrlKey: true }, idle)).toBe('flush');
    expect(transcriptKeyFlushAction({ ...bare, key: 'ArrowUp', metaKey: true }, idle)).toBe('flush');
    expect(transcriptKeyFlushAction({ ...bare, key: 'Home' }, { ...idle, inEditable: true })).toBeNull();
    expect(transcriptKeyFlushAction({ ...bare, key: 'Home' }, { ...idle, hasModal: true })).toBeNull();
    // Ctrl/Cmd+A flushes only when focus is inside the transcript.
    expect(transcriptKeyFlushAction({ ...bare, key: 'a', ctrlKey: true }, { ...idle, inTranscript: true })).toBe('flush');
    expect(transcriptKeyFlushAction({ ...bare, key: 'a', ctrlKey: true }, idle)).toBeNull();
    expect(transcriptKeyFlushAction({ ...bare, key: 'a', ctrlKey: true }, { inEditable: true, inTranscript: true, hasModal: false })).toBeNull();
    // PageUp mounts a chunk outside editable/modal focus.
    expect(transcriptKeyFlushAction({ ...bare, key: 'PageUp' }, idle)).toBe('chunk');
    expect(transcriptKeyFlushAction({ ...bare, key: 'PageUp' }, { ...idle, inEditable: true })).toBeNull();
    expect(transcriptKeyFlushAction({ ...bare, key: 'PageUp', ctrlKey: true }, idle)).toBeNull();
  });

  it('weights replies, user bubbles, and activity blocks sensibly', () => {
    const heavy = makeTurn(0, 4000, 100);
    const light = makeTurn(1, 100, 100);
    expect(turnRenderWeight(heavy)).toBeGreaterThan(turnRenderWeight(light) * 5);
  });
});
