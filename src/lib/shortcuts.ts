/**
 * The single registry of keyboard shortcuts.
 *
 * Every keydown handler in the app asks `matchesShortcut(event, id)` instead of comparing
 * keys itself, and the Keyboard shortcuts section of Settings renders this same list, so
 * the reference cannot drift from what the app does.
 *
 * Plain TypeScript with no Svelte or DOM dependency.
 */

/** One key combination. A modifier left `undefined` is not checked at all. */
export interface KeyChord {
  /** `KeyboardEvent.key`, compared case-insensitively (`'k'`, `'Enter'`, `'ArrowUp'`). */
  key: string;
  /** The platform's primary modifier: Ctrl on Windows and Linux, Cmd (or Ctrl) on macOS. */
  mod?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export const SHORTCUT_AREAS = ['General', 'Sessions sidebar', 'Composer', 'Model picker'] as const;
export type ShortcutArea = (typeof SHORTCUT_AREAS)[number];

/** Where the shortcut is listened for. */
export type ShortcutScope =
  | 'global'
  | 'new-project-dialog'
  | 'settings'
  | 'sidebar-project-header'
  | 'sidebar-agent-chip'
  | 'sidebar-rename'
  | 'composer'
  | 'slash-palette'
  | 'attach-menu'
  | 'mention-palette'
  | 'session-setup'
  | 'model-picker';

interface ShortcutSpec {
  id: string;
  description: string;
  area: ShortcutArea;
  scope: ShortcutScope;
  /** Extra condition shown next to the description, e.g. "while the palette is open". */
  when?: string;
  keys: readonly KeyChord[];
  /**
   * `handler` (default): an Iris keydown handler dispatches on it through
   * `matchesShortcut`. `builtin`: behavior of the text field itself that Iris does not
   * intercept; listed for reference only and not a candidate for rebinding.
   */
  kind?: 'handler' | 'builtin';
}

const SHORTCUT_LIST = [
  // General
  {
    id: 'app.focusSearch',
    description: 'Search chats, messages, settings and actions',
    area: 'General',
    scope: 'global',
    keys: [{ key: 'k', mod: true }],
  },
  {
    id: 'app.toggleSidebar',
    description: 'Hide or show the session sidebar',
    area: 'General',
    scope: 'global',
    keys: [{ key: 'b', mod: true, shift: false, alt: false }],
  },
  {
    id: 'app.newSession',
    description: 'Start a new session',
    area: 'General',
    scope: 'global',
    keys: [{ key: 'n', mod: true }],
  },
  {
    id: 'app.openSettings',
    description: 'Open Settings',
    area: 'General',
    scope: 'global',
    keys: [{ key: ',', mod: true }],
  },
  {
    id: 'app.cycleChatWidth',
    description: 'Step through the chat widths (Narrow, Comfortable, Wide, Full)',
    area: 'General',
    scope: 'global',
    keys: [{ key: 'w', mod: true, shift: true }],
  },
  {
    id: 'app.textSizeIncrease',
    description: 'Make the text larger in the chat or the sidebar',
    area: 'General',
    scope: 'global',
    when: 'the one last pointed at or focused; Ctrl+wheel over it does the same',
    keys: [
      { key: '=', mod: true },
      { key: '+', mod: true },
    ],
  },
  {
    id: 'app.textSizeDecrease',
    description: 'Make the text smaller in the chat or the sidebar',
    area: 'General',
    scope: 'global',
    when: 'the one last pointed at or focused',
    keys: [{ key: '-', mod: true }],
  },
  {
    id: 'app.textSizeReset',
    description: 'Reset the text size of the chat or the sidebar to 100%',
    area: 'General',
    scope: 'global',
    when: 'the one last pointed at or focused',
    keys: [{ key: '0', mod: true }],
  },
  {
    id: 'app.nextApproval',
    description: 'Jump to the next session waiting for approval',
    area: 'General',
    scope: 'global',
    keys: [{ key: 'a', mod: true, shift: true }],
  },
  {
    id: 'app.showSessions',
    description: 'Switch to the Sessions view',
    area: 'General',
    scope: 'global',
    keys: [{ key: '1', mod: true }],
  },
  {
    id: 'app.showCrons',
    description: 'Switch to the Schedules view',
    area: 'General',
    scope: 'global',
    keys: [{ key: '2', mod: true }],
  },
  {
    id: 'app.refresh',
    description: 'Refresh hosts and sessions',
    area: 'General',
    scope: 'global',
    keys: [{ key: 'r', mod: true, shift: false }],
  },
  {
    id: 'app.toggleRightRail',
    description: 'Open or close the workspace rail beside the chat',
    area: 'General',
    scope: 'global',
    keys: [{ key: 'r', mod: true, shift: true, alt: false }],
  },
  {
    id: 'app.splitRightRail',
    description: 'Split or unsplit the workspace rail (up to 2 panes)',
    area: 'General',
    scope: 'global',
    keys: [{ key: '\\', mod: true, shift: false, alt: false }],
  },
  {
    id: 'newProject.close',
    description: 'Close the new project dialog',
    area: 'General',
    scope: 'new-project-dialog',
    when: 'while the dialog is open',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'settings.close',
    description: 'Close Settings',
    area: 'General',
    scope: 'settings',
    when: 'while Settings is open',
    keys: [{ key: 'Escape' }],
  },

  // Sessions sidebar
  {
    id: 'sidebar.moveProjectUp',
    description: 'Move the focused project group up',
    area: 'Sessions sidebar',
    scope: 'sidebar-project-header',
    when: 'grouped by project, with no search',
    keys: [{ key: 'ArrowUp', alt: true, mod: false, shift: false }],
  },
  {
    id: 'sidebar.moveProjectDown',
    description: 'Move the focused project group down',
    area: 'Sessions sidebar',
    scope: 'sidebar-project-header',
    when: 'grouped by project, with no search',
    keys: [{ key: 'ArrowDown', alt: true, mod: false, shift: false }],
  },
  {
    id: 'sidebar.cancelProjectDrag',
    description: 'Cancel dragging a project group',
    area: 'Sessions sidebar',
    scope: 'sidebar-project-header',
    when: 'while dragging',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'sidebar.moveAgentLeft',
    description: 'Move the focused agent chip left',
    area: 'Sessions sidebar',
    scope: 'sidebar-agent-chip',
    when: 'among the chips of its host',
    keys: [{ key: 'ArrowLeft', alt: true, mod: false, shift: false }],
  },
  {
    id: 'sidebar.moveAgentRight',
    description: 'Move the focused agent chip right',
    area: 'Sessions sidebar',
    scope: 'sidebar-agent-chip',
    when: 'among the chips of its host',
    keys: [{ key: 'ArrowRight', alt: true, mod: false, shift: false }],
  },
  {
    id: 'sidebar.cancelAgentDrag',
    description: 'Cancel dragging an agent chip',
    area: 'Sessions sidebar',
    scope: 'sidebar-agent-chip',
    when: 'while dragging',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'sidebar.commitRename',
    description: 'Save the new session title',
    area: 'Sessions sidebar',
    scope: 'sidebar-rename',
    when: 'while renaming a session',
    keys: [{ key: 'Enter' }],
  },
  {
    id: 'sidebar.cancelRename',
    description: 'Cancel renaming a session',
    area: 'Sessions sidebar',
    scope: 'sidebar-rename',
    when: 'while renaming a session',
    keys: [{ key: 'Escape' }],
  },

  // Composer
  {
    id: 'composer.send',
    description: 'Send the message (or steer the running turn)',
    area: 'Composer',
    scope: 'composer',
    keys: [{ key: 'Enter', shift: false }],
  },
  {
    id: 'composer.newline',
    description: 'Insert a new line (in a list item: start the next item)',
    area: 'Composer',
    scope: 'composer',
    keys: [{ key: 'Enter', shift: true }],
    kind: 'builtin',
  },
  {
    id: 'composer.openSlashPalette',
    description: 'Open the skill and command palette',
    area: 'Composer',
    scope: 'composer',
    when: 'as the first character of the message',
    keys: [{ key: '/' }],
    kind: 'builtin',
  },
  {
    id: 'slash.next',
    description: 'Highlight the next palette item',
    area: 'Composer',
    scope: 'slash-palette',
    when: 'while the palette is open',
    keys: [{ key: 'ArrowDown' }],
  },
  {
    id: 'slash.previous',
    description: 'Highlight the previous palette item',
    area: 'Composer',
    scope: 'slash-palette',
    when: 'while the palette is open',
    keys: [{ key: 'ArrowUp' }],
  },
  {
    id: 'slash.complete',
    description: 'Insert the highlighted palette item',
    area: 'Composer',
    scope: 'slash-palette',
    when: 'while the palette is open',
    keys: [{ key: 'Tab' }],
  },
  {
    id: 'slash.accept',
    description: 'Insert the highlighted palette item, or run a fully typed built-in command',
    area: 'Composer',
    scope: 'slash-palette',
    when: 'while the palette is open',
    keys: [{ key: 'Enter', shift: false }],
  },
  {
    id: 'slash.dismiss',
    description: 'Close the palette and clear the typed command',
    area: 'Composer',
    scope: 'slash-palette',
    when: 'while the palette is open',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'composer.openAttachMenu',
    description: 'Open the attach menu',
    area: 'Composer',
    scope: 'global',
    when: 'while a session is open',
    keys: [{ key: 'u', mod: true, shift: false, alt: false }],
  },
  {
    id: 'composer.screenshot',
    description: 'Take a screenshot and attach it',
    area: 'Composer',
    scope: 'global',
    when: 'while a session is open',
    keys: [{ key: 's', mod: true, shift: true, alt: false }],
  },
  {
    id: 'composer.pasteAttachment',
    description: 'Attach copied files, a copied picture or long text from the clipboard',
    area: 'Composer',
    scope: 'composer',
    keys: [{ key: 'v', mod: true }],
    kind: 'builtin',
  },
  {
    id: 'composer.openMentionPalette',
    description: 'Reference a file or folder of the project',
    area: 'Composer',
    scope: 'composer',
    when: 'in a session with a project folder',
    keys: [{ key: '@' }],
    kind: 'builtin',
  },
  {
    id: 'attachMenu.next',
    description: 'Move to the next menu entry',
    area: 'Composer',
    scope: 'attach-menu',
    when: 'while the attach menu is open',
    keys: [{ key: 'ArrowDown' }],
  },
  {
    id: 'attachMenu.previous',
    description: 'Move to the previous menu entry',
    area: 'Composer',
    scope: 'attach-menu',
    when: 'while the attach menu is open',
    keys: [{ key: 'ArrowUp' }],
  },
  {
    id: 'attachMenu.close',
    description: 'Close the attach menu',
    area: 'Composer',
    scope: 'attach-menu',
    when: 'while the attach menu is open',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'mention.next',
    description: 'Highlight the next project file',
    area: 'Composer',
    scope: 'mention-palette',
    when: 'while the file list is open',
    keys: [{ key: 'ArrowDown' }],
  },
  {
    id: 'mention.previous',
    description: 'Highlight the previous project file',
    area: 'Composer',
    scope: 'mention-palette',
    when: 'while the file list is open',
    keys: [{ key: 'ArrowUp' }],
  },
  {
    id: 'mention.complete',
    description: 'Insert the highlighted project file',
    area: 'Composer',
    scope: 'mention-palette',
    when: 'while the file list is open',
    keys: [{ key: 'Tab' }],
  },
  {
    id: 'mention.accept',
    description: 'Insert the highlighted project file',
    area: 'Composer',
    scope: 'mention-palette',
    when: 'while the file list is open',
    keys: [{ key: 'Enter', shift: false }],
  },
  {
    id: 'mention.dismiss',
    description: 'Close the file list and keep what was typed',
    area: 'Composer',
    scope: 'mention-palette',
    when: 'while the file list is open',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'sessionSetup.close',
    description: 'Close the agent or folder chooser',
    area: 'Composer',
    scope: 'session-setup',
    when: 'while the chooser is open',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'sessionSetup.next',
    description: 'Move to the next row of the agent or folder chooser',
    area: 'Composer',
    scope: 'session-setup',
    when: 'while the chooser is open',
    keys: [{ key: 'ArrowDown' }],
  },
  {
    id: 'sessionSetup.previous',
    description: 'Move to the previous row of the agent or folder chooser',
    area: 'Composer',
    scope: 'session-setup',
    when: 'while the chooser is open',
    keys: [{ key: 'ArrowUp' }],
  },

  // Model picker
  {
    id: 'modelPicker.close',
    description: 'Close the model picker',
    area: 'Model picker',
    scope: 'model-picker',
    keys: [{ key: 'Escape' }],
  },
  {
    id: 'modelPicker.next',
    description: 'Move to the next row',
    area: 'Model picker',
    scope: 'model-picker',
    keys: [{ key: 'ArrowDown' }],
  },
  {
    id: 'modelPicker.previous',
    description: 'Move to the previous row',
    area: 'Model picker',
    scope: 'model-picker',
    keys: [{ key: 'ArrowUp' }],
  },
  {
    id: 'modelPicker.levelNext',
    description: 'Move to the effort levels of the focused model, then to the next level',
    area: 'Model picker',
    scope: 'model-picker',
    keys: [{ key: 'ArrowRight' }],
  },
  {
    id: 'modelPicker.levelPrevious',
    description: 'Move to the previous effort level, then back to the model',
    area: 'Model picker',
    scope: 'model-picker',
    keys: [{ key: 'ArrowLeft' }],
  },
  {
    id: 'modelPicker.pickFirst',
    description: 'Pick the first match',
    area: 'Model picker',
    scope: 'model-picker',
    when: 'while searching',
    keys: [{ key: 'Enter' }],
  },
] as const satisfies readonly ShortcutSpec[];

export type ShortcutId = (typeof SHORTCUT_LIST)[number]['id'];

export interface ShortcutDefinition extends Omit<ShortcutSpec, 'id' | 'kind'> {
  id: ShortcutId;
  kind: 'handler' | 'builtin';
}

/** Every shortcut, in display order. */
export const SHORTCUTS: readonly ShortcutDefinition[] = SHORTCUT_LIST.map(
  (spec: ShortcutSpec) => ({ ...spec, kind: spec.kind ?? 'handler' }) as ShortcutDefinition,
);

const BY_ID = new Map<ShortcutId, ShortcutDefinition>(SHORTCUTS.map((s) => [s.id, s]));

/**
 * Per-user key overrides, keyed by shortcut id. Nothing sets these yet: rebinding is not
 * offered. Handlers and labels both go through `shortcutKeys`, so loading a saved map
 * here is all it takes for an override to apply everywhere.
 */
export type ShortcutOverrides = Partial<Record<ShortcutId, readonly KeyChord[]>>;

let activeOverrides: ShortcutOverrides = {};

export function setShortcutOverrides(overrides: ShortcutOverrides | null | undefined): void {
  activeOverrides = overrides ?? {};
}

export function getShortcut(id: ShortcutId): ShortcutDefinition {
  const def = BY_ID.get(id);
  if (!def) throw new Error(`Unknown shortcut: ${id}`);
  return def;
}

/** The keys in effect for a shortcut: the user's override if any, else the default. */
export function shortcutKeys(id: ShortcutId): readonly KeyChord[] {
  const def = getShortcut(id);
  if (def.kind === 'builtin') return def.keys;
  return activeOverrides[id] ?? def.keys;
}

export type KeyEventLike = Pick<
  KeyboardEvent,
  'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'
>;

export function matchesChord(e: KeyEventLike, chord: KeyChord): boolean {
  if (e.key.toLowerCase() !== chord.key.toLowerCase()) return false;
  if (chord.mod !== undefined && (e.ctrlKey || e.metaKey) !== chord.mod) return false;
  if (chord.shift !== undefined && e.shiftKey !== chord.shift) return false;
  if (chord.alt !== undefined && e.altKey !== chord.alt) return false;
  return true;
}

/** True when the event is one of the key combinations in effect for the shortcut. */
export function matchesShortcut(e: KeyEventLike, id: ShortcutId): boolean {
  return shortcutKeys(id).some((chord) => matchesChord(e, chord));
}

export type ShortcutPlatform = 'mac' | 'other';

/** Classify a platform string such as `navigator.platform` or `userAgentData.platform`. */
export function platformFromString(raw: string | null | undefined): ShortcutPlatform {
  return /mac|iphone|ipad|ipod/i.test(raw ?? '') ? 'mac' : 'other';
}

export function detectPlatform(): ShortcutPlatform {
  if (typeof navigator === 'undefined') return 'other';
  const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  return platformFromString(uaData?.platform || navigator.platform || navigator.userAgent);
}

const KEY_LABELS: Record<string, string> = {
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  escape: 'Esc',
  ' ': 'Space',
};

/** The key caps of one chord, modifiers first: `['Ctrl', 'Shift', 'A']`. */
export function chordParts(chord: KeyChord, platform: ShortcutPlatform): string[] {
  const parts: string[] = [];
  if (chord.mod) parts.push(platform === 'mac' ? 'Cmd' : 'Ctrl');
  if (chord.alt) parts.push(platform === 'mac' ? 'Option' : 'Alt');
  if (chord.shift) parts.push('Shift');
  const named = KEY_LABELS[chord.key.toLowerCase()];
  parts.push(named ?? (chord.key.length === 1 ? chord.key.toUpperCase() : chord.key));
  return parts;
}

export function formatChord(chord: KeyChord, platform: ShortcutPlatform): string {
  return chordParts(chord, platform).join('+');
}

/** Label for a shortcut's keys in effect, e.g. `Ctrl+N`; alternatives are joined by " / ". */
export function shortcutLabel(id: ShortcutId, platform: ShortcutPlatform = detectPlatform()): string {
  return shortcutKeys(id)
    .map((chord) => formatChord(chord, platform))
    .join(' / ');
}

export interface ShortcutRow {
  id: ShortcutId;
  description: string;
  when: string | null;
  /** One entry per alternative key combination, each a list of key caps. */
  keys: string[][];
  label: string;
}

export interface ShortcutGroup {
  area: ShortcutArea;
  rows: ShortcutRow[];
}

/**
 * The reference shown in Settings: shortcuts grouped by area in registry order, narrowed
 * to those whose description, condition, area or key label contains every word of `query`.
 * Areas with no match are left out.
 */
export function buildShortcutGroups(query: string, platform: ShortcutPlatform): ShortcutGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const groups: ShortcutGroup[] = [];
  for (const area of SHORTCUT_AREAS) {
    const rows: ShortcutRow[] = [];
    for (const def of SHORTCUTS) {
      if (def.area !== area) continue;
      const chords = shortcutKeys(def.id);
      const label = chords.map((c) => formatChord(c, platform)).join(' / ');
      const haystack = `${def.description} ${def.when ?? ''} ${area} ${label}`.toLowerCase();
      if (!words.every((w) => haystack.includes(w))) continue;
      rows.push({
        id: def.id,
        description: def.description,
        when: def.when ?? null,
        keys: chords.map((c) => chordParts(c, platform)),
        label,
      });
    }
    if (rows.length > 0) groups.push({ area, rows });
  }
  return groups;
}
