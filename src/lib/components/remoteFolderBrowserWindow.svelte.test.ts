// @vitest-environment jsdom
/**
 * Mounted RemoteFolderBrowser tests covering virtual windowing (count-based DOM guards),
 * small-list bypass, phone row-height adaptation, session-local navigation caching,
 * explicit refresh bypass, and error/retry recovery.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FolderHost, FolderListingOutcome } from '../projectFolder';
import { REMOTE_FOLDER_CACHE_TTL_MS, REMOTE_FOLDER_VIRTUAL_THRESHOLD } from '../remoteFolderWindow';
import RemoteFolderBrowser from './RemoteFolderBrowser.svelte';

const ipc = vi.hoisted(() => ({
  pickLocalFolder: vi.fn(),
  inspectFolder: vi.fn(),
  listHostFolders: vi.fn(),
  getFolderStartDir: vi.fn(),
  rememberFolderParent: vi.fn(),
}));
vi.mock('../projectFolderIpc', () => ipc);

const HOST_A: FolderHost = {
  id: 'host-remote-a',
  name: 'Host Remote A',
  baseUrl: 'https://remote-a.example.test:8642',
};
const HOST_B: FolderHost = {
  id: 'host-remote-b',
  name: 'Host Remote B',
  baseUrl: 'https://remote-b.example.test:8642',
};

function makeListing(path: string, count: number, prefix = 'dir', truncated = false): FolderListingOutcome {
  const parts = path.split('/').filter(Boolean);
  const name = parts[parts.length - 1] || '/';
  const parent = parts.length <= 1 ? (path === '/' ? null : '/') : '/' + parts.slice(0, -1).join('/');
  return {
    status: 'ok',
    message: null,
    listing: {
      path,
      name,
      parent,
      separator: '/',
      home: '/home/demo',
      roots: ['/'],
      entries: Array.from({ length: count }, (_, i) => {
        const folder = `${prefix}-${String(i).padStart(4, '0')}`;
        return { name: folder, path: `${path === '/' ? '' : path}/${folder}` };
      }),
      truncated,
      git: { isRepo: false, isRoot: false, branch: null },
    },
  };
}

const mounted: Array<Record<string, unknown>> = [];

async function settle() {
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
}

function mountBrowser(props: {
  host?: FolderHost;
  startPath?: string;
  onSelect?: ReturnType<typeof vi.fn>;
  onCancel?: ReturnType<typeof vi.fn>;
  onUnavailable?: ReturnType<typeof vi.fn>;
} = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const fullProps = {
    host: props.host ?? HOST_A,
    startPath: props.startPath ?? '/workspace/big',
    onSelect: props.onSelect ?? vi.fn(),
    onCancel: props.onCancel ?? vi.fn(),
    onUnavailable: props.onUnavailable ?? vi.fn(),
  };
  mounted.push(mount(RemoteFolderBrowser as never, { target, props: fullProps } as never));
  flushSync();
  return { target, ...fullProps };
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.getFolderStartDir.mockResolvedValue(null);
});

afterEach(() => {
  for (const comp of mounted.splice(0)) unmount(comp);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('RemoteFolderBrowser virtual windowing', () => {
  it('bypasses virtualization completely at and below 80 folders with zero spacers', async () => {
    for (const count of [25, REMOTE_FOLDER_VIRTUAL_THRESHOLD]) {
      ipc.listHostFolders.mockResolvedValueOnce(makeListing('/workspace/small', count));
      const { target } = mountBrowser({ startPath: '/workspace/small' });
      await settle();

      const rows = target.querySelectorAll('[role="listitem"]');
      expect(rows.length).toBe(count);
      expect(target.querySelectorAll('[data-folder-spacer]').length).toBe(0);
      expect(rows[0].getAttribute('aria-setsize')).toBeNull();
      expect(rows[0].getAttribute('aria-posinset')).toBeNull();
      for (const comp of mounted.splice(0)) unmount(comp);
      document.body.innerHTML = '';
    }
  });

  it('keeps mounted DOM rows O(viewport) for 2,000 folders (count-based guard)', async () => {
    ipc.listHostFolders.mockResolvedValueOnce(makeListing('/workspace/big', 2000, 'project-folder', true));
    const { target } = mountBrowser();
    await settle();

    const rows = target.querySelectorAll('[role="listitem"]');
    // Viewport 224px / 26px = 9 visible + 8 overscan below = 17 rows at scrollTop=0.
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(30);
    expect(target.querySelectorAll('*').length).toBeLessThan(300);
    expect(rows[0].getAttribute('aria-setsize')).toBe('2000');
    expect(rows[0].getAttribute('aria-posinset')).toBe('1');

    const bottomSpacer = target.querySelector<HTMLElement>('[data-folder-spacer="bottom"]');
    expect(bottomSpacer).not.toBeNull();
    expect(bottomSpacer?.getAttribute('aria-hidden')).toBe('true');
    expect(target.textContent).toContain('Only the first 2000 folders are listed.');
  });

  it('scrolls to row #1,950, opens it, resets scroll, and selects the folder', async () => {
    const targetPath = '/workspace/big/project-folder-1950';
    ipc.listHostFolders.mockImplementation(async (_host: string, path: string) => {
      if (path === targetPath) return makeListing(targetPath, 4, 'sub');
      return makeListing('/workspace/big', 2000, 'project-folder', true);
    });
    const { target, onSelect } = mountBrowser();
    await settle();

    const listEl = target.querySelector<HTMLDivElement>('[role="list"]')!;
    listEl.scrollTop = 1950 * 26 - 60;
    listEl.dispatchEvent(new Event('scroll'));
    flushSync();

    const rows = [...target.querySelectorAll<HTMLButtonElement>('[role="listitem"] button')];
    expect(rows.length).toBeLessThanOrEqual(30);
    const targetBtn = rows.find((b) => b.textContent?.trim() === 'project-folder-1950');
    expect(targetBtn).toBeDefined();
    expect(target.querySelector('[data-folder-spacer="top"]')).not.toBeNull();

    targetBtn!.click();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenLastCalledWith(HOST_A.id, targetPath, false);
    expect(listEl.scrollTop).toBe(0);
    expect(target.querySelectorAll('[role="listitem"]').length).toBe(4);

    const selectBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Select this folder',
    )!;
    selectBtn.click();
    expect(onSelect).toHaveBeenCalledWith(targetPath);
  });

  it('adapts spacer math to 44px phone touch rows via measured row height', async () => {
    const roHolder: { cb: ResizeObserverCallback | null } = { cb: null };
    vi.stubGlobal(
      'ResizeObserver',
      function FakeResizeObserver(cb: ResizeObserverCallback) {
        roHolder.cb = cb;
        return { observe() {}, unobserve() {}, disconnect() {} };
      },
    );
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'listitem') {
        return { height: 44, width: 380, top: 0, left: 0, right: 380, bottom: 44, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    ipc.listHostFolders.mockResolvedValueOnce(makeListing('/workspace/big', 2000, 'project-folder', true));
    const { target } = mountBrowser();
    await settle();

    // Trigger ResizeObserver update as layout settles.
    roHolder.cb?.([], {} as ResizeObserver);
    flushSync();

    const listEl = target.querySelector<HTMLDivElement>('[role="list"]')!;
    listEl.scrollTop = 1950 * 44 - 44;
    listEl.dispatchEvent(new Event('scroll'));
    flushSync();

    const names = [...target.querySelectorAll<HTMLButtonElement>('[role="listitem"] button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(names).toContain('project-folder-1950');
    expect(names.length).toBeLessThanOrEqual(26);
  });
});

describe('RemoteFolderBrowser session cache and invalidation', () => {
  it('serves Up navigation from cache with zero extra RPCs, and refreshes on active breadcrumb click', async () => {
    let revision = 1;
    ipc.listHostFolders.mockImplementation(async (_host: string, path: string) => {
      if (path === '/workspace/big/dir-0000') return makeListing(path, 3, 'child');
      const out = makeListing('/workspace/big', 120, 'dir');
      if (revision >= 2 && out.listing) {
        out.listing.entries.unshift({ name: 'aaa-created-folder', path: '/workspace/big/aaa-created-folder' });
      }
      return out;
    });
    const { target } = mountBrowser();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenCalledTimes(1);

    // Navigate into child (RPC #2).
    target.querySelector<HTMLButtonElement>('[role="listitem"] button')!.click();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenCalledTimes(2);

    // Click Up one level -> served from session cache (still 2 RPCs!).
    revision = 2;
    target.querySelector<HTMLButtonElement>('button[aria-label="Up one level"]')!.click();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenCalledTimes(2);
    expect(target.textContent).toContain('dir-0000');
    expect(target.textContent).not.toContain('aaa-created-folder');

    // Click the current location breadcrumb -> bypasses cache and fetches fresh listing (RPC #3).
    const activeCrumb = target.querySelector<HTMLButtonElement>('nav button[aria-current="location"]')!;
    activeCrumb.click();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenCalledTimes(3);
    expect(target.textContent).toContain('aaa-created-folder');
  });

  it('re-fetches after the cache TTL expires', async () => {
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    ipc.listHostFolders.mockImplementation(async (_host: string, path: string) =>
      path === '/workspace/big/dir-0000' ? makeListing(path, 2, 'child') : makeListing('/workspace/big', 100, 'dir'),
    );
    const { target } = mountBrowser();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenCalledTimes(1);

    target.querySelector<HTMLButtonElement>('[role="listitem"] button')!.click();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenCalledTimes(2);

    // Advance past TTL and navigate Up -> must re-fetch.
    now += REMOTE_FOLDER_CACHE_TTL_MS + 1;
    target.querySelector<HTMLButtonElement>('button[aria-label="Up one level"]')!.click();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenCalledTimes(3);
  });

  it('never caches errors and recovers cleanly on Try again or child retry', async () => {
    let firstCalls = 0;
    ipc.listHostFolders.mockImplementation(async (_host: string, path: string) => {
      firstCalls += 1;
      if (firstCalls === 1) {
        return { status: 'unreachable', message: 'Host offline.', listing: null };
      }
      if (path === '/workspace/big/dir-0000' && firstCalls === 3) {
        return { status: 'denied', message: null, listing: null };
      }
      if (path === '/workspace/big/dir-0000') {
        return makeListing(path, 2, 'ok-child');
      }
      return makeListing('/workspace/big', 10, 'dir');
    });

    const { target } = mountBrowser();
    await settle();
    expect(target.textContent).toContain('Host offline.');

    const retryBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Try again',
    )!;
    retryBtn.click();
    await settle();
    expect(target.textContent).toContain('dir-0000');

    // Child fails once -> parent stays visible and alert shows.
    target.querySelector<HTMLButtonElement>('[role="listitem"] button')!.click();
    await settle();
    expect(target.textContent).toContain('access is denied');
    expect(target.textContent).toContain('dir-0000');

    // Clicking same child retries instead of returning cached failure.
    target.querySelector<HTMLButtonElement>('[role="listitem"] button')!.click();
    await settle();
    expect(target.textContent).toContain('ok-child-0000');
    expect(target.textContent).not.toContain('access is denied');
  });

  it('clears cache on host switch and ignores late responses after unmount', async () => {
    const late: { resolve: ((v: FolderListingOutcome) => void) | null } = { resolve: null };
    ipc.listHostFolders.mockImplementation(async (hostId: string, path: string) => {
      if (hostId === HOST_B.id) {
        return new Promise<FolderListingOutcome>((resolve) => {
          late.resolve = resolve;
        });
      }
      return makeListing(path || '/workspace/big', 12, 'host-a');
    });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const props = $state({
      host: HOST_A,
      startPath: '/workspace/big',
      onSelect: vi.fn(),
      onCancel: vi.fn(),
      onUnavailable: vi.fn(),
    });
    const comp = mount(RemoteFolderBrowser as never, { target, props } as never);
    mounted.push(comp);
    flushSync();
    await settle();
    expect(target.textContent).toContain('host-a-0000');

    // Switch host -> fetches HOST_B fresh instead of hitting HOST_A cache.
    props.host = HOST_B;
    flushSync();
    await settle();
    expect(ipc.listHostFolders).toHaveBeenLastCalledWith(HOST_B.id, '/workspace/big', false);

    // Unmount mid-load and settle late response without error.
    unmount(comp);
    mounted.pop();
    late.resolve?.(makeListing('/workspace/big', 5, 'host-b'));
    await settle();
  });
});
