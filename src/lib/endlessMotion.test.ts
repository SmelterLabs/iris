// @vitest-environment jsdom
/**
 * Endless animations are opt-in (`data-step-motion`) and moved by one slow timer.
 * jsdom has no animations, so these are stand-ins that count how often they are moved:
 * that count is what the cost follows. A static audit also checks every infinite CSS
 * animation in `src/` so new animations explicitly choose stepped or smooth motion.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tauriMock = vi.hoisted(() => ({
  isTauri: false,
  visible: true,
  minimized: false,
  listeners: new Map<string, (event: { payload: boolean }) => void>(),
}));

vi.mock('./transport', () => ({
  isTauriRuntime: () => tauriMock.isTauri,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, cb: (event: { payload: boolean }) => void) => {
    tauriMock.listeners.set(name, cb);
    return () => {
      tauriMock.listeners.delete(name);
    };
  }),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isVisible: async () => tauriMock.visible,
    isMinimized: async () => tauriMock.minimized,
  }),
}));

import { STEP_MOTION_ATTR, stepEndlessAnimations, WINDOW_VISIBLE_EVENT } from './endlessMotion';

class FakeAnimation {
  playState = 'running';
  moves: number[] = [];
  private time: number;
  effect: { getComputedTiming: () => { iterations: number }; target?: Element };

  constructor(iterations = Infinity, startedAt = 0, target?: Element) {
    this.time = startedAt;
    this.effect = { getComputedTiming: () => ({ iterations }), target };
  }
  get currentTime() {
    return this.time;
  }
  set currentTime(value: number) {
    this.time = value;
    this.moves.push(value);
  }
  pause() {
    this.playState = 'paused';
  }
  cancel() {
    this.playState = 'idle';
  }
}

/** An element whose animations have just started, as the browser tells it. */
function start(animations: FakeAnimation[], opts: { optIn?: boolean | 'off'; parent?: Element } = {}) {
  const el = document.createElement('div');
  if (opts.optIn === true) el.setAttribute(STEP_MOTION_ATTR, '');
  if (opts.optIn === 'off') el.setAttribute(STEP_MOTION_ATTR, 'off');
  el.getAnimations = () => animations as unknown as Animation[];
  (opts.parent ?? document.body).append(el);
  el.dispatchEvent(new Event('animationstart', { bubbles: true }));
  return el;
}

function setDocumentVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

let teardown: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  tauriMock.isTauri = false;
  tauriMock.visible = true;
  tauriMock.minimized = false;
  tauriMock.listeners.clear();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

afterEach(() => {
  teardown?.();
  teardown = undefined;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('endless animations', () => {
  it('move 10 times a second when opted in, at their normal speed', () => {
    teardown = stepEndlessAnimations();
    const spinner = new FakeAnimation();
    start([spinner], { optIn: true });
    expect(spinner.playState).toBe('paused');
    vi.advanceTimersByTime(1000);
    expect(spinner.moves).toHaveLength(10);
    expect(spinner.currentTime).toBeGreaterThan(850);
    expect(spinner.currentTime).toBeLessThanOrEqual(1000);
  });

  it('leaves unrelated infinite animations completely untouched without opt-in', () => {
    teardown = stepEndlessAnimations();
    const unrelated = new FakeAnimation();
    start([unrelated], { optIn: false });
    expect(unrelated.playState).toBe('running');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(unrelated.moves).toHaveLength(0);
  });

  it('steps descendants inside an opted-in host, unless a closer ancestor opts out', () => {
    teardown = stepEndlessAnimations();
    const host = document.createElement('span');
    host.setAttribute(STEP_MOTION_ATTR, '');
    document.body.append(host);

    const iconPart = new FakeAnimation();
    start([iconPart], { parent: host });
    expect(iconPart.playState).toBe('paused');

    const smoothChild = new FakeAnimation();
    start([smoothChild], { optIn: 'off', parent: host });
    expect(smoothChild.playState).toBe('running');

    // Even if the host itself dispatches animationstart and getAnimations({ subtree: true })
    // returns an animation targeting an opted-out child, that child stays smooth.
    const optedOutEl = document.createElement('span');
    optedOutEl.setAttribute(STEP_MOTION_ATTR, 'off');
    host.append(optedOutEl);
    const subtreeOptOut = new FakeAnimation(Infinity, 0, optedOutEl);
    host.getAnimations = () => [subtreeOptOut] as unknown as Animation[];
    host.dispatchEvent(new Event('animationstart', { bubbles: true }));
    expect(subtreeOptOut.playState).toBe('running');
  });

  it('share one timer, which ends with the last of them', () => {
    teardown = stepEndlessAnimations();
    const rows = Array.from({ length: 50 }, () => new FakeAnimation());
    rows.forEach((row) => start([row], { optIn: true }));
    expect(vi.getTimerCount()).toBe(1);
    rows.slice(1).forEach((row) => row.cancel());
    vi.advanceTimersByTime(1000);
    expect(rows[0].moves).toHaveLength(10);
    expect(rows[1].moves).toHaveLength(0);
    rows[0].cancel();
    vi.advanceTimersByTime(100);
    expect(vi.getTimerCount()).toBe(0);

    const later = new FakeAnimation();
    start([later], { optIn: true });
    vi.advanceTimersByTime(1000);
    expect(later.moves).toHaveLength(10);
  });

  it('keep the distance between two that start apart', () => {
    teardown = stepEndlessAnimations();
    const [first, second] = [new FakeAnimation(Infinity, 0), new FakeAnimation(Infinity, 350)];
    start([first, second], { optIn: true });
    vi.advanceTimersByTime(5000);
    expect(second.currentTime - first.currentTime).toBeCloseTo(350);
  });

  it('leaves an animation that ends to the browser, and starts no timer for it', () => {
    teardown = stepEndlessAnimations();
    const fade = new FakeAnimation(1);
    start([fade], { optIn: true });
    expect(fade.playState).toBe('running');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops the timer while the document is hidden and resumes cleanly when visible', () => {
    teardown = stepEndlessAnimations();
    const spinner = new FakeAnimation();
    start([spinner], { optIn: true });
    vi.advanceTimersByTime(300);
    expect(spinner.moves).toHaveLength(3);

    setDocumentVisibility('hidden');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(spinner.moves).toHaveLength(3);

    // New animations starting while hidden are paused immediately without starting a timer.
    const startedWhileHidden = new FakeAnimation();
    start([startedWhileHidden], { optIn: true });
    expect(startedWhileHidden.playState).toBe('paused');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2000);
    expect(startedWhileHidden.moves).toHaveLength(0);

    const beforeResume = spinner.currentTime;
    setDocumentVisibility('visible');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(200);
    expect(spinner.moves).toHaveLength(5);
    expect(startedWhileHidden.moves).toHaveLength(2);
    // Resuming does not jump forward by the 7 seconds spent hidden.
    expect(spinner.currentTime - beforeResume).toBeLessThanOrEqual(250);
  });

  it('stops stepping when desktop host reports window minimised or hidden to tray', async () => {
    tauriMock.isTauri = true;
    teardown = stepEndlessAnimations();
    await vi.waitFor(() => expect(tauriMock.listeners.has(WINDOW_VISIBLE_EVENT)).toBe(true));

    const spinner = new FakeAnimation();
    start([spinner], { optIn: true });
    vi.advanceTimersByTime(500);
    expect(spinner.moves).toHaveLength(5);

    // Desktop WebView2 keeps document.visibilityState === 'visible', but host emits false.
    tauriMock.listeners.get(WINDOW_VISIBLE_EVENT)!({ payload: false });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(spinner.moves).toHaveLength(5);

    // Restoring the window resumes stepping.
    tauriMock.listeners.get(WINDOW_VISIBLE_EVENT)!({ payload: true });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(500);
    expect(spinner.moves).toHaveLength(10);
  });

  it('starts paused when desktop launches hidden in the tray', async () => {
    tauriMock.isTauri = true;
    tauriMock.visible = false;
    teardown = stepEndlessAnimations();
    const spinner = new FakeAnimation();
    start([spinner], { optIn: true });
    // Initial startup query resolves to hidden and immediately stops the timer.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    vi.advanceTimersByTime(3000);
    expect(spinner.moves).toHaveLength(0);

    tauriMock.listeners.get(WINDOW_VISIBLE_EVENT)!({ payload: true });
    vi.advanceTimersByTime(300);
    expect(spinner.moves).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Static policy audit: every infinite CSS animation in `src/` must explicitly
// declare whether it is stepped (`data-step-motion`) or left smooth.
// ---------------------------------------------------------------------------

async function readSourceFiles(): Promise<Map<string, string>> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
    readdirSync: (path: string, options: { recursive: true }) => string[];
    readFileSync: (path: string, encoding: 'utf8') => string;
  };
  const out = new Map<string, string>();
  for (const name of fs.readdirSync('src', { recursive: true })) {
    const rel = name.replace(/\\/g, '/');
    if ((rel.endsWith('.svelte') || rel.endsWith('.css')) && !rel.includes('.test.')) {
      out.set(rel, fs.readFileSync(`src/${rel}`, 'utf8'));
    }
  }
  return out;
}

type MotionPolicy = 'stepped' | 'smooth';

/**
 * Explicit choice for every CSS `animation: ... infinite` rule in `src/`.
 * Long-lived working/status animations use `'stepped'` (and must carry `data-step-motion`);
 * short-lived manual retry/refresh spinners use `'smooth'` (and must not carry it).
 */
const CSS_INFINITE_POLICY: Record<string, MotionPolicy> = {
  'app.css:iris-activity-spin': 'stepped',
  'app.css:iris-title-naming': 'stepped',
  'theme/glass.css:iris-file-spin': 'smooth',
  'lib/components/BackgroundTaskRow.svelte:iris-task-spin': 'stepped',
  'lib/components/ModelLogo.svelte:iris-model-logo-orbit': 'stepped',
  'lib/components/ModelLogo.svelte:iris-model-logo-breathe': 'stepped',
  'lib/components/ModelPickerPopover.svelte:iris-picker-turn': 'smooth',
  'lib/components/OfflineBanner.svelte:retry-spin': 'smooth',
  'lib/components/SessionStatusSymbol.svelte:status-blink': 'stepped',
  'lib/components/SessionStatusSymbol.svelte:status-spin': 'stepped',
  'lib/components/SessionStatusSymbol.svelte:status-lobe': 'stepped',
  'lib/components/SessionStatusSymbol.svelte:status-crank': 'stepped',
  'lib/components/SessionStatusSymbol.svelte:status-pencil': 'stepped',
  'lib/components/SessionStatusSymbol.svelte:status-scribble': 'stepped',
  'lib/components/SidebarSessionRow.svelte:title-sweep': 'stepped',
  'lib/components/SidebarSessionRow.svelte:title-naming': 'stepped',
  'lib/components/SidebarSessionRow.svelte:row-tasks': 'stepped',
  'lib/components/SidebarSessionRow.svelte:iris-subagent-orbit': 'stepped',
  'lib/components/SubagentStatusDot.svelte:iris-worker-dot-pulse': 'stepped',
  'lib/components/SubagentStreamPane.svelte:iris-stream-breathe': 'stepped',
  'lib/components/SubagentStreamPane.svelte:iris-stream-spin': 'stepped',
  'lib/components/WorkingPane.svelte:iris-working-spin': 'stepped',
};

/** Global CSS classes in `src/app.css` that are stepped at every call site. */
const GLOBAL_STEPPED_CLASSES = ['iris-activity-spinner', 'iris-title-naming'];

/** Explicit choice for Tailwind `animate-spin` / `animate-pulse` utilities in `.svelte` files. */
const TAILWIND_INFINITE_POLICY: Record<string, MotionPolicy> = {
  'App.svelte': 'stepped',
  'lib/components/AttachmentChips.svelte': 'smooth',
  'lib/components/AttachmentPreviewDialog.svelte': 'smooth',
  'lib/components/ChatJobsChip.svelte': 'stepped',
  'lib/components/ChatWorkspace.svelte': 'stepped',
  'lib/components/CronsWorkspace.svelte': 'smooth',
  'lib/components/DeployBanner.svelte': 'stepped',
  'lib/components/DownloadToast.svelte': 'stepped',
  'lib/components/RemoteFolderBrowser.svelte': 'smooth',
  'lib/components/ScreenshotPicker.svelte': 'smooth',
  'lib/components/SessionSidebar.svelte': 'smooth',
  'lib/components/StatusBar.svelte': 'smooth',
  'lib/components/VoiceControl.svelte': 'stepped',
  'lib/settings/sections/AboutSection.svelte': 'smooth',
  'lib/settings/sections/VoiceSection.svelte': 'smooth',
};

describe('infinite animation policy audit', () => {
  it('requires every CSS infinite animation in src/ to explicitly choose stepped or smooth', async () => {
    const files = await readSourceFiles();
    const found = new Map<string, string>();
    const cssInfiniteRe = /animation(?:-iteration-count)?\s*:([^;\n}]+\binfinite\b[^;\n}]*)/g;

    for (const [rel, text] of files) {
      if (!text.includes('infinite')) continue;
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const match of stripped.matchAll(cssInfiniteRe)) {
        const value = match[1].trim();
        const animName = value.split(/\s+/)[0];
        found.set(`${rel}:${animName}`, rel);
      }
    }

    const actualKeys = [...found.keys()].sort();
    const expectedKeys = Object.keys(CSS_INFINITE_POLICY).sort();
    expect(
      actualKeys,
      'Every CSS `infinite` animation in src/ must be registered in CSS_INFINITE_POLICY as stepped (with data-step-motion) or smooth.',
    ).toEqual(expectedKeys);

    // Every component file with a stepped CSS animation must carry `data-step-motion`,
    // and smooth-only component files must not.
    for (const [key, policy] of Object.entries(CSS_INFINITE_POLICY)) {
      const rel = key.split(':')[0];
      if (!rel.endsWith('.svelte')) continue;
      const text = files.get(rel) ?? '';
      if (policy === 'stepped') {
        expect(text, `${rel} must opt in with ${STEP_MOTION_ATTR}`).toContain(STEP_MOTION_ATTR);
      } else {
        expect(text, `${rel} is smooth and must not carry ${STEP_MOTION_ATTR}`).not.toContain(STEP_MOTION_ATTR);
      }
    }

    // Every element using a stepped global CSS class must carry `data-step-motion`.
    for (const [rel, text] of files) {
      if (!rel.endsWith('.svelte')) continue;
      for (const cls of GLOBAL_STEPPED_CLASSES) {
        if (!text.includes(cls)) continue;
        const tagRe = new RegExp(`<[a-zA-Z][^>]*\b${cls}\b[^>]*>`, 'g');
        for (const match of text.matchAll(tagRe)) {
          expect(match[0], `${rel} uses .${cls} without ${STEP_MOTION_ATTR}`).toContain(STEP_MOTION_ATTR);
        }
      }
    }
  });

  it('requires every Tailwind animate-spin / animate-pulse in src/ to choose stepped or smooth', async () => {
    const files = await readSourceFiles();
    const found: string[] = [];
    const twInfiniteRe = /\b(?:[a-z-]+:)*animate-(?:spin|pulse)\b/;
    for (const [rel, text] of files) {
      if (!rel.endsWith('.svelte')) continue;
      if (twInfiniteRe.test(text)) {
        found.push(rel);
      }
    }
    expect(
      found.sort(),
      'Every Svelte file using Tailwind animate-spin/animate-pulse must be registered in TAILWIND_INFINITE_POLICY.',
    ).toEqual(Object.keys(TAILWIND_INFINITE_POLICY).sort());

    for (const [rel, policy] of Object.entries(TAILWIND_INFINITE_POLICY)) {
      const text = files.get(rel) ?? '';
      if (policy === 'stepped') {
        expect(text, `${rel} must opt in with ${STEP_MOTION_ATTR}`).toContain(STEP_MOTION_ATTR);
      } else {
        expect(text, `${rel} is smooth and must not carry ${STEP_MOTION_ATTR}`).not.toContain(STEP_MOTION_ATTR);
      }
    }
  });
});
