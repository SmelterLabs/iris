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
    written: string[] = [];
    selection = '';
    cleared = 0;
    disposed = false;
    opened: HTMLElement | null = null;
    private dataHandlers: Array<(data: string) => void> = [];
    private resizeHandlers: Array<(size: { cols: number; rows: number }) => void> = [];
    private selectionHandlers: Array<() => void> = [];
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      FakeTerminal.instances.push(this);
    }
    loadAddon() {}
    open(node: HTMLElement) {
      this.opened = node;
    }
    attachCustomKeyEventHandler() {}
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
    focus() {}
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

import TerminalTab from './TerminalTab.svelte';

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
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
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
