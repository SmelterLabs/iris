// @vitest-environment jsdom
/**
 * The Terminal tab of the right rail: when shells start and end (first open, +, closing a
 * sub-tab, closing the rail), how output and typing are routed, and Send selection to chat.
 * The terminal library and the backend are replaced by stand-ins.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RightRailContext } from '../rightRailTabs';
import type { SessionSummary } from '../types';

interface Listener<T> {
  (payload: T): void;
}

const backend = vi.hoisted(() => ({
  available: true,
  nextId: 1,
  spawns: [] as Array<{ cwd: string | null; cols: number; rows: number }>,
  spawnFailure: null as string | null,
  /** When set, spawn calls wait here until the test resolves them. */
  held: null as Array<() => void> | null,
  writes: [] as Array<{ id: string; data: string }>,
  resizes: [] as Array<{ id: string; cols: number; rows: number }>,
  kills: [] as string[],
  onData: null as Listener<{ id: string; data: string }> | null,
  onExit: null as Listener<{ id: string; exitCode: number | null }> | null,
  unlistened: 0,
}));

vi.mock('../terminalIpc', () => ({
  terminalAvailable: () => backend.available,
  terminalSpawn: async (request: { cwd: string | null; cols: number; rows: number }) => {
    backend.spawns.push(request);
    if (backend.spawnFailure) throw backend.spawnFailure;
    const id = `term-${backend.nextId++}`;
    if (backend.held) await new Promise<void>((resolve) => backend.held!.push(resolve));
    return { id, cwd: request.cwd ?? '/home/demo', shell: 'demo-shell', conpty: false };
  },
  terminalWrite: async (id: string, data: string) => {
    backend.writes.push({ id, data });
  },
  terminalResize: async (id: string, cols: number, rows: number) => {
    backend.resizes.push({ id, cols, rows });
  },
  terminalKill: async (id: string) => {
    backend.kills.push(id);
  },
  onTerminalData: async (handler: Listener<{ id: string; data: string }>) => {
    backend.onData = handler;
    return () => {
      backend.unlistened += 1;
    };
  },
  onTerminalExit: async (handler: Listener<{ id: string; exitCode: number | null }>) => {
    backend.onExit = handler;
    return () => {
      backend.unlistened += 1;
    };
  },
}));

const xterm = vi.hoisted(() => {
  class FakeTerminal {
    static instances: FakeTerminal[] = [];
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    optionWrites: Record<string, number> = {};
    written: string[] = [];
    selection = '';
    cleared = 0;
    disposed = false;
    opened: HTMLElement | null = null;
    private dataHandlers: Array<(data: string) => void> = [];
    private resizeHandlers: Array<(size: { cols: number; rows: number }) => void> = [];
    private selectionHandlers: Array<() => void> = [];
    constructor(options: Record<string, unknown>) {
      const backing: Record<string, unknown> = { ...options };
      const writes = this.optionWrites;
      this.options = new Proxy(backing, {
        set(target, prop, value) {
          if (typeof prop === 'string') writes[prop] = (writes[prop] ?? 0) + 1;
          target[prop as string] = value;
          return true;
        },
      });
      FakeTerminal.instances.push(this);
    }
    loadAddon() {}
    open(node: HTMLElement) {
      this.opened = node;
    }
    keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
    pasted: string[] = [];
    focused = 0;
    /** What the shell asked for; a shell with bracketed paste takes several lines as one. */
    modes = { bracketedPasteMode: false };
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.keyHandler = handler;
    }
    /** As the terminal library does: pasted text reaches the shell as input. */
    paste(text: string) {
      this.pasted.push(text);
      for (const handler of this.dataHandlers) handler(text);
    }
    onData(handler: (data: string) => void) {
      this.dataHandlers.push(handler);
    }
    onResize(handler: (size: { cols: number; rows: number }) => void) {
      this.resizeHandlers.push(handler);
    }
    onSelectionChange(handler: () => void) {
      this.selectionHandlers.push(handler);
    }
    write(data: string) {
      this.written.push(data);
    }
    focus() {
      this.focused += 1;
    }
    clear() {
      this.cleared += 1;
    }
    hasSelection() {
      return this.selection.length > 0;
    }
    getSelection() {
      return this.selection;
    }
    clearSelection() {
      this.select('');
    }
    dispose() {
      this.disposed = true;
    }
    // Test controls.
    type(data: string) {
      for (const handler of this.dataHandlers) handler(data);
    }
    resizeTo(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      for (const handler of this.resizeHandlers) handler({ cols, rows });
    }
    select(text: string) {
      this.selection = text;
      for (const handler of this.selectionHandlers) handler();
    }
  }
  return { FakeTerminal, loads: 0 };
});

vi.mock('@xterm/xterm', () => {
  xterm.loads += 1;
  return { Terminal: xterm.FakeTerminal };
});
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

const clipboardText = vi.hoisted(() => ({ value: '', fails: false }));
vi.mock('../contextMenus/clipboard', () => ({
  readClipboardText: async () => {
    if (clipboardText.fails) throw new Error('clipboard unavailable');
    return clipboardText.value;
  },
}));

import { confirmDialogState, settleConfirmDialog } from '../confirmDialog.svelte';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuItemById, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import { railRequests } from '../railRequests.svelte';
import { TERMINAL_THEME_TOKENS, type TerminalTheme } from '../terminal';
import TerminalTab from './TerminalTab.svelte';

async function readThemeCss(relativePath: string): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
    readFileSync: (path: URL, encoding: 'utf8') => string;
  };
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    title: 'Demo session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    messageCount: 0,
    ...overrides,
  } as SessionSummary;
}

let mounted: Record<string, unknown> | null = null;
let inserted: string[] = [];
let copied: string[] = [];

/** Let the tab's start-up (imports, listeners) and any pending backend answer finish. */
async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

async function render(context: Partial<RightRailContext> = {}) {
  const props = $state({
    active: true,
    context: {
      session: session(),
      sessionIsLocal: true,
      insertIntoComposer: (text: string) => {
        inserted.push(text);
      },
      ...context,
    } as RightRailContext,
  });
  mounted = mount(TerminalTab, { target: document.body, props });
  await settle();
  return props;
}

const terminals = () => xterm.FakeTerminal.instances;
const subtabs = () => [...document.querySelectorAll<HTMLElement>('[data-terminal-subtab]')];
const subtabNames = () =>
  subtabs().map((tab) => tab.querySelector('[role="tab"]')?.textContent?.trim() ?? '');
const button = (selector: string) => {
  const el = document.querySelector<HTMLButtonElement>(selector);
  if (!el) throw new Error(`No ${selector}.`);
  return el;
};
async function click(selector: string) {
  button(selector).click();
  await settle();
}

beforeEach(() => {
  backend.available = true;
  backend.nextId = 1;
  backend.spawns = [];
  backend.spawnFailure = null;
  backend.held = null;
  backend.writes = [];
  backend.resizes = [];
  backend.kills = [];
  backend.onData = null;
  backend.onExit = null;
  backend.unlistened = 0;
  xterm.FakeTerminal.instances = [];
  inserted = [];
  clipboardText.value = '';
  clipboardText.fails = false;
  copied = [];
  railRequests.clear();
  _resetContextMenuForTest({ desktop: true });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
});

afterEach(() => {
  settleConfirmDialog(false);
  if (mounted) unmount(mounted);
  mounted = null;
  _resetContextMenuForTest();
  document.body.innerHTML = '';
});

describe('TerminalTab sub-tab lifecycle', () => {
  it("opens one shell in the session's folder the first time the tab is shown", async () => {
    await render();
    expect(backend.spawns).toEqual([{ cwd: '/workspace/demo-app', cols: 80, rows: 24 }]);
    expect(subtabNames()).toEqual(['demo-app']);
    expect(subtabs()[0].dataset.state).toBe('running');
    expect(terminals()).toHaveLength(1);
    expect(terminals()[0].opened).not.toBeNull();
  });

  it('listens for output before the first shell starts', async () => {
    backend.held = [];
    await render();
    expect(backend.spawns).toHaveLength(1);
    expect(backend.onData).not.toBeNull();
    expect(backend.onExit).not.toBeNull();
  });

  it('opens the terminal once its font is there, and also when the font cannot be loaded', async () => {
    const asked: string[] = [];
    let finish = () => {};
    const loading = new Promise<void>((_, reject) => (finish = () => reject(new Error('no font'))));
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { load: (font: string) => (asked.push(font), loading) },
    });
    document.documentElement.style.setProperty('--font-mono', '"Demo Mono", monospace');
    try {
      await render();
      expect(asked).toContain('13px "Demo Mono", monospace');
      expect(terminals()).toEqual([]);
      finish();
      await settle();
      expect(terminals()).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(document, 'fonts');
      document.documentElement.style.removeProperty('--font-mono');
    }
  });

  it('starts nothing where the terminal does not exist', async () => {
    backend.available = false;
    await render();
    expect(backend.spawns).toEqual([]);
    expect(terminals()).toEqual([]);
    expect(document.querySelector('[data-terminal-state="unavailable"]')?.textContent).toContain(
      'desktop app only',
    );
  });

  it('opens another shell with +, in the folder of the session now open', async () => {
    const props = await render();
    props.context = { ...props.context, session: session({ id: 'session-2', cwd: '/workspace/docs-site' }) };
    flushSync();
    await click('[data-terminal-new]');

    expect(backend.spawns.map((spawn) => spawn.cwd)).toEqual(['/workspace/demo-app', '/workspace/docs-site']);
    expect(subtabNames()).toEqual(['demo-app', 'docs-site']);
    // The new sub-tab is the one on screen; the first shell keeps running.
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe('docs-site');
    expect(backend.kills).toEqual([]);
  });

  it('numbers sub-tabs opened in the same folder', async () => {
    await render();
    await click('[data-terminal-new]');
    expect(subtabNames()).toEqual(['demo-app', 'demo-app 2']);
  });

  it('ends the shell of a sub-tab at once when it is closed', async () => {
    await render();
    await click('[data-terminal-new]');
    const [first, second] = terminals();

    await click('[data-terminal-close="2"]');
    expect(backend.kills).toEqual(['term-2']);
    expect(second.disposed).toBe(true);
    expect(first.disposed).toBe(false);
    expect(subtabNames()).toEqual(['demo-app']);
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe('demo-app');

    await click('[data-terminal-close="1"]');
    expect(backend.kills).toEqual(['term-2', 'term-1']);
    expect(first.disposed).toBe(true);
    expect(document.querySelector('[data-terminal-state="empty"]')).not.toBeNull();
    // Nothing is started again until the user asks.
    expect(backend.spawns).toHaveLength(2);
  });

  it('ends a shell that finishes starting after its sub-tab was closed', async () => {
    backend.held = [];
    await render();
    expect(subtabs()[0].dataset.state).toBe('starting');
    await click('[data-terminal-close="1"]');
    expect(backend.kills).toEqual([]);

    backend.held.shift()?.();
    await settle();
    expect(backend.kills).toEqual(['term-1']);
  });

  it('ends every shell and stops listening when the rail closes', async () => {
    await render();
    await click('[data-terminal-new]');
    const all = [...terminals()];

    unmount(mounted!);
    mounted = null;
    expect(backend.kills.sort()).toEqual(['term-1', 'term-2']);
    expect(backend.unlistened).toBe(2);
    expect(all.every((terminal) => terminal.disposed)).toBe(true);
  });

  it('keeps a shell that ended on its own on screen, marked as ended', async () => {
    await render();
    backend.onExit?.({ id: 'term-1', exitCode: 3 });
    flushSync();

    expect(subtabs()[0].dataset.state).toBe('exited');
    expect(subtabNames()).toEqual(['demo-app (ended)']);
    expect(terminals()[0].written.join('')).toContain('Shell ended with exit code 3.');

    // Typing goes nowhere, and closing the sub-tab has no shell left to end.
    terminals()[0].type('x');
    expect(backend.writes).toEqual([]);
    await click('[data-terminal-close="1"]');
    expect(backend.kills).toEqual([]);
  });

  it('says why a shell could not start and tries again on request', async () => {
    backend.spawnFailure = 'The folder /workspace/demo-app does not exist on this computer.';
    await render();
    expect(subtabs()[0].dataset.state).toBe('failed');
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('does not exist on this computer');

    backend.spawnFailure = null;
    alert?.querySelector('button')?.click();
    await settle();
    expect(backend.spawns).toHaveLength(2);
    expect(subtabs()).toHaveLength(1);
    expect(subtabs()[0].dataset.state).toBe('running');
  });

  it('opens shells in the home folder for a session on another computer, and says so', async () => {
    await render({ session: session({ hostId: 'host-remote', cwd: '/srv/demo-app' }), sessionIsLocal: false });
    expect(backend.spawns.map((spawn) => spawn.cwd)).toEqual([null]);
    expect(subtabNames()).toEqual(['Shell']);
    expect(document.querySelector('[data-terminal-note="remote"]')?.textContent).toContain(
      'runs on another computer',
    );
  });

  it('shows no note about another computer for a local session or no session', async () => {
    await render({ session: null });
    expect(document.querySelector('[data-terminal-note]')).toBeNull();
    expect(backend.spawns.map((spawn) => spawn.cwd)).toEqual([null]);
  });
});

describe('TerminalTab input and output', () => {
  it('sends typing and size changes to the shell of that sub-tab', async () => {
    await render();
    await click('[data-terminal-new]');
    const [first, second] = terminals();

    second.type('ls\r');
    first.type('pwd\r');
    first.resizeTo(100, 30);
    expect(backend.writes).toEqual([
      { id: 'term-2', data: 'ls\r' },
      { id: 'term-1', data: 'pwd\r' },
    ]);
    expect(backend.resizes).toEqual([{ id: 'term-1', cols: 100, rows: 30 }]);
  });

  it('writes output to the terminal of the shell it came from', async () => {
    await render();
    await click('[data-terminal-new]');
    const [first, second] = terminals();

    backend.onData?.({ id: 'term-2', data: 'two' });
    backend.onData?.({ id: 'term-1', data: 'one' });
    expect(first.written).toEqual(['one']);
    expect(second.written).toEqual(['two']);
  });

  it('keeps output that arrives before the shell is known, and drops output of a closed one', async () => {
    backend.held = [];
    await render();
    backend.onData?.({ id: 'term-1', data: 'banner ' });
    backend.onData?.({ id: 'term-1', data: 'prompt>' });
    backend.held.shift()?.();
    await settle();
    expect(terminals()[0].written).toEqual(['banner ', 'prompt>']);

    await click('[data-terminal-close="1"]');
    backend.onData?.({ id: 'term-1', data: 'late' });
    backend.onExit?.({ id: 'term-1', exitCode: 1 });
    expect(subtabs()).toEqual([]);
  });

  it('clears the terminal on screen', async () => {
    await render();
    await click('[data-terminal-clear]');
    expect(terminals()[0].cleared).toBe(1);
  });
});

describe('TerminalTab send selection to chat', () => {
  it('is off until text is selected', async () => {
    await render();
    expect(button('[data-terminal-send]').disabled).toBe(true);
    expect(button('[data-terminal-send]').title).toBe('Select text in the terminal first');

    terminals()[0].select('error: build failed');
    flushSync();
    expect(button('[data-terminal-send]').disabled).toBe(false);
  });

  it('adds the selected text to the chat composer as a fenced code block', async () => {
    await render();
    terminals()[0].select('$ run-tests   \nerror: 2 failed\n');
    flushSync();
    await click('[data-terminal-send]');

    expect(inserted).toEqual(['```\n$ run-tests\nerror: 2 failed\n```']);
    // The selection is used up, so the button goes back to off.
    expect(terminals()[0].selection).toBe('');
    expect(button('[data-terminal-send]').disabled).toBe(true);
  });

  it('follows the selection of the sub-tab on screen', async () => {
    await render();
    terminals()[0].select('from the first shell');
    flushSync();
    await click('[data-terminal-new]');
    expect(button('[data-terminal-send]').disabled).toBe(true);

    button('#terminal-subtab-1').click();
    flushSync();
    await click('[data-terminal-send]');
    expect(inserted).toEqual(['```\nfrom the first shell\n```']);
  });

  it('is off while no chat is open to receive the text', async () => {
    await render({ session: null, insertIntoComposer: undefined });
    terminals()[0].select('some text');
    flushSync();
    expect(button('[data-terminal-send]').disabled).toBe(true);
    expect(button('[data-terminal-send]').title).toContain('Open a session');
  });
});

describe('TerminalTab right-click menu', () => {
  const panel = (key = 1) => document.querySelector<HTMLElement>(`[data-terminal-panel="${key}"]`)!;
  const view = (key = 1) => document.getElementById(`terminal-view-${key}`)!;
  const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { cancelable: true, ...init });

  it('offers the terminal\'s actions, with the selection ones off until text is selected', async () => {
    await render();
    const event = rightClick(view());
    expect(event.defaultPrevented).toBe(true);
    expect(shownMenu()!.getAttribute('aria-label')).toBe('Terminal');
    expect(menuLabels()).toEqual([
      'Copy',
      'Paste',
      'Send selection to chat',
      '—',
      'Clear',
      'New shell',
      '—',
      'End shell',
    ]);
    expect(menuItemById('copy')!.getAttribute('aria-disabled')).toBe('true');
    expect(menuItemById('send-selection')!.getAttribute('aria-disabled')).toBe('true');
    expect(menuItemById('send-selection')!.title).toBe('Select text in the terminal first');
    expect(menuItemById('paste')!.getAttribute('aria-disabled')).toBeNull();
    expect(menuItemById('end-shell')!.classList.contains('iris-context-danger')).toBe(true);
  });

  it('keeps the selection when the menu opens, and copies it', async () => {
    await render();
    terminals()[0].select('error: build failed');
    flushSync();
    rightClick(view());
    // Opening the menu neither clears the selection nor types anything into the shell.
    expect(terminals()[0].selection).toBe('error: build failed');
    expect(backend.writes).toEqual([]);
    expect(menuItemById('copy')!.getAttribute('aria-disabled')).toBeNull();
    chooseMenuItem('copy');
    await settle();
    expect(copied).toEqual(['error: build failed']);
  });

  it('pastes the clipboard through the terminal, so the shell gets it as input', async () => {
    await render();
    clipboardText.value = 'git status';
    rightClick(view());
    chooseMenuItem('paste');
    await settle();
    expect(terminals()[0].pasted).toEqual(['git status']);
    expect(backend.writes).toEqual([{ id: 'term-1', data: 'git status' }]);
  });

  it('pastes nothing from an empty or unreadable clipboard', async () => {
    await render();
    rightClick(view());
    chooseMenuItem('paste');
    await settle();
    clipboardText.fails = true;
    rightClick(view());
    chooseMenuItem('paste');
    await settle();
    expect(terminals()[0].pasted).toEqual([]);
    expect(backend.writes).toEqual([]);
  });

  it('sends the selection to the chat, clears the terminal and opens another shell', async () => {
    await render();
    terminals()[0].select('$ run-tests\nok');
    flushSync();
    rightClick(view());
    chooseMenuItem('send-selection');
    expect(inserted).toEqual(['```\n$ run-tests\nok\n```']);

    rightClick(view());
    chooseMenuItem('clear');
    expect(terminals()[0].cleared).toBe(1);

    rightClick(view());
    chooseMenuItem('new-shell');
    await settle();
    expect(subtabNames()).toEqual(['demo-app', 'demo-app 2']);
  });

  it('shows Send selection to chat off, with the reason, while no chat is open', async () => {
    await render({ session: null, insertIntoComposer: undefined });
    terminals()[0].select('some text');
    flushSync();
    rightClick(view());
    expect(menuItemById('send-selection')!.getAttribute('aria-disabled')).toBe('true');
    expect(menuItemById('send-selection')!.title).toContain('Open a session');
  });

  it('asks before ending a running shell, and keeps it on Cancel', async () => {
    await render();
    rightClick(view());
    chooseMenuItem('end-shell');
    await settle();
    expect(confirmDialogState.current?.options.title).toBe('End shell?');
    expect(confirmDialogState.current?.options.destructive).toBe(true);
    settleConfirmDialog(false);
    await settle();
    expect(backend.kills).toEqual([]);
    expect(subtabs()).toHaveLength(1);

    rightClick(view());
    chooseMenuItem('end-shell');
    await settle();
    settleConfirmDialog(true);
    await settle();
    expect(backend.kills).toEqual(['term-1']);
    expect(subtabs()).toHaveLength(0);
  });

  it('closes the sub-tab of a shell that has ended without asking, and cannot paste into it', async () => {
    await render();
    backend.onExit!({ id: 'term-1', exitCode: 0 });
    await settle();
    rightClick(view());
    expect(menuItemById('paste')!.getAttribute('aria-disabled')).toBe('true');
    expect(menuItemById('paste')!.title).toBe('This shell has ended');
    expect(menuItemById('end-shell')!.textContent).toContain('Close shell tab');
    chooseMenuItem('end-shell');
    await settle();
    expect(confirmDialogState.current).toBeNull();
    expect(subtabs()).toHaveLength(0);
  });

  it('gives a shell\'s sub-tab New shell and End shell', async () => {
    await render();
    rightClick(subtabs()[0]);
    expect(menuLabels()).toEqual(['New shell', '—', 'End shell']);
    chooseMenuItem('end-shell');
    await settle();
    settleConfirmDialog(true);
    await settle();
    expect(backend.kills).toEqual(['term-1']);
  });

  it('answers for the terminal that was clicked', async () => {
    await render();
    await click('[data-terminal-new]');
    terminals()[0].select('from the first shell');
    flushSync();
    rightClick(view(2));
    expect(menuItemById('copy')!.getAttribute('aria-disabled')).toBe('true');
    expect(panel(2).classList.contains('flex')).toBe(true);
  });

  it('leaves the terminal\'s own copy and paste keys as they were', async () => {
    await render();
    const term = terminals()[0];
    const handler = term.keyHandler!;
    // Paste: left to the webview, whose paste event the terminal turns into input.
    expect(handler(key({ key: 'v', ctrlKey: true }))).toBe(false);
    // Ctrl+C without a selection belongs to the shell.
    expect(handler(key({ key: 'c', ctrlKey: true }))).toBe(true);
    term.select('selected output');
    const copy = key({ key: 'c', ctrlKey: true });
    expect(handler(copy)).toBe(false);
    expect(copy.defaultPrevented).toBe(true);
    await settle();
    expect(copied).toEqual(['selected output']);
    // The same keys with the menu having been open and closed.
    rightClick(view());
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(shownMenu()).toBeNull();
    expect(handler(key({ key: 'v', ctrlKey: true }))).toBe(false);
    term.type('ls\r');
    expect(backend.writes.at(-1)).toEqual({ id: 'term-1', data: 'ls\r' });
  });
});

describe('TerminalTab text sent from the chat', () => {
  it('puts it on the command line of the shell on screen, without running it', async () => {
    railRequests.sendToTerminal('pnpm run check\n');
    await render();
    expect(terminals()[0].pasted).toEqual(['pnpm run check']);
    expect(backend.writes).toEqual([{ id: 'term-1', data: 'pnpm run check' }]);
    expect(railRequests.terminalInput).toBeNull();
  });

  it('waits for a shell that is still starting', async () => {
    backend.held = [];
    railRequests.sendToTerminal('echo ready');
    await render();
    expect(terminals()[0].pasted).toEqual([]);
    backend.held.splice(0).forEach((release) => release());
    await settle();
    expect(terminals()[0].pasted).toEqual(['echo ready']);
  });

  it('starts a new shell when the one on screen has ended', async () => {
    await render();
    backend.onExit!({ id: 'term-1', exitCode: 0 });
    await settle();
    railRequests.sendToTerminal('echo again');
    await settle();
    expect(subtabs()).toHaveLength(2);
    expect(terminals()[0].pasted).toEqual([]);
    expect(terminals()[1].pasted).toEqual(['echo again']);
  });

  it('starts one shell for the text, not shell after shell, when shells cannot start', async () => {
    backend.spawnFailure = 'The folder /workspace/demo-app does not exist on this computer.';
    railRequests.sendToTerminal('echo never');
    await render();
    for (let i = 0; i < 5; i += 1) await settle();
    // The shell the tab opens with, and one more for the text.
    expect(subtabs()).toHaveLength(2);
    expect(railRequests.terminalInput).toBeNull();
    expect(terminals().flatMap((terminal) => terminal.pasted)).toEqual([]);

    // Text sent later gets one attempt of its own, and reaches a shell that does start.
    backend.spawnFailure = null;
    railRequests.sendToTerminal('echo later');
    for (let i = 0; i < 5; i += 1) await settle();
    expect(subtabs()).toHaveLength(3);
    expect(terminals().at(-1)!.pasted).toEqual(['echo later']);
    expect(railRequests.terminalInput).toBeNull();
  });

  it('drops the text when the shell on screen has ended and a new one cannot start', async () => {
    await render();
    backend.onExit!({ id: 'term-1', exitCode: 0 });
    await settle();
    backend.spawnFailure = 'The shell could not be started.';
    railRequests.sendToTerminal('echo again');
    for (let i = 0; i < 5; i += 1) await settle();
    expect(subtabs()).toHaveLength(2);
    expect(backend.spawns).toHaveLength(2);
    expect(railRequests.terminalInput).toBeNull();
  });

  it('takes text that arrives while the tab is already open', async () => {
    await render();
    railRequests.sendToTerminal('echo later\n\n');
    await settle();
    expect(terminals()[0].pasted).toEqual(['echo later']);
  });

  it('asks before several lines go to a shell that would run them, and sends none when declined', async () => {
    await render();
    railRequests.sendToTerminal('first\r\nsecond\nthird\n');
    await settle();
    expect(terminals()[0].pasted).toEqual([]);
    expect(confirmDialogState.current?.options).toMatchObject({
      title: 'Run these lines in the terminal?',
      confirmLabel: 'Send',
    });
    expect(confirmDialogState.current?.options.message).toContain('The first 2 lines run at once');
    settleConfirmDialog(false);
    await settle();
    expect(terminals()[0].pasted).toEqual([]);
    expect(backend.writes).toEqual([]);

    railRequests.sendToTerminal('first\nsecond');
    await settle();
    expect(confirmDialogState.current?.options.message).toContain('The first line runs at once');
    settleConfirmDialog(true);
    await settle();
    expect(terminals()[0].pasted).toEqual(['first\nsecond']);
  });

  it('sends several lines without asking to a shell that takes a paste as one piece', async () => {
    await render();
    terminals()[0].modes.bracketedPasteMode = true;
    railRequests.sendToTerminal('first\nsecond\n');
    await settle();
    expect(confirmDialogState.current).toBeNull();
    expect(terminals()[0].pasted).toEqual(['first\nsecond']);
  });

  it('gives the shell no control characters, from Iris or from the clipboard', async () => {
    await render();
    terminals()[0].modes.bracketedPasteMode = true;
    railRequests.sendToTerminal('echo one\u001b[201~\necho two');
    await settle();
    const paste = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.assign(event, { clipboardData: { getData: () => text } });
      const input = document.createElement('textarea');
      terminals()[0].opened!.append(input);
      input.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(paste('pnpm\u001b[201~ test')).toBe(true);
    expect(terminals()[0].pasted).toEqual(['echo one[201~\necho two', 'pnpm[201~ test']);
    // Ordinary text is left to the terminal's own paste.
    expect(paste('pnpm\trun test\n')).toBe(false);
    expect(terminals()[0].pasted).toHaveLength(2);
  });
});

describe('TerminalTab theme resolution and observer hygiene', () => {
  const root = () => document.documentElement;
  let themeStyleEl: HTMLStyleElement | null = null;

  function parseThemeTokens(css: string): Record<string, string> {
    const tokens: Record<string, string> = {};
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of stripped.matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
      tokens[match[1]] = match[2].trim();
    }
    return tokens;
  }

  async function installIrisThemes() {
    const [duskCss, morningCss] = await Promise.all([
      readThemeCss('../../theme/dusk.css'),
      readThemeCss('../../theme/morning.css'),
    ]);
    const needed = [...new Set([...Object.values(TERMINAL_THEME_TOKENS), '--font-mono'])];
    const duskTokens = parseThemeTokens(duskCss);
    const morningTokens = { ...duskTokens, ...parseThemeTokens(morningCss) };
    const decls = (tokens: Record<string, string>) =>
      needed.filter((name) => tokens[name]).map((name) => `${name}: ${tokens[name]};`).join(' ');
    themeStyleEl = document.createElement('style');
    themeStyleEl.textContent =
      `:root, :root[data-theme="dusk"] { ${decls(duskTokens)} }\n` +
      `:root[data-theme="morning"] { ${decls(morningTokens)} }`;
    document.head.appendChild(themeStyleEl);
    root().setAttribute('data-theme', 'dusk');
    root().classList.add('dark');
  }

  function expectedThemeFromSingleProbe(): TerminalTheme {
    const out: TerminalTheme = {};
    const probe = document.createElement('span');
    probe.hidden = true;
    root().appendChild(probe);
    try {
      for (const [key, token] of Object.entries(TERMINAL_THEME_TOKENS)) {
        if (!getComputedStyle(root()).getPropertyValue(token).trim()) continue;
        probe.style.color = `var(${token})`;
        const color = getComputedStyle(probe).color.trim();
        if (color) out[key as keyof typeof TERMINAL_THEME_TOKENS] = color;
      }
    } finally {
      probe.remove();
    }
    return out;
  }

  afterEach(() => {
    themeStyleEl?.remove();
    themeStyleEl = null;
    root().removeAttribute('data-theme');
    root().classList.remove('dark', 'unrelated-flag');
    root().style.removeProperty('--iris-covered-top');
    root().style.removeProperty('--iris-covered-bottom');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('matches exact single-probe ITheme colors across Dusk and Morning and updates all open sub-tabs', async () => {
    await installIrisThemes();
    const expectedDusk = expectedThemeFromSingleProbe();
    await render();
    await click('[data-terminal-new]');
    const [first, second] = terminals();

    expect(first.options.theme).toEqual(expectedDusk);
    expect(second.options.theme).toEqual(expectedDusk);
    expect(first.options.minimumContrastRatio).toBe(1);
    expect(second.options.minimumContrastRatio).toBe(1);

    root().setAttribute('data-theme', 'morning');
    root().classList.remove('dark');
    await settle();

    const expectedMorning = expectedThemeFromSingleProbe();
    expect(expectedMorning).not.toEqual(expectedDusk);
    expect(first.options.theme).toEqual(expectedMorning);
    expect(second.options.theme).toEqual(expectedMorning);
    expect(first.options.minimumContrastRatio).toBe(4.5);
    expect(second.options.minimumContrastRatio).toBe(4.5);
    expect(first.optionWrites.theme).toBe(1);
    expect(first.optionWrites.minimumContrastRatio).toBe(1);
    // --font-mono did not change between Dusk and Morning, so fontFamily is not rewritten.
    expect(first.optionWrites.fontFamily ?? 0).toBe(0);

    root().setAttribute('data-theme', 'dusk');
    root().classList.add('dark');
    await settle();
    expect(first.options.theme).toEqual(expectedDusk);
    expect(first.options.minimumContrastRatio).toBe(1);
    expect(first.optionWrites.theme).toBe(2);
  });

  it('ignores unrelated :root inline style mutations such as keyboard inset offsets', async () => {
    await installIrisThemes();
    await render();
    const term = terminals()[0];
    const getComputedSpy = vi.spyOn(window, 'getComputedStyle');

    for (let i = 1; i <= 30; i += 1) {
      root().style.setProperty('--iris-covered-bottom', `${i * 10}px`);
      root().style.setProperty('--iris-covered-top', `${i % 4}px`);
      await Promise.resolve();
    }
    await settle();

    expect(term.optionWrites.theme ?? 0).toBe(0);
    expect(term.optionWrites.minimumContrastRatio ?? 0).toBe(0);
    expect(term.optionWrites.fontFamily ?? 0).toBe(0);
    expect(getComputedSpy).not.toHaveBeenCalled();
  });

  it('skips redundant xterm theme resets on unrelated class or media changes with identical resolved theme', async () => {
    await installIrisThemes();
    const mediaListeners: Array<() => void> = [];
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: (_: string, listener: () => void) => mediaListeners.push(listener),
      removeEventListener: (_: string, listener: () => void) => {
        const idx = mediaListeners.indexOf(listener);
        if (idx >= 0) mediaListeners.splice(idx, 1);
      },
    }));

    await render();
    const term = terminals()[0];

    root().classList.add('unrelated-flag');
    await settle();
    for (const listener of mediaListeners) listener();
    await settle();

    expect(term.optionWrites.theme ?? 0).toBe(0);
    expect(term.optionWrites.minimumContrastRatio ?? 0).toBe(0);
    expect(term.optionWrites.fontFamily ?? 0).toBe(0);
  });

  it('resolves Dusk and Morning with zero DOM probes and batches CSS expressions in a single detached probe pass', async () => {
    await installIrisThemes();
    const appendSpy = vi.spyOn(root(), 'appendChild');

    await render();
    expect(appendSpy).not.toHaveBeenCalled();
    expect([...root().children].filter((el) => el.tagName === 'SPAN' && (el as HTMLElement).hidden)).toHaveLength(0);

    // Standard Dusk <-> Morning switches also need zero DOM probe nodes.
    root().setAttribute('data-theme', 'morning');
    await settle();
    expect(appendSpy).not.toHaveBeenCalled();
    appendSpy.mockRestore();

    // When tokens use CSS expressions (var(...) / named colors), all unresolved tokens are
    // resolved in one detached-then-attached probe batch and removed immediately afterward.
    const customStyle = document.createElement('style');
    customStyle.textContent =
      ':root[data-theme="custom"] { --text: rebeccapurple; --err: crimson; --ok: royalblue; }';
    document.head.appendChild(customStyle);
    const events: string[] = [];
    let preboundInBatch = 0;
    const origAppendChild = root().appendChild.bind(root());
    vi.spyOn(root(), 'appendChild').mockImplementation((<T extends Node>(node: T): T => {
      if (node instanceof HTMLElement && node.tagName === 'SPAN' && node.hidden) {
        preboundInBatch = [...node.children].filter(
          (child) => child instanceof HTMLElement && child.style.color.startsWith('var(--'),
        ).length;
        events.push('attach:batch');
      }
      return origAppendChild(node);
    }) as typeof root extends () => infer R ? R extends Node ? R['appendChild'] : never : never);
    const origGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      if (el.parentElement?.hidden && el.parentElement.parentElement === root()) {
        events.push('read:swatch');
      }
      return origGetComputedStyle(el, pseudo);
    });

    try {
      root().setAttribute('data-theme', 'custom');
      await settle();
      expect(preboundInBatch).toBe(3);
      expect(events).toEqual(['attach:batch', 'read:swatch', 'read:swatch', 'read:swatch']);
      expect([...root().children].filter((el) => el.tagName === 'SPAN' && (el as HTMLElement).hidden)).toHaveLength(0);
      vi.restoreAllMocks();
      const expectedCustom = expectedThemeFromSingleProbe();
      expect(terminals()[0].options.theme).toEqual(expectedCustom);
    } finally {
      customStyle.remove();
    }
  });
});
