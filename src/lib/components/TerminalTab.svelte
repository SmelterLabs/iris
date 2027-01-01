<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';
  import { menuTarget, type MenuEntry } from '../contextMenu.svelte';
  import { readClipboardText } from '../contextMenus/clipboard';
  import { shellTabMenuItems, terminalMenuItems } from '../contextMenus/terminal';
  import { railRequests, terminalInputText, withoutControls } from '../railRequests.svelte';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { matchesShortcut } from '../shortcuts';
  import {
    TERMINAL_THEME_TOKENS,
    exitNotice,
    fencedCodeBlock,
    terminalStartFolder,
    terminalTabTitle,
    terminalThemeFrom,
    type TerminalTheme,
    type TerminalThemeKey,
  } from '../terminal';
  import {
    onTerminalData,
    onTerminalExit,
    terminalAvailable,
    terminalKill,
    terminalResize,
    terminalSpawn,
    terminalWrite,
  } from '../terminalIpc';
  import { THEME_ATTRIBUTE } from '../theme.svelte';
  import RightRailIcon from './RightRailIcon.svelte';

  /**
   * The Terminal tab of the right rail: interactive shells on this computer, one per
   * sub-tab, each starting in the folder of the session open in the chat.
   *
   * The frame mounts this component the first time the Terminal tab is shown and unmounts
   * it when the rail closes. Nothing runs before the mount: the terminal library is imported
   * here, on mount, and a shell is started only for a sub-tab that is on screen. Closing a
   * sub-tab ends its shell at once, and unmounting ends them all.
   */
  let { active, context }: RightRailTabProps = $props();

  type XtermModule = typeof import('@xterm/xterm');
  type FitModule = typeof import('@xterm/addon-fit');
  type Terminal = InstanceType<XtermModule['Terminal']>;
  type FitAddon = InstanceType<FitModule['FitAddon']>;

  interface ShellTab {
    key: number;
    title: string;
    /** Folder asked for; null is the home folder. */
    folder: string | null;
    /** Folder and program the shell really started with, once known. */
    detail: string;
    /** Id of the running shell in the backend; null before it started and after it ended. */
    ptyId: string | null;
    state: 'starting' | 'running' | 'exited' | 'failed';
    error: string | null;
    hasSelection: boolean;
  }

  interface TerminalAppearance {
    theme: TerminalTheme;
    themeSignature: string;
    contrast: number;
    fontFamily: string;
  }

  interface View {
    term: Terminal;
    fit: FitAddon;
    applied: {
      themeSignature: string;
      contrast: number;
      fontFamily: string;
    };
  }

  let phase = $state<'loading' | 'ready' | 'unavailable' | 'failed'>('loading');
  let tabs = $state<ShellTab[]>([]);
  let activeKey = $state<number | null>(null);

  const activeTab = $derived(tabs.find((tab) => tab.key === activeKey) ?? null);
  const session = $derived(context.session);
  const sessionIsLocal = $derived(context.sessionIsLocal ?? true);
  const startFolder = $derived(terminalStartFolder(session, sessionIsLocal));
  const canSend = $derived(Boolean(context.insertIntoComposer));

  let xterm: XtermModule | null = null;
  let fitAddon: FitModule | null = null;
  let destroyed = false;
  let nextKey = 1;
  const unlisten: Array<() => void> = [];
  const views = new Map<number, View>();
  /** Running shell id → sub-tab key. */
  const keyByPty = new Map<string, number>();
  /** Output and exits that arrived before the answer that names their shell. */
  const earlyData = new Map<string, string[]>();
  const earlyExit = new Map<string, number | null>();
  /** Shells this tab has ended; what they still send is dropped. */
  const ended = new Set<string>();

  function findTab(key: number): ShellTab | undefined {
    return tabs.find((tab) => tab.key === key);
  }

  // --- Theme --------------------------------------------------------------------------
  const terminalThemeKeys = Object.keys(TERMINAL_THEME_TOKENS) as TerminalThemeKey[];
  const uniqueThemeTokens = [...new Set(Object.values(TERMINAL_THEME_TOKENS))];
  const HEX_6_RE = /^#([0-9a-f]{6})$/i;
  const HEX_3_RE = /^#([0-9a-f]{3})$/i;
  const RGB_SPACE_RE = /^rgb\(\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s*\/\s*(0(?:\.\d{1,2})?|1(?:\.0{1,2})?|\.\d{1,2}))?\s*\)$/i;
  const RGB_COMMA_RE = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0(?:\.\d{1,2})?|1(?:\.0{1,2})?|\.\d{1,2}))?\s*\)$/i;

  /**
   * Fast-path exact CSSOM serialization for literal hex and integer rgb/rgba tokens (covering
   * every token in Dusk and Morning without touching the DOM). Returns null for any expression
   * that needs CSS resolution (`var(...)`, `color-mix(...)`, `oklch(...)`, named colors, etc.).
   */
  function parseLiteralRgbColor(raw: string): string | null {
    const hex6 = HEX_6_RE.exec(raw);
    if (hex6) {
      const n = parseInt(hex6[1], 16);
      return `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
    }
    const hex3 = HEX_3_RE.exec(raw);
    if (hex3) {
      const h = hex3[1];
      return `rgb(${parseInt(h[0] + h[0], 16)}, ${parseInt(h[1] + h[1], 16)}, ${parseInt(h[2] + h[2], 16)})`;
    }
    const rgb = RGB_SPACE_RE.exec(raw) ?? RGB_COMMA_RE.exec(raw);
    if (!rgb) return null;
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    if (r > 255 || g > 255 || b > 255) return null;
    if (rgb[4] === undefined) return `rgb(${r}, ${g}, ${b})`;
    const a = Number(rgb[4]);
    return a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  /**
   * Resolve CSS color expressions in one batched style recalculation by building a detached
   * hidden container with one swatch per token, attaching once, reading all computed colors,
   * and removing it immediately so no probe nodes stay on the root element.
   */
  function probeTokenColors(tokens: readonly string[], resolved: Map<string, string>) {
    const container = document.createElement('span');
    container.hidden = true;
    const swatches: Array<[string, HTMLSpanElement]> = [];
    for (const token of tokens) {
      const swatch = document.createElement('span');
      swatch.style.color = `var(${token})`;
      container.appendChild(swatch);
      swatches.push([token, swatch]);
    }
    document.documentElement.appendChild(container);
    try {
      for (const [token, swatch] of swatches) {
        resolved.set(token, getComputedStyle(swatch).color);
      }
    } finally {
      container.remove();
    }
  }

  /** Programs choose colours for a dark terminal; on Morning those too pale to read are darkened. */
  function currentContrast(): number {
    return document.documentElement.getAttribute(THEME_ATTRIBUTE) === 'morning' ? 4.5 : 1;
  }

  function currentFont(rootStyle: CSSStyleDeclaration = getComputedStyle(document.documentElement)): string {
    return rootStyle.getPropertyValue('--font-mono').trim();
  }

  function readAppearance(): TerminalAppearance {
    const rootStyle = getComputedStyle(document.documentElement);
    const forcedColors =
      typeof window.matchMedia === 'function' && window.matchMedia('(forced-colors: active)').matches;
    const resolved = new Map<string, string>();
    const needsProbe: string[] = [];
    for (const token of uniqueThemeTokens) {
      const raw = rootStyle.getPropertyValue(token).trim();
      if (!raw) continue;
      const direct = forcedColors ? null : parseLiteralRgbColor(raw);
      if (direct) resolved.set(token, direct);
      else needsProbe.push(token);
    }
    if (needsProbe.length > 0) {
      probeTokenColors(needsProbe, resolved);
    }
    const theme = terminalThemeFrom((token) => resolved.get(token) ?? '');
    const themeSignature = terminalThemeKeys.map((key) => theme[key] ?? '').join('\0');
    return {
      theme,
      themeSignature,
      contrast: currentContrast(),
      fontFamily: currentFont(rootStyle),
    };
  }

  /** The terminal measures its cells once, when it opens, so its font must be there by then. */
  async function loadFont() {
    const family = currentFont();
    if (!family || !document.fonts) return;
    const faces = ['', 'bold ', 'italic '].map((style) => document.fonts.load(`${style}13px ${family}`));
    // Without the font the terminal still works, in the next one of the list.
    await Promise.allSettled(faces);
  }

  function applyTheme() {
    if (views.size === 0) return;
    const next = readAppearance();
    for (const view of views.values()) {
      if (view.applied.themeSignature !== next.themeSignature) {
        view.term.options.theme = next.theme;
        view.applied.themeSignature = next.themeSignature;
      }
      if (view.applied.contrast !== next.contrast) {
        view.term.options.minimumContrastRatio = next.contrast;
        view.applied.contrast = next.contrast;
      }
      if (next.fontFamily && view.applied.fontFamily !== next.fontFamily) {
        view.term.options.fontFamily = next.fontFamily;
        view.applied.fontFamily = next.fontFamily;
      }
    }
  }

  /** Re-read the tokens whenever the page's theme can have changed. */
  function watchTheme() {
    if (typeof MutationObserver !== 'undefined') {
      const observer = new MutationObserver(applyTheme);
      // Themes change `data-theme` and `class`, never `:root` inline styles (which carry
      // unrelated layout properties such as keyboard inset offsets).
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [THEME_ATTRIBUTE, 'class'],
      });
      unlisten.push(() => observer.disconnect());
    }
    if (typeof window.matchMedia === 'function') {
      for (const query of ['(prefers-color-scheme: dark)', '(prefers-contrast: more)']) {
        const media = window.matchMedia(query);
        media.addEventListener?.('change', applyTheme);
        unlisten.push(() => media.removeEventListener?.('change', applyTheme));
      }
    }
  }

  // --- Start-up -----------------------------------------------------------------------
  async function start() {
    if (!terminalAvailable()) {
      phase = 'unavailable';
      return;
    }
    phase = 'loading';
    try {
      const [terminalModule, fitModule] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/xterm/css/xterm.css'),
      ]);
      xterm = terminalModule;
      fitAddon = fitModule;
      // Listening before the first shell starts, so none of its output is missed.
      const stops = await Promise.all([onTerminalData(handleData), onTerminalExit(handleExit)]);
      if (destroyed) {
        for (const stop of stops) stop();
        return;
      }
      unlisten.push(...stops);
      await loadFont();
      if (destroyed) return;
      watchTheme();
    } catch {
      if (!destroyed) phase = 'failed';
      return;
    }
    phase = 'ready';
    openShell();
  }

  onMount(() => {
    void start();
  });

  onDestroy(() => {
    destroyed = true;
    for (const stop of unlisten) stop();
    // Closing the rail ends every shell of this tab.
    for (const tab of tabs) endShell(tab);
  });

  // --- Sub-tabs -----------------------------------------------------------------------
  function openShell() {
    if (phase !== 'ready') return;
    const folder = startFolder;
    const key = nextKey++;
    tabs.push({
      key,
      title: terminalTabTitle(folder, tabs.map((tab) => tab.title)),
      folder,
      detail: folder ?? 'Home folder',
      ptyId: null,
      state: 'starting',
      error: null,
      hasSelection: false,
    });
    activeKey = key;
  }

  function endShell(tab: ShellTab) {
    const id = tab.ptyId;
    if (!id) return;
    tab.ptyId = null;
    keyByPty.delete(id);
    ended.add(id);
    void terminalKill(id).catch(() => {});
  }

  function closeTab(key: number) {
    const index = tabs.findIndex((tab) => tab.key === key);
    if (index < 0) return;
    endShell(tabs[index]);
    tabs.splice(index, 1);
    if (activeKey === key) {
      activeKey = (tabs[index] ?? tabs[index - 1])?.key ?? null;
    }
  }

  function retryTab(key: number) {
    closeTab(key);
    openShell();
  }

  function selectTab(key: number) {
    activeKey = key;
  }

  function handleStripKeydown(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const index = tabs.findIndex((tab) => tab.key === activeKey);
    if (index < 0) return;
    let next = index;
    if (e.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Delete') {
      e.preventDefault();
      closeTab(tabs[index].key);
      return;
    } else return;
    e.preventDefault();
    activeKey = tabs[next].key;
    document.getElementById(`terminal-subtab-${activeKey}`)?.focus();
  }

  // --- Backend events -----------------------------------------------------------------
  function handleData({ id, data }: { id: string; data: string }) {
    const key = keyByPty.get(id);
    if (key !== undefined) {
      views.get(key)?.term.write(data);
    } else if (!ended.has(id)) {
      const kept = earlyData.get(id) ?? [];
      kept.push(data);
      earlyData.set(id, kept);
    }
  }

  function handleExit({ id, exitCode }: { id: string; exitCode: number | null }) {
    const key = keyByPty.get(id);
    if (key === undefined) {
      if (!ended.has(id)) earlyExit.set(id, exitCode);
      ended.delete(id);
      return;
    }
    keyByPty.delete(id);
    const tab = findTab(key);
    if (!tab) return;
    tab.ptyId = null;
    tab.state = 'exited';
    // Dim text on its own line, below whatever the shell printed last.
    views.get(key)?.term.write(`\r\n\u001b[2m${exitNotice(exitCode)}\u001b[0m\r\n`);
  }

  // --- One terminal per sub-tab -------------------------------------------------------
  function fitView(node: HTMLElement, view: View) {
    // A hidden terminal has no size to fit to; it is fitted when it is shown again.
    if (node.clientWidth === 0 || node.clientHeight === 0) return;
    try {
      view.fit.fit();
    } catch {
      // The terminal was disposed between the size change and this call.
    }
  }

  function copySelection(term: Terminal): boolean {
    const text = term.getSelection();
    if (!text) return false;
    void navigator.clipboard?.writeText(text).catch(() => {});
    term.clearSelection();
    return true;
  }

  /** Keys the terminal must not turn into input. Returning false leaves them to the page. */
  function handleTerminalKey(term: Terminal, e: KeyboardEvent): boolean {
    if (e.type !== 'keydown') return true;
    if (matchesShortcut(e, 'app.toggleRightRail')) return false;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    // Copy: with text selected, Ctrl+C copies instead of interrupting the shell.
    if (mod && !e.altKey && key === 'c' && (e.shiftKey || term.hasSelection())) {
      if (copySelection(term)) e.preventDefault();
      return false;
    }
    // Paste: left to the webview, whose paste event the terminal turns into input.
    if (mod && !e.altKey && key === 'v') return false;
    return true;
  }

  async function startShell(key: number, term: Terminal) {
    const tab = findTab(key);
    if (!tab) return;
    try {
      const asked = { cols: term.cols, rows: term.rows };
      const spawned = await terminalSpawn({ cwd: tab.folder, ...asked });
      const current = findTab(key);
      if (!current || destroyed) {
        // The sub-tab was closed while its shell was starting.
        ended.add(spawned.id);
        earlyData.delete(spawned.id);
        earlyExit.delete(spawned.id);
        void terminalKill(spawned.id).catch(() => {});
        return;
      }
      keyByPty.set(spawned.id, key);
      current.ptyId = spawned.id;
      current.state = 'running';
      current.detail = `${spawned.cwd} · ${spawned.shell}`;
      if (spawned.conpty) term.options.windowsPty = { backend: 'conpty' };
      for (const data of earlyData.get(spawned.id) ?? []) term.write(data);
      earlyData.delete(spawned.id);
      if (earlyExit.has(spawned.id)) {
        const exitCode = earlyExit.get(spawned.id) ?? null;
        earlyExit.delete(spawned.id);
        handleExit({ id: spawned.id, exitCode });
      }
      // The terminal may have been resized while the shell was starting.
      if (current.ptyId && (term.cols !== asked.cols || term.rows !== asked.rows)) {
        void terminalResize(spawned.id, term.cols, term.rows).catch(() => {});
      }
    } catch (err) {
      const failed = findTab(key);
      if (!failed) return;
      failed.state = 'failed';
      failed.error = typeof err === 'string' && err ? err : 'The shell could not be started.';
    }
  }

  /** Svelte action: the terminal of the sub-tab `key`, living as long as its element. */
  function terminalView(node: HTMLElement, key: number) {
    if (!xterm || !fitAddon) return {};
    const appearance = readAppearance();
    const term = new xterm.Terminal({
      allowTransparency: true,
      cursorBlink: true,
      fontSize: 13,
      scrollback: 5000,
      theme: appearance.theme,
      minimumContrastRatio: appearance.contrast,
      ...(appearance.fontFamily ? { fontFamily: appearance.fontFamily } : {}),
    });
    const fit = new fitAddon.FitAddon();
    const view: View = {
      term,
      fit,
      applied: {
        themeSignature: appearance.themeSignature,
        contrast: appearance.contrast,
        fontFamily: appearance.fontFamily,
      },
    };
    term.loadAddon(fit);
    term.open(node);
    fitView(node, view);
    views.set(key, view);

    // Ctrl+V: the terminal takes the webview's paste event itself, control characters included.
    const handlePaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (withoutControls(text) === text) return;
      e.preventDefault();
      e.stopPropagation();
      pasteText(key, text);
    };
    node.addEventListener('paste', handlePaste, true);
    term.attachCustomKeyEventHandler((e) => handleTerminalKey(term, e));
    term.onData((data) => {
      const id = findTab(key)?.ptyId;
      if (id) void terminalWrite(id, data).catch(() => {});
    });
    term.onResize(({ cols, rows }) => {
      const id = findTab(key)?.ptyId;
      if (id) void terminalResize(id, cols, rows).catch(() => {});
    });
    term.onSelectionChange(() => {
      const tab = findTab(key);
      if (tab) tab.hasSelection = term.hasSelection();
    });

    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => fitView(node, view));
    observer?.observe(node);

    void startShell(key, term);
    if (untrack(() => active && activeKey === key)) term.focus();

    return {
      destroy() {
        node.removeEventListener('paste', handlePaste, true);
        observer?.disconnect();
        views.delete(key);
        term.dispose();
      },
    };
  }

  // The terminal on screen takes the keyboard when its sub-tab or the Terminal tab is shown.
  $effect(() => {
    const key = activeKey;
    if (!active || key === null) return;
    untrack(() => {
      const view = views.get(key);
      const node = document.getElementById(`terminal-view-${key}`);
      if (!view || !node) return;
      fitView(node, view);
      view.term.focus();
    });
  });

  // --- Toolbar ------------------------------------------------------------------------
  function clearShell(key: number | null) {
    if (key === null) return;
    const view = views.get(key);
    view?.term.clear();
    view?.term.focus();
  }

  function clearActive() {
    clearShell(activeKey);
  }

  function sendSelectionOf(key: number | null) {
    if (key === null || !context.insertIntoComposer) return;
    const view = views.get(key);
    const block = fencedCodeBlock(view?.term.getSelection() ?? '');
    if (!block) return;
    context.insertIntoComposer(block);
    view?.term.clearSelection();
  }

  function sendSelection() {
    sendSelectionOf(activeKey);
  }

  // --- Right-click menu ---------------------------------------------------------------
  /** Whether the shell of a sub-tab takes input: started, and not ended. */
  function isRunning(tab: ShellTab | undefined): boolean {
    return Boolean(tab?.ptyId) && tab?.state === 'running';
  }

  /**
   * Put text on the shell's command line, as the terminal's own paste does: through the
   * terminal, so a shell that asked for bracketed paste gets it and nothing runs by itself.
   */
  function pasteText(key: number, text: string) {
    const view = views.get(key);
    if (!view || !text || !isRunning(findTab(key))) return;
    view.term.paste(withoutControls(text));
    view.term.focus();
  }

  /**
   * Text sent from elsewhere in Iris. One line waits on the command line for Enter. A shell
   * that did not ask for bracketed paste runs every line but the last as it arrives, so
   * several lines are sent to such a shell only after the user agreed.
   */
  async function pasteSentText(key: number, text: string) {
    const view = views.get(key);
    if (!view || !text) return;
    const lines = text.split('\n').length;
    if (lines > 1 && !view.term.modes.bracketedPasteMode) {
      const running = lines === 2 ? 'The first line runs' : `The first ${lines - 1} lines run`;
      const confirmed = await confirmDialog({
        title: 'Run these lines in the terminal?',
        message: `This shell runs a line as soon as it arrives. ${running} at once; the last one waits for Enter.`,
        confirmLabel: 'Send',
      });
      if (!confirmed) return;
    }
    pasteText(key, text);
  }

  /** The menu's Paste. The clipboard is read by the desktop app, not by the webview. */
  async function pasteClipboard(key: number) {
    let text = '';
    try {
      text = await readClipboardText();
    } catch {
      // Nothing to paste: the clipboard could not be read.
    }
    pasteText(key, text);
  }

  /** End a shell from the menu. One that is still running is asked about first. */
  async function endShellFromMenu(key: number) {
    const tab = findTab(key);
    if (!tab) return;
    if (tab.state === 'running' || tab.state === 'starting') {
      const confirmed = await confirmDialog({
        title: 'End shell?',
        message: `${quoteSubject(tab.title, 'This shell')} will be closed and whatever is running in it stopped.`,
        confirmLabel: 'End shell',
        destructive: true,
      });
      if (!confirmed) return;
    }
    closeTab(key);
  }

  /** What a right-click on a terminal offers (`contextMenus/terminal.ts`). */
  function terminalMenu(key: number): MenuEntry[] {
    const view = views.get(key);
    const tab = findTab(key);
    if (!view || !tab) return [];
    return terminalMenuItems(
      { hasSelection: view.term.hasSelection(), running: isRunning(tab), canSend },
      {
        copy: () => {
          copySelection(view.term);
          view.term.focus();
        },
        paste: () => pasteClipboard(key),
        clear: () => clearShell(key),
        sendSelection: () => sendSelectionOf(key),
        newShell: openShell,
        endShell: () => endShellFromMenu(key),
      },
    );
  }

  function shellTabMenu(key: number): MenuEntry[] {
    const tab = findTab(key);
    if (!tab) return [];
    return shellTabMenuItems(tab.state === 'running' || tab.state === 'starting', {
      newShell: openShell,
      endShell: () => endShellFromMenu(key),
    });
  }

  // Text someone sent here (a code block's "Send to terminal") goes to the shell on screen,
  // as soon as there is one that takes input. Without one, a new shell is started for it:
  // one, and only one. If that shell does not start either, or ends at once, the text is
  // dropped rather than starting shell after shell.
  let shellOpenedForSentText = false;
  $effect(() => {
    if (!active || phase !== 'ready' || !railRequests.terminalInput) return;
    const tab = activeTab;
    const state = tab?.state ?? null;
    untrack(() => {
      if (!tab || state === 'exited' || state === 'failed') {
        if (shellOpenedForSentText) {
          shellOpenedForSentText = false;
          railRequests.takeTerminalInput();
          return;
        }
        shellOpenedForSentText = true;
        openShell();
        return;
      }
      if (state !== 'running') return;
      shellOpenedForSentText = false;
      const text = railRequests.takeTerminalInput();
      if (text) void pasteSentText(tab.key, terminalInputText(text));
    });
  });

  const sendHint = $derived(
    !canSend
      ? 'Open a session to send terminal text to its chat'
      : activeTab?.hasSelection
        ? 'Add the selected text to the message you are writing, as a code block'
        : 'Select text in the terminal first',
  );

  /** Keys typed in a terminal belong to its shell, not to the app's shortcuts. */
  function keepKeysInTerminal(e: KeyboardEvent) {
    if (!matchesShortcut(e, 'app.toggleRightRail')) e.stopPropagation();
  }
</script>

{#if phase === 'unavailable'}
  <div class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center" data-terminal-state="unavailable">
    <span class="iris-dim"><RightRailIcon name="terminal" class="h-6 w-6" /></span>
    <h2 class="text-sm font-medium iris-ink">Terminal</h2>
    <p class="max-w-[17rem] text-xs leading-relaxed iris-muted">
      The terminal runs shells on the computer Iris is installed on, so it is part of the
      desktop app only. It is not available in the browser.
    </p>
  </div>
{:else if phase === 'failed'}
  <div class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center" data-terminal-state="failed">
    <span class="iris-dim"><RightRailIcon name="terminal" class="h-6 w-6" /></span>
    <h2 class="text-sm font-medium iris-ink">Terminal</h2>
    <p class="max-w-[17rem] text-xs leading-relaxed iris-muted">The terminal could not be loaded.</p>
    <button type="button" class="iris-pill px-2.5 py-0.5 text-scaled-[11px]" onclick={() => void start()}>
      Try again
    </button>
  </div>
{:else if phase === 'loading'}
  <div class="flex flex-1 items-center justify-center p-6" data-terminal-state="loading">
    <p class="text-xs iris-dim" role="status">Loading…</p>
  </div>
{:else}
  <div class="iris-hairline-b flex h-8 shrink-0 items-center gap-1 px-1.5">
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      class="flex min-w-0 flex-1 items-center gap-px overflow-x-auto"
      role="tablist"
      aria-label="Shells"
      onkeydown={handleStripKeydown}
    >
      {#each tabs as tab (tab.key)}
        {@const selected = tab.key === activeKey}
        <div
          class="iris-rail-tab group pr-0.5 {selected ? 'iris-rail-tab-active' : ''}"
          data-terminal-subtab={tab.key}
          data-state={tab.state}
          use:menuTarget={{ label: `Shell ${tab.title}`, exclusive: true, items: () => shellTabMenu(tab.key) }}
        >
          <button
            type="button"
            role="tab"
            id="terminal-subtab-{tab.key}"
            class="max-w-[9rem] truncate outline-none"
            aria-selected={selected}
            aria-controls="terminal-view-{tab.key}"
            tabindex={selected ? 0 : -1}
            title={tab.detail}
            onclick={() => selectTab(tab.key)}
          >
            {tab.title}{tab.state === 'exited' ? ' (ended)' : ''}
          </button>
          <button
            type="button"
            class="iris-wash-hover flex h-4 w-4 items-center justify-center rounded"
            aria-label="Close {tab.title}"
            title="Close and end this shell"
            tabindex="-1"
            data-terminal-close={tab.key}
            onclick={() => closeTab(tab.key)}
          >
            <RightRailIcon name="close" class="h-2.5 w-2.5" />
          </button>
        </div>
      {/each}
      <button
        type="button"
        class="iris-wash-hover flex h-6 w-6 shrink-0 items-center justify-center rounded-md iris-dim"
        aria-label="New shell"
        title={startFolder ? `New shell in ${startFolder}` : 'New shell in your home folder'}
        data-terminal-new
        onclick={openShell}
      >
        <svg viewBox="0 0 16 16" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true">
          <path d="M8 3.5v9M3.5 8h9" />
        </svg>
      </button>
    </div>

    <div class="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        class="iris-wash-hover flex h-6 items-center rounded-md px-1.5 text-scaled-[11px] iris-dim disabled:pointer-events-none disabled:opacity-40"
        title="Clear the terminal's screen and scrollback"
        disabled={!activeTab}
        data-terminal-clear
        onclick={clearActive}
      >
        Clear
      </button>
      <button
        type="button"
        class="iris-wash-hover flex h-6 items-center rounded-md px-1.5 text-scaled-[11px] iris-dim disabled:pointer-events-none disabled:opacity-40"
        title={sendHint}
        disabled={!canSend || !activeTab?.hasSelection}
        data-terminal-send
        onclick={sendSelection}
      >
        Send selection to chat
      </button>
    </div>
  </div>

  {#if session && !sessionIsLocal}
    <p class="iris-hairline-b shrink-0 px-2.5 py-1.5 text-scaled-[11px] leading-relaxed iris-muted" data-terminal-note="remote">
      This session's agent runs on another computer. Shells opened here run on this computer
      and start in your home folder.
    </p>
  {/if}

  {#if tabs.length === 0}
    <div class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center" data-terminal-state="empty">
      <span class="iris-dim"><RightRailIcon name="terminal" class="h-6 w-6" /></span>
      <p class="max-w-[16rem] text-xs leading-relaxed iris-muted">No shell is open.</p>
      <button type="button" class="iris-pill px-2.5 py-0.5 text-scaled-[11px]" onclick={openShell}>
        New shell
      </button>
    </div>
  {/if}

  {#each tabs as tab (tab.key)}
    {@const selected = tab.key === activeKey}
    <!-- The panel only keeps a terminal's keys from the app's shortcuts; focus is the terminal's. -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_interactive_supports_focus -->
    <div
      role="tabpanel"
      aria-labelledby="terminal-subtab-{tab.key}"
      class="relative min-h-0 min-w-0 flex-1 {selected ? 'flex' : 'hidden'}"
      data-terminal-panel={tab.key}
      onkeydown={keepKeysInTerminal}
      use:menuTarget={{ label: 'Terminal', exclusive: true, items: () => terminalMenu(tab.key) }}
    >
      <div
        id="terminal-view-{tab.key}"
        class="iris-terminal-view min-h-0 min-w-0 flex-1"
        use:terminalView={tab.key}
      ></div>
      {#if tab.state === 'failed'}
        <div
          class="iris-terminal-notice absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center"
          role="alert"
        >
          <p class="max-w-[18rem] text-xs leading-relaxed iris-muted">{tab.error}</p>
          <button type="button" class="iris-pill px-2.5 py-0.5 text-scaled-[11px]" onclick={() => retryTab(tab.key)}>
            Try again
          </button>
        </div>
      {/if}
    </div>
  {/each}
{/if}

<style>
  /* One surface behind the whole terminal, margin included. The terminal library paints its
     own background inside the margin only, so those layers are made see-through here; it
     still gets the same token as its theme background, for its contrast calculations. */
  .iris-terminal-view {
    overflow: hidden;
    background: var(--glass-code-bg);
  }

  /* The fit add-on takes this padding into account when it counts columns and rows. */
  .iris-terminal-view :global(.xterm) {
    height: 100%;
    padding: 6px 0 4px 8px;
  }

  .iris-terminal-view :global(.xterm .xterm-viewport),
  .iris-terminal-view :global(.xterm .xterm-scrollable-element) {
    background-color: transparent !important;
  }

  .iris-terminal-notice {
    background: var(--glass-code-bg);
  }
</style>
