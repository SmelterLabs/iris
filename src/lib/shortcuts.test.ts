import { afterEach, describe, expect, it } from 'vitest';
import {
  SHORTCUTS,
  SHORTCUT_AREAS,
  buildShortcutGroups,
  formatChord,
  matchesChord,
  matchesShortcut,
  platformFromString,
  setShortcutOverrides,
  shortcutKeys,
  shortcutLabel,
  type KeyEventLike,
} from './shortcuts';

function key(k: string, mods: Partial<Omit<KeyEventLike, 'key'>> = {}): KeyEventLike {
  return { key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods };
}

afterEach(() => setShortcutOverrides(null));

describe('registry', () => {
  it('has unique ids, a known area and at least one key for every shortcut', () => {
    const ids = SHORTCUTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of SHORTCUTS) {
      expect(SHORTCUT_AREAS).toContain(s.area);
      expect(s.keys.length).toBeGreaterThan(0);
      expect(s.description.trim()).not.toBe('');
    }
  });

  it('never gives two handler shortcuts in one scope the same keys', () => {
    const seen = new Map<string, string>();
    for (const s of SHORTCUTS) {
      for (const chord of s.keys) {
        const sig = `${s.scope}|${formatChord(chord, 'other')}|${chord.shift ?? '-'}`;
        expect(seen.get(sig), `${s.id} clashes with ${seen.get(sig)}`).toBeUndefined();
        seen.set(sig, s.id);
      }
    }
  });
});

describe('new session shortcuts', () => {
  it('starts a session with the plain shortcut and opens the dialog with Shift', () => {
    const plain = key('n', { ctrlKey: true });
    const shifted = key('N', { ctrlKey: true, shiftKey: true });
    expect(matchesShortcut(plain, 'app.newSession')).toBe(true);
    expect(matchesShortcut(plain, 'app.newSessionWithOptions')).toBe(false);
    expect(matchesShortcut(shifted, 'app.newSessionWithOptions')).toBe(true);
    expect(matchesShortcut(shifted, 'app.newSession')).toBe(false);
    expect(shortcutLabel('app.newSessionWithOptions', 'other')).toBe('Ctrl+Shift+N');
  });

  it('lists both in the shortcuts reference', () => {
    const ids = buildShortcutGroups('new session', 'other').flatMap((g) => g.rows.map((r) => r.id));
    expect(ids).toContain('app.newSession');
    expect(ids).toContain('app.newSessionWithOptions');
  });
});

describe('matching', () => {
  it('treats Ctrl and Cmd as the primary modifier', () => {
    expect(matchesShortcut(key('k', { ctrlKey: true }), 'app.focusSearch')).toBe(true);
    expect(matchesShortcut(key('k', { metaKey: true }), 'app.focusSearch')).toBe(true);
    expect(matchesShortcut(key('k'), 'app.focusSearch')).toBe(false);
  });

  it('compares keys case-insensitively, so Shift or Caps Lock does not break a shortcut', () => {
    expect(matchesShortcut(key('N', { ctrlKey: true }), 'app.newSession')).toBe(true);
    expect(matchesShortcut(key('A', { ctrlKey: true, shiftKey: true }), 'app.nextApproval')).toBe(true);
  });

  it('requires Shift where the shortcut asks for it', () => {
    expect(matchesShortcut(key('a', { ctrlKey: true }), 'app.nextApproval')).toBe(false);
  });

  it('sends on Enter but not on Shift+Enter', () => {
    expect(matchesShortcut(key('Enter'), 'composer.send')).toBe(true);
    expect(matchesShortcut(key('Enter', { ctrlKey: true }), 'composer.send')).toBe(true);
    expect(matchesShortcut(key('Enter', { shiftKey: true }), 'composer.send')).toBe(false);
    expect(matchesShortcut(key('Enter', { shiftKey: true }), 'slash.accept')).toBe(false);
  });

  it('moves a project only on Alt+Arrow with no other modifier', () => {
    expect(matchesShortcut(key('ArrowUp', { altKey: true }), 'sidebar.moveProjectUp')).toBe(true);
    expect(matchesShortcut(key('ArrowDown', { altKey: true }), 'sidebar.moveProjectDown')).toBe(true);
    expect(matchesShortcut(key('ArrowUp'), 'sidebar.moveProjectUp')).toBe(false);
    for (const extra of ['ctrlKey', 'metaKey', 'shiftKey'] as const) {
      expect(
        matchesShortcut(key('ArrowUp', { altKey: true, [extra]: true }), 'sidebar.moveProjectUp'),
      ).toBe(false);
    }
  });

  it('ignores modifiers a chord does not mention', () => {
    expect(matchesChord(key('Escape', { shiftKey: true, altKey: true }), { key: 'Escape' })).toBe(true);
    expect(matchesShortcut(key('Tab'), 'slash.complete')).toBe(true);
    expect(matchesShortcut(key('ArrowDown'), 'modelPicker.next')).toBe(true);
  });
});

describe('labels', () => {
  it('uses Ctrl and Alt on Windows and Linux, Cmd and Option on macOS', () => {
    expect(shortcutLabel('app.newSession', 'other')).toBe('Ctrl+N');
    expect(shortcutLabel('app.newSession', 'mac')).toBe('Cmd+N');
    expect(shortcutLabel('app.nextApproval', 'other')).toBe('Ctrl+Shift+A');
    expect(shortcutLabel('app.openSettings', 'mac')).toBe('Cmd+,');
    expect(shortcutLabel('sidebar.moveProjectUp', 'other')).toBe('Alt+Up');
    expect(shortcutLabel('sidebar.moveProjectUp', 'mac')).toBe('Option+Up');
    expect(shortcutLabel('composer.newline', 'other')).toBe('Shift+Enter');
    expect(shortcutLabel('modelPicker.close', 'other')).toBe('Esc');
  });

  it('classifies platform strings', () => {
    expect(platformFromString('MacIntel')).toBe('mac');
    expect(platformFromString('macOS')).toBe('mac');
    expect(platformFromString('Win32')).toBe('other');
    expect(platformFromString('Linux x86_64')).toBe('other');
    expect(platformFromString(undefined)).toBe('other');
  });
});

describe('reference list', () => {
  it('lists every shortcut once, grouped by area in registry order', () => {
    const groups = buildShortcutGroups('', 'other');
    expect(groups.map((g) => g.area)).toEqual([...SHORTCUT_AREAS]);
    expect(groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(SHORTCUTS.map((s) => s.id));
  });

  it('searches descriptions, areas and key labels, and drops empty areas', () => {
    expect(buildShortcutGroups('approval', 'other').flatMap((g) => g.rows.map((r) => r.id))).toEqual([
      'app.nextApproval',
    ]);
    expect(buildShortcutGroups('ctrl+n', 'other')[0].rows[0].id).toBe('app.newSession');
    expect(buildShortcutGroups('cmd+n', 'other')).toEqual([]);
    expect(buildShortcutGroups('cmd+n', 'mac')[0].rows[0].id).toBe('app.newSession');
    expect(buildShortcutGroups('model picker', 'other').map((g) => g.area)).toEqual(['Model picker']);
    expect(buildShortcutGroups('project  move', 'other').map((g) => g.area)).toEqual([
      'Sessions sidebar',
    ]);
  });
});

describe('overrides', () => {
  it('applies an override to both matching and labels', () => {
    setShortcutOverrides({ 'app.newSession': [{ key: 't', mod: true }] });
    expect(matchesShortcut(key('t', { ctrlKey: true }), 'app.newSession')).toBe(true);
    expect(matchesShortcut(key('n', { ctrlKey: true }), 'app.newSession')).toBe(false);
    expect(shortcutLabel('app.newSession', 'other')).toBe('Ctrl+T');
    expect(buildShortcutGroups('ctrl+t', 'other')[0].rows[0].id).toBe('app.newSession');
  });

  it('does not rebind text-field behavior Iris does not handle', () => {
    setShortcutOverrides({ 'composer.newline': [{ key: 'j', mod: true }] });
    expect(shortcutKeys('composer.newline')).toEqual([{ key: 'Enter', shift: true }]);
  });
});
