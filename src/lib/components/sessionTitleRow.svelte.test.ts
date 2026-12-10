// @vitest-environment jsdom
/**
 * One sidebar session row while its name is being written, while it shows a stand-in, and
 * when it asks for a name because it came on screen.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NAMING_PLACEHOLDER } from '../sessionTitles';
import type { SessionSummary } from '../types';
import SidebarSessionRow from './SidebarSessionRow.svelte';

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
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
    gitBranch: 'main',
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

/** A stand-in for the browser's observer: the test decides when a row is seen. */
class FakeObserver {
  static instances: FakeObserver[] = [];
  observed: Element[] = [];
  disconnected = false;
  constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    FakeObserver.instances.push(this);
  }
  observe(el: Element) {
    this.observed.push(el);
  }
  disconnect() {
    this.disconnected = true;
  }
  show(visible: boolean) {
    this.callback([{ isIntersecting: visible }]);
  }
}

let mounted: Record<string, unknown> | null = null;

function render(
  overrides: Partial<SessionSummary>,
  opts: { renaming?: boolean; onNeedsTitle?: ((session: SessionSummary) => void) | null } = {},
) {
  document.body.innerHTML = '';
  mounted = mount(SidebarSessionRow, {
    target: document.body,
    props: {
      session: session(overrides),
      selected: false,
      busy: false,
      density: 'comfortable',
      showAgent: true,
      showProject: true,
      renaming: opts.renaming ?? false,
      onSelect: () => {},
      onPinToggle: () => {},
      onOpenMenu: () => {},
      onCommitRename: () => {},
      onCancelRename: () => {},
      onNeedsTitle: opts.onNeedsTitle ?? null,
    },
  });
  flushSync();
  const rowButton = document.querySelector<HTMLButtonElement>('button[title]');
  const title = rowButton?.querySelector<HTMLElement>('span.truncate') ?? null;
  return { rowButton, title };
}

beforeEach(() => {
  FakeObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeObserver);
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('session row while it is being named', () => {
  it('shows the quiet placeholder, not a title', () => {
    const { rowButton, title } = render({ title: NAMING_PLACEHOLDER, titlePending: true });
    expect(title?.dataset.titleState).toBe('naming');
    expect(title?.classList.contains('title-naming')).toBe(true);
    expect(title?.textContent).toContain(NAMING_PLACEHOLDER);
    expect(title?.textContent).not.toContain('Untitled session');
    // Screen readers hear what is happening, not the ellipsis.
    expect(title?.querySelector('.sr-only')?.textContent).toBe('Naming this session');
    expect(rowButton?.title.split('\n')[0]).toBe('Naming this session…');
  });

  it('does not sweep the placeholder of a working session', () => {
    const { title } = render({
      title: NAMING_PLACEHOLDER,
      titlePending: true,
      status: 'running',
      activity: 'writing',
    });
    expect(title?.classList.contains('title-naming')).toBe(true);
    expect(title?.classList.contains('title-sweep')).toBe(false);
  });

  it('marks a stand-in title and shows it as text', () => {
    const { title } = render({ title: 'Fix the login page', titleProvisional: true });
    expect(title?.dataset.titleState).toBe('provisional');
    expect(title?.textContent?.trim()).toBe('Fix the login page');
    expect(title?.classList.contains('title-naming')).toBe(false);
  });

  it('carries no title state once the session is named', () => {
    const { title } = render({ title: 'Login redirect loop' });
    expect(title?.dataset.titleState).toBeUndefined();
  });

  it('starts a rename from an empty field while the placeholder shows', () => {
    render({ title: NAMING_PLACEHOLDER, titlePending: true }, { renaming: true });
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Session title"]')?.value).toBe('');
    render({ title: 'Fix the login page', titleProvisional: true }, { renaming: true });
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Session title"]')?.value).toBe(
      'Fix the login page',
    );
  });
});

describe('session row that still needs a name', () => {
  it('asks once, and only when the row is actually seen', () => {
    const onNeedsTitle = vi.fn();
    render({ titleWanted: true, titleProvisional: true }, { onNeedsTitle });
    expect(FakeObserver.instances).toHaveLength(1);
    const observer = FakeObserver.instances[0];
    expect(observer.observed).toHaveLength(1);
    // Mounted but off screen: nothing is asked.
    observer.show(false);
    expect(onNeedsTitle).not.toHaveBeenCalled();
    observer.show(true);
    expect(onNeedsTitle).toHaveBeenCalledTimes(1);
    expect(observer.disconnected).toBe(true);
  });

  it('keeps one observer while the session details change, and reports the latest session', () => {
    const onNeedsTitle = vi.fn();
    const props = $state({
      session: session({ titleWanted: true, titleProvisional: true }),
      selected: false,
      busy: false,
      density: 'comfortable' as const,
      showAgent: true,
      showProject: true,
      renaming: false,
      onSelect: () => {},
      onPinToggle: () => {},
      onOpenMenu: () => {},
      onCommitRename: () => {},
      onCancelRename: () => {},
      onNeedsTitle,
    });
    mounted = mount(SidebarSessionRow, { target: document.body, props });
    flushSync();
    expect(FakeObserver.instances).toHaveLength(1);
    props.session = session({ titleWanted: true, titleProvisional: true, messageCount: 5 });
    flushSync();
    expect(FakeObserver.instances).toHaveLength(1);
    expect(FakeObserver.instances[0].disconnected).toBe(false);
    FakeObserver.instances[0].show(true);
    expect(onNeedsTitle).toHaveBeenCalledTimes(1);
    expect(onNeedsTitle.mock.calls[0][0].messageCount).toBe(5);
  });

  it('does not watch a row whose session has a name', () => {
    render({ title: 'Login redirect loop' }, { onNeedsTitle: vi.fn() });
    expect(FakeObserver.instances).toHaveLength(0);
  });

  it('does not watch when nobody listens', () => {
    render({ titleWanted: true });
    expect(FakeObserver.instances).toHaveLength(0);
  });
});
