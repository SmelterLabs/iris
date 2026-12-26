// @vitest-environment jsdom
/**
 * Browser sandboxes, mounted for real over an invented list: the guided setup of the empty
 * Sandbox tab, the frame's lifecycle (no frame before a passed test, Disconnect, leaving the
 * tab), the screens shown instead of a blank frame, and Settings → Sandboxes (add, edit,
 * rename, remove, test).
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RightRailTabId } from '../rightRail';
import type { RightRailContext, RightRailTabProps } from '../rightRailTabs';
import {
  SANDBOX_TAB,
  initialRailState,
  selectSandbox,
  followAgentCalls,
  selectedSandboxId,
  setRail,
  shownRail,
  usesSandbox,
  type SandboxCall,
} from '../sandboxSessions';
import {
  showSandbox,
  type SandboxConfig,
  type SandboxInput,
  type SandboxProbeResult,
} from '../sandboxes';
import SandboxesSection from '../settings/SandboxesSection.svelte';
import ConfirmDialogHost from './ConfirmDialogHost.svelte';
import RightRailFrame from './RightRailFrame.svelte';
import SandboxBrowserTab, { _resetSandboxTabMemoryForTest } from './SandboxBrowserTab.svelte';

const ipc = vi.hoisted(() => ({
  listSandboxes: vi.fn(),
  createSandbox: vi.fn(),
  updateSandbox: vi.fn(),
  renameSandbox: vi.fn(),
  removeSandbox: vi.fn(),
  testSandboxConnection: vi.fn(),
  openSandboxWindow: vi.fn(),
  openSandboxExternally: vi.fn(),
  listenSandboxesChanged: vi.fn(),
}));
vi.mock('../sandboxesIpc', () => ipc);
const missed = vi.hoisted(() => new Set<() => void>());
vi.mock('../transport', async (original) => ({
  ...(await original<typeof import('../transport')>()),
  onEventsMissed: (fn: () => void) => {
    missed.add(fn);
    return () => missed.delete(fn);
  },
}));

const MAIN: SandboxConfig = {
  id: 'sandbox-main',
  name: 'Workstation Sandbox',
  url: 'https://sandbox.example.com/',
  description: 'Persistent browser with saved logins',
  displayMode: 'embedded',
};
const SECOND: SandboxConfig = {
  id: 'sandbox-second',
  name: 'Second Sandbox',
  url: 'https://second.example.com/',
  description: null,
  displayMode: 'embedded',
};

function probe(url: string, overrides: Partial<SandboxProbeResult> = {}): SandboxProbeResult {
  return {
    outcome: 'reachable',
    message: 'The sandbox answered. It does not restrict where it is shown, so Iris will show it inside the rail.',
    displayMode: 'embedded',
    reason: 'no_restriction',
    httpStatus: 200,
    latencyMs: 12,
    url: new URL(url).toString(),
    ...overrides,
  };
}

const BLOCKED: Partial<SandboxProbeResult> = {
  displayMode: 'window',
  reason: 'x_frame_options_deny',
  message:
    'The sandbox answered. It sends the header X-Frame-Options: DENY, which forbids showing it inside another app, so Iris will open it in its own window.',
};
const DOWN: Partial<SandboxProbeResult> = {
  outcome: 'unreachable',
  displayMode: null,
  reason: null,
  httpStatus: null,
  latencyMs: null,
  message: 'Could not connect. Check the address and port, and that the sandbox is running.',
};

/** The list behind the mocked commands, as the config file would hold it. */
let store: SandboxConfig[] = [];
/** What the next connection tests answer, by address; anything else is reachable. */
let answers: Record<string, Partial<SandboxProbeResult>> = {};
const mounted: Array<Record<string, unknown>> = [];

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

beforeEach(() => {
  store = [];
  answers = {};
  _resetSandboxTabMemoryForTest();
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.listSandboxes.mockImplementation(async () => [...store]);
  ipc.listenSandboxesChanged.mockImplementation(async () => () => {});
  ipc.createSandbox.mockImplementation(async (input: SandboxInput) => {
    store = [
      ...store,
      {
        id: slug(input.name),
        name: input.name,
        url: new URL(input.url).toString(),
        description: input.description,
        displayMode: input.displayMode ?? 'embedded',
        agentTools: input.agentTools ?? [],
        releaseTools: input.releaseTools ?? [],
      },
    ];
    return [...store];
  });
  ipc.updateSandbox.mockImplementation(async (id: string, input: SandboxInput) => {
    store = store.map((s) =>
      s.id === id
        ? {
            ...s,
            name: input.name,
            url: new URL(input.url).toString(),
            description: input.description,
            displayMode: input.displayMode ?? s.displayMode,
            agentTools: input.agentTools ?? s.agentTools,
            releaseTools: input.releaseTools ?? s.releaseTools,
          }
        : s,
    );
    return [...store];
  });
  ipc.renameSandbox.mockImplementation(async (id: string, name: string) => {
    store = store.map((s) => (s.id === id ? { ...s, name } : s));
    return [...store];
  });
  ipc.removeSandbox.mockImplementation(async (id: string) => {
    store = store.filter((s) => s.id !== id);
    return [...store];
  });
  ipc.testSandboxConnection.mockImplementation(async (url: string) => {
    const normalized = new URL(url).toString();
    return probe(normalized, answers[normalized] ?? {});
  });
  ipc.openSandboxWindow.mockResolvedValue(undefined);
  ipc.openSandboxExternally.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

async function renderTab(initial: Partial<RightRailTabProps> = {}) {
  const calls = { settings: [] as string[], wide: 0 };
  const props = $state<RightRailTabProps>({
    active: true,
    context: { session: null, openSettings: (id) => calls.settings.push(id) },
    rail: { wide: false, toggleWide: () => (calls.wide += 1) },
    ...initial,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(SandboxBrowserTab, { target, props }));
  await settle();
  return { props, calls };
}

async function renderSection() {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(SandboxesSection, { target }));
  mounted.push(mount(ConfirmDialogHost, { target: document.body }));
  await settle();
}

const q = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector);
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const view = () => q('[data-sandbox-view]')?.getAttribute('data-sandbox-view') ?? null;
const frame = () => q<HTMLIFrameElement>('iframe[data-sandbox-frame]');
const action = (key: string) => q<HTMLButtonElement>(`[data-sandbox-action="${key}"]`);

function buttonByText(label: string, root: ParentNode = document): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => text(button) === label,
  );
  if (!found) throw new Error(`No button labelled "${label}"`);
  return found;
}

function type(input: HTMLInputElement | null, value: string) {
  if (!input) throw new Error('No such field');
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

const field = (prefix: string, name: string) => q<HTMLInputElement>(`#${prefix}-${name}`);

describe('Sandbox tab with no sandbox configured', () => {
  it('shows the three-step guided setup and loads no frame', async () => {
    await renderTab();
    expect(view()).toBe('setup');
    expect(frame()).toBeNull();
    expect(document.querySelectorAll('[data-setup-step]')).toHaveLength(3);

    // Step 1: two plain sentences on why.
    const intro = text(q('[data-setup-intro]'));
    expect(intro.split(/(?<=\.)\s+/)).toHaveLength(2);
    expect(intro).toContain('logins, cookies');

    // Step 2: the four cards and the collapsed Docker example.
    expect([...document.querySelectorAll('[data-sandbox-template]')].map((c) => text(c.firstElementChild))).toEqual([
      'Self-hosted VPS / noVNC',
      'Kasm Workspaces',
      'Local Docker Browser',
      'Custom URL',
    ]);
    const docker = q<HTMLDetailsElement>('details[data-sandbox-docker]')!;
    expect(docker.open).toBe(false);
    expect(text(q('summary', docker))).toBe("Don't have one yet?");
    expect(text(q('[data-sandbox-docker-command]'))).toMatch(/^docker run -d /);

    // Step 3 waits for a starting point.
    expect(q('[data-sandbox-form]')).toBeNull();
    expect(q('[data-setup-waiting]')).not.toBeNull();
    expect(ipc.testSandboxConnection).not.toHaveBeenCalled();
  });

  it('fills the form from a card, tests the address, saves and then shows the sandbox', async () => {
    await renderTab();
    q('[data-sandbox-template="local-docker"]')!.click();
    flushSync();
    expect(q('[data-sandbox-template="local-docker"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(field('rail-sandbox', 'name')!.value).toBe('Local Docker Browser');
    expect(field('rail-sandbox', 'url')!.value).toBe('http://localhost:6901');

    // Another card replaces what the first one filled in.
    q('[data-sandbox-template="kasm"]')!.click();
    flushSync();
    expect(field('rail-sandbox', 'url')!.value).toBe('https://kasm.example.com/');
    type(field('rail-sandbox', 'url'), 'https://sandbox.example.com/');
    type(field('rail-sandbox', 'name'), 'Workstation Sandbox');

    q('[data-sandbox-test]')!.click();
    await settle();
    expect(ipc.testSandboxConnection).toHaveBeenCalledWith('https://sandbox.example.com/');
    const result = q('[data-sandbox-test-result]')!;
    expect(result.getAttribute('data-sandbox-test-result')).toBe('reachable');
    expect(text(result)).toContain('inside the rail');
    expect(ipc.createSandbox).not.toHaveBeenCalled();

    q('[data-sandbox-save]')!.click();
    await settle();
    expect(ipc.createSandbox).toHaveBeenCalledWith({
      name: 'Workstation Sandbox',
      url: 'https://sandbox.example.com/',
      description: 'Kasm browser workspace',
      displayMode: 'embedded',
      agentTools: [],
      releaseTools: [],
    });
    // The setup is gone and the saved sandbox is on screen, tested again before its frame.
    expect(q('[data-sandbox-setup]')).toBeNull();
    expect(view()).toBe('frame');
    expect(frame()!.getAttribute('src')).toBe('https://sandbox.example.com/');
  });

  it('saves a sandbox that refuses framing as "own window" and says why', async () => {
    answers['https://sandbox.example.com/'] = BLOCKED;
    await renderTab();
    q('[data-sandbox-template="vps-novnc"]')!.click();
    flushSync();
    type(field('rail-sandbox', 'url'), 'https://sandbox.example.com/');

    // Saving without pressing Test runs the test first.
    q('[data-sandbox-save]')!.click();
    await settle();
    expect(ipc.testSandboxConnection).toHaveBeenCalledWith('https://sandbox.example.com/');
    expect(ipc.testSandboxConnection.mock.invocationCallOrder[0]).toBeLessThan(
      ipc.createSandbox.mock.invocationCallOrder[0],
    );
    expect(ipc.createSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://sandbox.example.com/', displayMode: 'window' }),
    );
    expect(view()).toBe('window');
    expect(frame()).toBeNull();
    expect(q('[data-sandbox-open-window]')).not.toBeNull();
  });

  it('does not save an unreachable or invalid address without being told to', async () => {
    answers['https://sandbox.example.com/'] = DOWN;
    await renderTab();
    q('[data-sandbox-template="custom"]')!.click();
    flushSync();
    type(field('rail-sandbox', 'name'), 'Workstation Sandbox');

    // The custom card starts with the scheme only.
    q('[data-sandbox-save]')!.click();
    await settle();
    expect(text(q('#rail-sandbox-url-error'))).toContain('http:// or https://');
    type(field('rail-sandbox', 'url'), 'javascript:void(0)');
    q('[data-sandbox-save]')!.click();
    await settle();
    expect(q('#rail-sandbox-url-error')).not.toBeNull();
    expect(ipc.testSandboxConnection).not.toHaveBeenCalled();
    expect(ipc.createSandbox).not.toHaveBeenCalled();

    type(field('rail-sandbox', 'url'), 'https://sandbox.example.com/');
    q('[data-sandbox-save]')!.click();
    await settle();
    expect(q('[data-sandbox-test-result]')!.getAttribute('data-sandbox-test-result')).toBe('unreachable');
    expect(ipc.createSandbox).not.toHaveBeenCalled();
    expect(text(q('[data-sandbox-save]'))).toBe('Save anyway');

    q('[data-sandbox-save]')!.click();
    await settle();
    expect(ipc.createSandbox).toHaveBeenCalledTimes(1);
    // Saved, and the tab says it is not answering instead of showing a blank frame.
    expect(view()).toBe('unreachable');
    expect(frame()).toBeNull();
  });
});

describe('Sandbox tab with a sandbox', () => {
  it('tests the address before it mounts the frame', async () => {
    store = [MAIN];
    let release: (result: SandboxProbeResult) => void = () => {};
    ipc.testSandboxConnection.mockImplementationOnce(
      () => new Promise<SandboxProbeResult>((resolve) => (release = resolve)),
    );
    await renderTab();
    expect(view()).toBe('checking');
    expect(frame()).toBeNull();
    expect(q('[data-sandbox-reachability]')!.getAttribute('data-sandbox-reachability')).toBe('checking');

    release(probe(MAIN.url));
    await settle();
    expect(view()).toBe('frame');
    const iframe = frame()!;
    expect(iframe.getAttribute('src')).toBe('https://sandbox.example.com/');
    // The framed page cannot navigate the Iris window away.
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(q('[data-sandbox-reachability]')!.getAttribute('data-sandbox-reachability')).toBe('reachable');
    // One sandbox: its name, no selector.
    expect(q('[data-sandbox-selector]')).toBeNull();
  });

  it('explains instead of framing when the sandbox is down, and retries', async () => {
    store = [MAIN];
    answers[MAIN.url] = DOWN;
    await renderTab();
    expect(view()).toBe('unreachable');
    expect(frame()).toBeNull();
    expect(text(q('[data-sandbox-view]'))).toContain('Could not connect');

    answers = {};
    q('[data-sandbox-retry]')!.click();
    await settle();
    expect(view()).toBe('frame');
  });

  it('explains instead of framing when the sandbox now refuses to be framed', async () => {
    store = [MAIN];
    answers[MAIN.url] = BLOCKED;
    await renderTab();
    expect(view()).toBe('blocked');
    expect(frame()).toBeNull();
    expect(text(q('[data-sandbox-view]'))).toContain('X-Frame-Options: DENY');

    q('[data-sandbox-open-window]')!.click();
    await settle();
    expect(ipc.openSandboxWindow).toHaveBeenCalledWith(expect.objectContaining({ id: MAIN.id }));

    buttonByText('Always use its own window').click();
    await settle();
    expect(ipc.updateSandbox).toHaveBeenCalledWith(MAIN.id, expect.objectContaining({ displayMode: 'window' }));
    expect(view()).toBe('window');
  });

  it('never frames a saved address that is not http or https', async () => {
    store = [{ ...MAIN, url: 'javascript:void(0)' }];
    await renderTab();
    expect(view()).toBe('invalid');
    expect(frame()).toBeNull();
    expect(ipc.testSandboxConnection).not.toHaveBeenCalled();
    expect(action('window')!.disabled).toBe(true);
    expect(action('external')!.disabled).toBe(true);
  });

  it('Disconnect unmounts the frame and Connect brings it back', async () => {
    store = [MAIN];
    await renderTab();
    expect(frame()).not.toBeNull();

    action('disconnect')!.click();
    flushSync();
    expect(frame()).toBeNull();
    expect(view()).toBe('disconnected');
    expect(action('reload')!.disabled).toBe(true);

    q('[data-sandbox-connect]')!.click();
    await settle();
    expect(view()).toBe('frame');
  });

  it('keeps the frame while another tab is shown, unless told to disconnect', async () => {
    store = [MAIN];
    const { props } = await renderTab();
    const first = frame();
    expect(first).not.toBeNull();

    props.active = false;
    await settle();
    expect(frame()).toBe(first);
    props.active = true;
    await settle();
    expect(frame()).toBe(first);

    const keep = q<HTMLInputElement>('[data-sandbox-keep-alive]')!;
    expect(keep.checked).toBe(true);
    keep.click();
    flushSync();
    props.active = false;
    await settle();
    expect(frame()).toBeNull();

    // Coming back reconnects what leaving disconnected.
    props.active = true;
    await settle();
    expect(view()).toBe('frame');
  });

  it('Reload loads the frame again, and the other buttons act on the sandbox', async () => {
    store = [MAIN];
    const { calls } = await renderTab();
    const first = frame();

    action('reload')!.click();
    await settle();
    expect(frame()).not.toBeNull();
    expect(frame()).not.toBe(first);

    action('wide')!.click();
    expect(calls.wide).toBe(1);
    action('window')!.click();
    action('external')!.click();
    await settle();
    expect(ipc.openSandboxWindow).toHaveBeenCalledWith(expect.objectContaining({ id: MAIN.id }));
    expect(ipc.openSandboxExternally).toHaveBeenCalledWith(expect.objectContaining({ id: MAIN.id }));
    action('settings')!.click();
    expect(calls.settings).toEqual(['sandboxes']);
  });

  it('has no width button while the rail covers the window', async () => {
    store = [MAIN];
    await renderTab({ rail: null });
    expect(action('wide')).toBeNull();
    expect(action('reload')).not.toBeNull();
  });

  it('offers a selector for several sandboxes and switches between them', async () => {
    store = [MAIN, SECOND];
    await renderTab();
    const selector = q<HTMLSelectElement>('[data-sandbox-selector]')!;
    expect([...selector.options].map((o) => o.textContent)).toEqual(['Workstation Sandbox', 'Second Sandbox']);
    expect(frame()!.getAttribute('src')).toBe(MAIN.url);

    selector.value = SECOND.id;
    selector.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(ipc.testSandboxConnection).toHaveBeenLastCalledWith(SECOND.url);
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);
  });

  it('switches to the sandbox an agent started using, also while Disconnect is on', async () => {
    store = [MAIN, SECOND];
    await renderTab();
    expect(frame()!.getAttribute('src')).toBe(MAIN.url);

    showSandbox(SECOND.id);
    await settle();
    expect(q<HTMLSelectElement>('[data-sandbox-selector]')!.value).toBe(SECOND.id);
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);

    action('disconnect')!.click();
    flushSync();
    expect(frame()).toBeNull();
    showSandbox(SECOND.id);
    await settle();
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);
  });

  it('opens on the sandbox an agent started using while the rail was closed', async () => {
    store = [MAIN, SECOND];
    showSandbox(SECOND.id);
    await renderTab();
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);
  });

  it('leaves nothing waiting for a later mount when asked only for a mounted tab', async () => {
    store = [MAIN, SECOND];
    // The tab is not mounted: the request is dropped instead of reaching the next mount,
    // which may be for another chat session.
    showSandbox(SECOND.id, { onlyIfMounted: true });
    await renderTab();
    expect(frame()!.getAttribute('src')).toBe(MAIN.url);

    // Mounted, it switches at once.
    showSandbox(SECOND.id, { onlyIfMounted: true });
    await settle();
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);
  });

  it('shows an action that failed', async () => {
    store = [MAIN];
    ipc.openSandboxWindow.mockRejectedValueOnce({ message: 'The sandbox window could not be opened.', fields: [] });
    await renderTab();
    action('window')!.click();
    await settle();
    expect(text(q('[role="alert"]'))).toBe('The sandbox window could not be opened.');
  });
});

describe('Sandbox tab across chat sessions', () => {
  const A = 'agent-alpha:session-a';
  const B = 'agent-alpha:session-b';

  /** The rail and the real Sandbox tab, fed the way the app feeds them. */
  async function renderRail(open = false, tab: RightRailTabId = 'artifacts') {
    let state = initialRailState(open, tab);
    let key = A;
    const props = $state({
      open: false,
      width: 420,
      tab: 'artifacts' as RightRailTabId,
      unloadedTabs: [] as RightRailTabId[],
      context: { session: null } as RightRailContext,
      bodies: { browser: async () => ({ default: SandboxBrowserTab }) },
      onWidthChange: () => {},
      onTabChange: (next: RightRailTabId) => rail.set(true, next),
      onTabReselect: (next: RightRailTabId) => rail.set(true, next),
      onClose: () => rail.set(false),
    });
    const apply = () => {
      const shown = shownRail(state, key);
      props.open = shown.open;
      props.tab = shown.tab;
      props.unloadedTabs = usesSandbox(state, key) ? [] : [SANDBOX_TAB];
      props.context = {
        session: null,
        sandboxSelection: {
          selectedId: selectedSandboxId(state, key),
          onSelect: (id) => {
            state = selectSandbox(state, key, id);
            apply();
          },
        },
      };
    };
    const rail = {
      set(nextOpen: boolean, nextTab: RightRailTabId | null = null) {
        state = setRail(state, key, nextOpen, nextTab);
        apply();
      },
      /** What `advanceRun` does with the steps of the agent of a session. */
      agent(session: string, runId: string, call: SandboxCall) {
        const followed = followAgentCalls(state, session, runId, session === key, [call]);
        state = followed.state;
        apply();
        if (followed.show) showSandbox(followed.show, { onlyIfMounted: true });
      },
      async show(session: string) {
        key = session;
        apply();
        await settle();
      },
    };
    apply();
    mounted.push(mount(RightRailFrame, { target: document.body, props }));
    await settle();
    return rail;
  }

  const railEl = () => q('[data-right-rail]');
  const tabEl = (id: RightRailTabId) => q<HTMLButtonElement>(`#right-rail-tab-${id}`)!;
  const selectedTab = () => q('[role="tab"][aria-selected="true"]')?.id ?? null;

  it('is open only in the session it was opened in, and comes back with the same sandbox', async () => {
    store = [MAIN, SECOND];
    const rail = await renderRail();
    expect(railEl()).toBeNull();

    // Session A: open the Sandbox and choose the second sandbox.
    rail.set(true, SANDBOX_TAB);
    await settle();
    const selector = q<HTMLSelectElement>('[data-sandbox-selector]')!;
    selector.value = SECOND.id;
    selector.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);

    // Session B: no rail, no Sandbox tab body, no frame.
    await rail.show(B);
    expect(railEl()).toBeNull();
    expect(q('[data-sandbox-tab]')).toBeNull();
    expect(frame()).toBeNull();

    // Back in A: the Sandbox tab, on the same sandbox.
    await rail.show(A);
    expect(selectedTab()).toBe('right-rail-tab-browser');
    expect(q<HTMLSelectElement>('[data-sandbox-selector]')!.value).toBe(SECOND.id);
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);

    // A session that is new starts closed.
    await rail.show('agent-alpha:session-new');
    expect(railEl()).toBeNull();
    expect(frame()).toBeNull();
  });

  it('gives a session without it the rail on its other tab, with the Sandbox unloaded', async () => {
    store = [MAIN];
    const rail = await renderRail(true, 'files');
    tabEl('browser').click();
    await settle();
    expect(frame()).not.toBeNull();

    await rail.show(B);
    expect(selectedTab()).toBe('right-rail-tab-files');
    expect(q('[data-sandbox-tab]')).toBeNull();
    expect(frame()).toBeNull();

    await rail.show(A);
    expect(selectedTab()).toBe('right-rail-tab-browser');
    expect(frame()!.getAttribute('src')).toBe(MAIN.url);
  });

  it('keeps the frame behind another tab in the session that uses it', async () => {
    store = [MAIN];
    const rail = await renderRail();
    rail.set(true, SANDBOX_TAB);
    await settle();
    const first = frame();
    expect(first).not.toBeNull();

    tabEl('files').click();
    await settle();
    expect(selectedTab()).toBe('right-rail-tab-files');
    expect(frame()).toBe(first);

    // Another session shows Files too, without the frame.
    await rail.show(B);
    expect(selectedTab()).toBe('right-rail-tab-files');
    expect(frame()).toBeNull();
  });

  it('is cleared by closing the rail in that session', async () => {
    store = [MAIN];
    const rail = await renderRail();
    rail.set(true, SANDBOX_TAB);
    await settle();
    expect(frame()).not.toBeNull();

    q<HTMLButtonElement>('[data-close]')!.click();
    await settle();
    expect(railEl()).toBeNull();

    await rail.show(B);
    await rail.show(A);
    expect(railEl()).toBeNull();
    expect(frame()).toBeNull();
    // Another tab opened there loads no sandbox behind it.
    rail.set(true, 'files');
    await settle();
    expect(selectedTab()).toBe('right-rail-tab-files');
    expect(q('[data-sandbox-tab]')).toBeNull();
    expect(frame()).toBeNull();
  });

  const USE = (sandboxId: string): SandboxCall => ({ kind: 'use', sandboxId });
  const RELEASE: SandboxCall = { kind: 'release', sandboxIds: [MAIN.id, SECOND.id] };

  it('closes the tab an agent opened when that agent gives the sandbox back', async () => {
    store = [MAIN, SECOND];
    const rail = await renderRail(true, 'files');
    rail.agent(A, 'run-1', USE(MAIN.id));
    await settle();
    expect(frame()!.getAttribute('src')).toBe(MAIN.url);

    // The next reply uses the other sandbox: the mounted tab switches, and stays the agent's.
    rail.agent(A, 'run-2', USE(SECOND.id));
    await settle();
    expect(frame()!.getAttribute('src')).toBe(SECOND.url);

    rail.agent(A, 'run-2', RELEASE);
    await settle();
    expect(selectedTab()).toBe('right-rail-tab-files');
    expect(q('[data-sandbox-tab]')).toBeNull();
    expect(frame()).toBeNull();
  });

  it('keeps the tab an agent opened once the user has clicked it', async () => {
    store = [MAIN];
    const rail = await renderRail();
    rail.agent(A, 'run-1', USE(MAIN.id));
    await settle();
    const shown = frame();
    tabEl('browser').click();
    await settle();
    rail.agent(A, 'run-1', RELEASE);
    await settle();
    expect(shown).not.toBeNull();
    expect(frame()).toBe(shown);
  });

  it('is gone on coming back when the agent gave the sandbox back meanwhile', async () => {
    store = [MAIN];
    const rail = await renderRail();
    rail.agent(A, 'run-1', USE(MAIN.id));
    await rail.show(B);
    rail.agent(A, 'run-1', RELEASE);
    await rail.show(A);
    expect(railEl()).toBeNull();
    expect(frame()).toBeNull();
  });

  it('reopens from the toolbar button on the Sandbox, for the session on screen only', async () => {
    store = [MAIN];
    const rail = await renderRail();
    rail.set(true, SANDBOX_TAB);
    await settle();
    rail.set(false);
    await settle();

    // The button (no tab named) opens the tab used last: here, in session B.
    await rail.show(B);
    rail.set(true);
    await settle();
    expect(selectedTab()).toBe('right-rail-tab-browser');
    expect(frame()).not.toBeNull();

    await rail.show(A);
    expect(railEl()).toBeNull();
    expect(frame()).toBeNull();
  });
});

describe('An open list of sandboxes after missed events', () => {
  it.each([
    ['the Sandbox tab', () => renderTab()],
    ['Settings', () => renderSection()],
  ])('is read again in %s', async (_where, render) => {
    store = [MAIN];
    await render();
    expect(document.body.innerHTML).toContain(MAIN.name);
    store = [{ ...MAIN, name: 'Renamed elsewhere' }];
    missed.forEach((fn) => fn());
    await settle();
    expect(document.body.innerHTML).toContain('Renamed elsewhere');

    // One that cannot be read leaves the list as it is.
    ipc.listSandboxes.mockRejectedValueOnce(new Error('offline'));
    missed.forEach((fn) => fn());
    await settle();
    expect(document.body.innerHTML).toContain('Renamed elsewhere');
    for (const component of mounted.splice(0)) unmount(component);
    expect(missed.size).toBe(0);
  });
});

describe('Settings → Sandboxes', () => {
  const row = (id: string) => q(`[data-sandbox-row="${id}"]`)!;

  it('shows the guided setup while nothing is configured, and adds a sandbox through it', async () => {
    await renderSection();
    expect(q('[data-sandbox-setup]')).not.toBeNull();
    expect(q('[data-sandbox-add]')).toBeNull();

    q('[data-sandbox-template="local-docker"]')!.click();
    flushSync();
    q('[data-sandbox-save]')!.click();
    await settle();
    expect(ipc.testSandboxConnection).toHaveBeenCalledWith('http://localhost:6901');
    expect(ipc.createSandbox).toHaveBeenCalledWith({
      name: 'Local Docker Browser',
      url: 'http://localhost:6901',
      description: 'Browser in Docker on this computer',
      displayMode: 'embedded',
      agentTools: [],
      releaseTools: [],
    });
    expect(q('[data-sandbox-setup]')).toBeNull();
    expect(text(q('[data-sandbox-name]', row('local-docker-browser')))).toBe('Local Docker Browser');
    expect(q('[data-sandbox-add]')).not.toBeNull();
  });

  it('adds another sandbox from the button, and Cancel closes the setup', async () => {
    store = [MAIN];
    await renderSection();
    expect(q('[data-sandbox-setup]')).toBeNull();
    q('[data-sandbox-add]')!.click();
    flushSync();
    expect(q('[data-sandbox-setup]')).not.toBeNull();
    buttonByText('Cancel').click();
    flushSync();
    expect(q('[data-sandbox-setup]')).toBeNull();
  });

  it('edits a sandbox after testing its new address', async () => {
    store = [MAIN];
    answers['https://sandbox.example.com/desk/'] = BLOCKED;
    await renderSection();
    q('[data-sandbox-edit]', row(MAIN.id))!.click();
    flushSync();
    const prefix = `settings-sandbox-${MAIN.id}`;
    expect(field(prefix, 'name')!.value).toBe('Workstation Sandbox');
    type(field(prefix, 'url'), 'https://sandbox.example.com/desk/');
    type(field(prefix, 'description'), '');

    q('[data-sandbox-save]', row(MAIN.id))!.click();
    await settle();
    expect(ipc.updateSandbox).toHaveBeenCalledWith(MAIN.id, {
      name: 'Workstation Sandbox',
      url: 'https://sandbox.example.com/desk/',
      description: null,
      displayMode: 'window',
      agentTools: [],
      releaseTools: [],
    });
    expect(q('[data-sandbox-form]')).toBeNull();
    expect(text(row(MAIN.id))).toContain('https://sandbox.example.com/desk/');
    expect(q('[data-sandbox-mode]', row(MAIN.id))!.getAttribute('data-sandbox-mode')).toBe('window');
    // The reason of the test the save followed stays on the row.
    expect(text(q('[data-sandbox-test-result]', row(MAIN.id)))).toContain('X-Frame-Options: DENY');
  });

  it('saves the agent tools typed into the form and shows them when editing again', async () => {
    store = [{ ...MAIN, agentTools: ['remote_browser'], releaseTools: ['remote_release'] }];
    await renderSection();
    buttonByText('Edit').click();
    flushSync();
    const tools = field(`settings-sandbox-${MAIN.id}`, 'agent-tools');
    expect(tools!.value).toBe('remote_browser');
    type(tools, 'remote_browser, remote_computer');
    const release = field(`settings-sandbox-${MAIN.id}`, 'release-tools');
    expect(release!.value).toBe('remote_release');
    type(release, 'remote_release, remote_done');
    q('[data-sandbox-save]')!.click();
    await settle();
    expect(ipc.updateSandbox).toHaveBeenCalledWith(
      MAIN.id,
      expect.objectContaining({
        agentTools: ['remote_browser', 'remote_computer'],
        releaseTools: ['remote_release', 'remote_done'],
      }),
    );
  });

  it('shows what Rust refuses next to its field', async () => {
    store = [MAIN];
    ipc.updateSandbox.mockRejectedValueOnce({
      message: 'Another sandbox already uses this name.',
      fields: [{ field: 'name', message: 'Another sandbox already uses this name.' }],
    });
    await renderSection();
    q('[data-sandbox-edit]', row(MAIN.id))!.click();
    flushSync();
    q('[data-sandbox-save]', row(MAIN.id))!.click();
    await settle();
    expect(text(q(`#settings-sandbox-${MAIN.id}-name-error`))).toBe('Another sandbox already uses this name.');
    expect(q('[data-sandbox-form]')).not.toBeNull();
  });

  it('renames a sandbox, refusing an empty or taken name', async () => {
    store = [MAIN, SECOND];
    await renderSection();
    q('[data-sandbox-rename]', row(MAIN.id))!.click();
    flushSync();
    const input = q<HTMLInputElement>(`#sandbox-rename-${MAIN.id}`)!;
    expect(input.value).toBe('Workstation Sandbox');

    type(input, 'second sandbox');
    buttonByText('Save name').click();
    await settle();
    expect(text(q(`#sandbox-rename-${MAIN.id}-error`))).toBe('Another sandbox already uses this name.');
    expect(ipc.renameSandbox).not.toHaveBeenCalled();

    type(input, '  Main desk ');
    buttonByText('Save name').click();
    await settle();
    expect(ipc.renameSandbox).toHaveBeenCalledWith(MAIN.id, 'Main desk');
    expect(text(q('[data-sandbox-name]', row(MAIN.id)))).toBe('Main desk');
    expect(q(`#sandbox-rename-${MAIN.id}`)).toBeNull();
  });

  it('removes a sandbox only after the confirmation', async () => {
    store = [MAIN, SECOND];
    await renderSection();
    q('[data-sandbox-remove]', row(MAIN.id))!.click();
    await settle();
    const dialog = q('[role="alertdialog"]')!;
    expect(text(dialog)).toContain('Remove sandbox?');
    expect(text(dialog)).toContain('Workstation Sandbox');
    buttonByText('Cancel', dialog).click();
    await settle();
    expect(ipc.removeSandbox).not.toHaveBeenCalled();
    expect(row(MAIN.id)).not.toBeNull();

    q('[data-sandbox-remove]', row(MAIN.id))!.click();
    await settle();
    buttonByText('Remove', q('[role="alertdialog"]')!).click();
    await settle();
    expect(ipc.removeSandbox).toHaveBeenCalledWith(MAIN.id);
    expect(q(`[data-sandbox-row="${MAIN.id}"]`)).toBeNull();
    expect(q(`[data-sandbox-row="${SECOND.id}"]`)).not.toBeNull();
  });

  it('tests a saved sandbox, stores the display it works out and says so', async () => {
    store = [MAIN];
    answers[MAIN.url] = BLOCKED;
    await renderSection();
    q('[data-sandbox-row-test]', row(MAIN.id))!.click();
    await settle();
    expect(ipc.updateSandbox).toHaveBeenCalledWith(MAIN.id, expect.objectContaining({ displayMode: 'window' }));
    const result = q('[data-sandbox-test-result]', row(MAIN.id))!;
    expect(text(result)).toContain('X-Frame-Options: DENY');
    expect(q('[data-sandbox-mode-changed]', result)!.getAttribute('data-sandbox-mode-changed')).toBe('window');
    expect(q('[data-sandbox-mode]', row(MAIN.id))!.getAttribute('data-sandbox-mode')).toBe('window');

    // Unreachable: the result is shown and nothing is changed.
    ipc.updateSandbox.mockClear();
    answers[MAIN.url] = DOWN;
    q('[data-sandbox-row-test]', row(MAIN.id))!.click();
    await settle();
    expect(q('[data-sandbox-test-result]', row(MAIN.id))!.getAttribute('data-sandbox-test-result')).toBe('unreachable');
    expect(ipc.updateSandbox).not.toHaveBeenCalled();
  });
});
