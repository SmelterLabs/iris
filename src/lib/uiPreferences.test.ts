// @vitest-environment jsdom
import rust from '../../src-tauri/src/config.rs?raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UiPreferences } from './types';

const runtime = vi.hoisted(() => ({
  browser: false,
  handler: null as null | ((event: { payload: unknown }) => void),
  stopped: 0,
}));
vi.mock('./transport', () => ({
  isWebBackendRuntime: () => runtime.browser,
  listenEvent: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    runtime.handler = handler;
    return () => (runtime.stopped += 1);
  }),
}));
const ipc = vi.hoisted(() => ({ saveUiPreferences: vi.fn() }));
vi.mock('./ipc', () => ipc);

import { DEVICE_LAYOUT_STORAGE_KEY, UI_KEY_SCOPE, connectUi } from './uiPreferences';

/** What the config file holds: the desktop's arrangement and the person's workspace. */
const SERVER: UiPreferences = {
  groupBy: 'project',
  orderBy: 'updated',
  orderDirection: 'desc',
  density: 'comfortable',
  projectOrder: ['/workspace/demo-app'],
  smartFolders: [{ id: 'f1', name: 'Reviews', titlePrefix: 'Review:' } as never],
  collapsedGroups: [],
  favoriteModels: [],
  chatWidth: 'wide',
  chatTextSize: 100,
  sidebarTextSize: 100,
  appTextSize: 100,
  sidebarWidth: 320,
  sidebarCollapsed: false,
  rightRailOpen: false,
  rightRailWidth: 420,
  rightRailTab: 'artifacts',
  statusBarVisible: true,
  statusBarHiddenItems: [],
  showMessageTimestamps: true,
  hostFilter: null,
};

const deviceKeys = Object.entries(UI_KEY_SCOPE).filter(([, scope]) => scope === 'device').map(([key]) => key);
const sharedKeys = Object.entries(UI_KEY_SCOPE).filter(([, scope]) => scope === 'shared').map(([key]) => key);
const stored = () => JSON.parse(localStorage.getItem(DEVICE_LAYOUT_STORAGE_KEY) ?? 'null');
/** The first argument of each save sent to the server. */
const sent = () => ipc.saveUiPreferences.mock.calls.map(([ui]) => ui);

/**
 * A stand-in for the app: it holds the values it was given, filling in its own defaults
 * for the ones the config file leaves unset, as `App.svelte` does.
 */
function app() {
  const state: Record<string, unknown> = {};
  const applied: Array<Partial<UiPreferences>> = [];
  const connection = connectUi({
    apply(ui) {
      applied.push(ui);
      for (const [key, value] of Object.entries(ui)) state[key] = value;
      state.projectOrderMode ??= 'recent';
      state.agentOrder ??= [];
      state.startupAgentId ??= '';
    },
    current: () => ({ ...state }) as unknown as UiPreferences,
  });
  /** The person changes something in the interface. */
  const change = (patch: Partial<UiPreferences>) => Object.assign(state, patch);
  return { connection, state, applied, change };
}

beforeEach(() => {
  runtime.browser = false;
  runtime.handler = null;
  runtime.stopped = 0;
  localStorage.clear();
  ipc.saveUiPreferences.mockReset();
  ipc.saveUiPreferences.mockImplementation(async (ui: Partial<UiPreferences>) => ({ ...SERVER, ...ui }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the split of the saved interface preferences', () => {
  it('classifies every key the Rust backend stores, and no other', () => {
    // The fields of `struct UiPreferences` in config.rs, as they are named in the file.
    const body = rust.slice(rust.indexOf('pub struct UiPreferences {'), rust.indexOf('impl UiPreferences {'));
    const fields = [...body.matchAll(/^\s+pub (\w+):/gm)]
      .map(([, name]) => name.replace(/_(\w)/g, (_match: string, letter: string) => letter.toUpperCase()))
      .filter((name) => name !== 'extra'); // keys this build does not know; kept as they are
    expect(fields.length).toBeGreaterThan(30);
    expect([...fields].sort()).toEqual(Object.keys(UI_KEY_SCOPE).sort());
  });

  it('keeps the arrangement of a screen on the device and the workspace shared', () => {
    expect([...deviceKeys].sort()).toEqual(
      [
        'appTextSize',
        'chatTextSize',
        'chatWidth',
        'density',
        'environmentHiddenSections',
        'menuTransparency',
        'mutedAlerts',
        'rightRailOpen',
        'rightRailSecondaryTab',
        'rightRailSplit',
        'rightRailTab',
        'rightRailWidth',
        'sidebarCollapsed',
        'sidebarTextSize',
        'sidebarWidth',
        'statusBarHiddenItems',
        'statusBarVisible',
        'theme',
      ].sort(),
    );
    for (const key of ['smartFolders', 'groupBy', 'orderBy', 'orderDirection', 'projectOrder', 'agentOrder',
      'collapsedGroups', 'favoriteModels', 'newSessionDefaults', 'hostFilter', 'showMessageTimestamps', 'updateChannel']) {
      expect(sharedKeys, key).toContain(key);
    }
  });
});

describe('the desktop window', () => {
  it('starts from the config file, every key at once, and ignores browser storage', async () => {
    localStorage.setItem(DEVICE_LAYOUT_STORAGE_KEY, JSON.stringify({ chatTextSize: 150, rightRailOpen: true }));
    const { connection, applied } = app();
    await connection.start(SERVER);
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject(SERVER);
    expect(Object.keys(applied[0]).sort()).toEqual(Object.keys(UI_KEY_SCOPE).sort());
  });

  it('saves the whole section to the config file, as before, and nothing to browser storage', async () => {
    const { connection, change, state } = app();
    await connection.start(SERVER);
    change({ chatTextSize: 120, rightRailOpen: true, groupBy: 'agent' });
    await connection.save();
    expect(sent()).toEqual([state]);
    expect(sent()[0]).toMatchObject({ chatTextSize: 120, rightRailOpen: true, groupBy: 'agent', sidebarWidth: 320 });
    expect(typeof ipc.saveUiPreferences.mock.calls[0][1]).toBe('string');
    expect(stored()).toBeNull();
  });
});

describe('a browser client', () => {
  beforeEach(() => {
    runtime.browser = true;
  });

  it('starts from the config file the first time, with the workspace rail closed', async () => {
    const { connection, state } = app();
    await connection.start({ ...SERVER, rightRailOpen: true, rightRailTab: 'files', chatTextSize: 120 } as UiPreferences);
    expect(state).toMatchObject({ ...SERVER, rightRailOpen: false, rightRailTab: 'files', chatTextSize: 120 });

    // Once the device has opened the rail itself, it stays open there.
    Object.assign(state, { rightRailOpen: true });
    await connection.save();
    const next = app();
    await next.connection.start(SERVER);
    expect(next.state.rightRailOpen).toBe(true);
  });

  it('keeps its own arrangement, sends nothing for it, and still sends what is shared', async () => {
    const { connection, change } = app();
    await connection.start(SERVER);
    // Open the rail, make the text bigger, hide the sidebar: this screen only. Nothing is
    // sent, not even the defaults the app filled in for keys the file leaves unset.
    change({ rightRailOpen: true, rightRailTab: 'files', chatTextSize: 130, sidebarCollapsed: true });
    await connection.save();
    expect(sent()).toEqual([]);
    expect(stored()).toMatchObject({ rightRailOpen: true, rightRailTab: 'files', chatTextSize: 130, sidebarCollapsed: true });
    expect(Object.keys(stored()).every((key) => deviceKeys.includes(key))).toBe(true);

    // A smart folder and the grouping are the person's: they go to the server, alone.
    const folders = [...SERVER.smartFolders!, { id: 'f2', name: 'Drafts', titlePrefix: 'Draft:' }] as never;
    change({ groupBy: 'agent', smartFolders: folders });
    await connection.save();
    expect(sent()).toEqual([{ groupBy: 'agent', smartFolders: folders }]);

    // Saved once: saving the same state again sends nothing.
    await connection.save();
    expect(sent()).toHaveLength(1);

    // On the next visit the device has its arrangement back, over the shared values.
    const next = app();
    await next.connection.start({ ...SERVER, groupBy: 'agent', chatTextSize: 100, rightRailOpen: false } as UiPreferences);
    expect(next.state).toMatchObject({ groupBy: 'agent', rightRailOpen: true, rightRailTab: 'files', chatTextSize: 130, sidebarCollapsed: true, sidebarWidth: 320 });
  });

  it('never sends a device key, whatever changed', async () => {
    const { connection, change } = app();
    await connection.start(SERVER);
    change(Object.fromEntries(Object.keys(UI_KEY_SCOPE).map((key) => [key, `changed-${key}`])) as never);
    await connection.save();
    expect(sent()).toHaveLength(1);
    expect(Object.keys(sent()[0]).sort()).toEqual([...sharedKeys].sort());
  });

  it('does not write back values it only holds because it was away', async () => {
    const { connection, change } = app();
    await connection.start(SERVER);
    // Meanwhile another device added a folder; this page slept through the event. Its next
    // save, of an unrelated shared key, must not put the old folder list back.
    change({ showMessageTimestamps: false });
    await connection.save();
    expect(sent()).toEqual([{ showMessageTimestamps: false }]);
  });

  it('sends a cleared value, and a change again after a save that failed', async () => {
    const { connection, change } = app();
    await connection.start(SERVER);
    change({ startupAgentId: 'agent-alpha' });
    await connection.save();
    change({ startupAgentId: '' });
    await connection.save();
    expect(sent()).toEqual([{ startupAgentId: 'agent-alpha' }, { startupAgentId: '' }]);

    ipc.saveUiPreferences.mockClear();
    ipc.saveUiPreferences.mockRejectedValueOnce('Disk full');
    change({ groupBy: 'agent' });
    await expect(connection.save()).rejects.toBe('Disk full');
    await connection.save();
    expect(sent()).toEqual([{ groupBy: 'agent' }, { groupBy: 'agent' }]);
  });

  it('starts from the config file when its storage is unreadable or blocked', async () => {
    for (const junk of ['not json', '[1,2]', '"text"', 'null', '{"chatTextSize":null,"bogus":1}']) {
      localStorage.setItem(DEVICE_LAYOUT_STORAGE_KEY, junk);
      const { connection, state } = app();
      await connection.start(SERVER);
      expect(state, junk).toMatchObject({ rightRailOpen: false, sidebarWidth: 320 });
      expect('bogus' in state).toBe(false);
    }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked');
    });
    const { connection, state, change } = app();
    await connection.start(SERVER);
    expect(state).toMatchObject(SERVER);
    change({ chatTextSize: 130, groupBy: 'agent' });
    await connection.save();
    expect(sent()).toEqual([{ groupBy: 'agent' }]);
  });
});

describe('a shared change made on another device', () => {
  for (const browser of [false, true]) {
    it(`reaches ${browser ? 'a browser client' : 'the desktop window'} without any device key`, async () => {
      runtime.browser = browser;
      const { connection, applied, state, change } = app();
      await connection.start(SERVER);
      change({ chatTextSize: 110 });

      runtime.handler!({
        payload: { ui: { ...SERVER, groupBy: 'agent', chatTextSize: 150, rightRailOpen: true, sidebarWidth: 500 }, by: 'another-device' },
      });
      expect(applied).toHaveLength(2);
      expect(Object.keys(applied[1]).sort()).toEqual([...sharedKeys].sort());
      expect(state).toMatchObject({ groupBy: 'agent', chatTextSize: 110, rightRailOpen: false, sidebarWidth: 320 });

      // What was taken over is not this device's change: a browser does not send it back.
      runtime.browser = true;
      await connection.save();
      expect(sent()).toEqual([]);
    });
  }

  it("is not taken from this page's own save", async () => {
    const { connection, applied, change } = app();
    await connection.start(SERVER);
    change({ groupBy: 'agent' });
    await connection.save();
    const me = ipc.saveUiPreferences.mock.calls[0][1] as string;
    runtime.handler!({ payload: { ui: { ...SERVER, groupBy: 'agent' }, by: me } });
    expect(applied).toHaveLength(1);
    runtime.handler!({ payload: { ui: { ...SERVER, groupBy: 'status' }, by: null } });
    expect(applied).toHaveLength(2);
  });

  it('is read from a section fetched again, shared keys only, until the connection stops', async () => {
    runtime.browser = true;
    const { connection, applied, state } = app();
    await connection.start(SERVER);
    connection.refresh({ ...SERVER, orderBy: 'created', sidebarWidth: 500 } as UiPreferences);
    expect(state).toMatchObject({ orderBy: 'created', sidebarWidth: 320 });
    expect('sidebarWidth' in applied[1]).toBe(false);
    await connection.save();
    expect(sent()).toEqual([]);
    connection.stop();
    expect(runtime.stopped).toBe(1);
  });
});
