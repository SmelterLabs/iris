<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    FULL_PATH_HINT,
    cleanFolderPath,
    evaluateFolder,
    findProjectByFolder,
    folderSourceForHost,
    isAbsoluteFolderPath,
    type FolderCheck,
    type FolderHost,
    type FolderVerdict,
  } from '../projectFolder';
  import { inspectFolder, pickLocalFolder, rememberFolderParent } from '../projectFolderIpc';
  import type { ProjectConfig } from '../types';
  import RemoteFolderBrowser from './RemoteFolderBrowser.svelte';
  import SidebarIcon from './SidebarIcon.svelte';

  /**
   * The one control for choosing a folder. Every place that needs a folder path renders this
   * instead of a text field.
   *
   * - A folder on this computer is picked with the system folder dialog.
   * - A folder on another computer is picked with the in-app browser, which asks that host's
   *   gateway. A gateway that cannot list folders leaves a typed path, with a note saying why.
   * - "Enter path manually" is always there, collapsed.
   *
   * The chosen folder is checked where it lives, and the result is reported through `onVerdict`.
   */
  interface Props {
    /** Host the folder is on; null means this computer. */
    host: FolderHost | null;
    path: string;
    /** Prefix for element ids, unique on the page. */
    idPrefix: string;
    /** Configured projects, to catch a folder that already is one. Leave out to allow reuse. */
    projects?: readonly ProjectConfig[];
    /** The project being edited, which may keep its own folder. */
    excludeProjectId?: string | null;
    /** The folder as saved before; a saved folder that is not found is warned about, not refused. */
    baseline?: string | null;
    /** Title of the system folder dialog. */
    pickerTitle?: string;
    /** Shown where the folder goes while none is chosen. */
    emptyText?: string;
    /** Offer a way back to "no folder", for an optional folder. */
    clearable?: boolean;
    /** Make "Choose folder" the main button of its form, for a form that is about the folder. */
    prominent?: boolean;
    /** Hide the result line, for a caller that reports on the folder itself. */
    showStatus?: boolean;
    disabled?: boolean;
    onChange?: (path: string) => void;
    onVerdict?: (verdict: FolderVerdict) => void;
    /** Go to the project that already uses the folder. Without it only the message is shown. */
    onJump?: (project: ProjectConfig) => void;
    /** Optional extra note appended to the duplicate-folder message (e.g. active filter context). */
    duplicateHint?: ((project: ProjectConfig) => string | null) | null;
  }

  let {
    host,
    path = $bindable(''),
    idPrefix,
    projects,
    excludeProjectId = null,
    baseline = null,
    pickerTitle = 'Choose a folder',
    emptyText = 'No folder chosen',
    clearable = false,
    prominent = false,
    showStatus = true,
    disabled = false,
    onChange,
    onVerdict,
    onJump,
    duplicateHint = null,
  }: Props = $props();

  /** How long a typed path may settle before the folder is asked about. */
  const CHECK_DELAY_MS = 120;

  const source = $derived(folderSourceForHost(host));
  const hostId = $derived(host?.id ?? null);

  /** The answer about the folder in `path`; null while it is being checked. */
  let check = $state<FolderCheck | null>(null);
  let picking = $state(false);
  let pickError = $state<string | null>(null);
  let browsing = $state(false);
  /** The browser found that this host's gateway cannot list folders. */
  let browserUnavailable = $state(false);
  let manualOpen = $state(false);
  let manualText = $state('');
  let manualInput = $state<HTMLInputElement | null>(null);
  /** Raised to ask about the same folder again. */
  let recheck = $state(0);

  /** Folders on this host can only be typed: its gateway has no folder route. */
  const typedOnly = $derived(
    source === 'remote' && (browserUnavailable || check?.status === 'no_bridge'),
  );
  const manualShown = $derived(manualOpen || typedOnly);
  const manualError = $derived(
    manualText.trim() && !isAbsoluteFolderPath(manualText) ? FULL_PATH_HINT : null,
  );

  const verdict = $derived(
    evaluateFolder({
      path,
      check,
      hostName: source === 'remote' ? (host?.name ?? null) : null,
      projects,
      excludeProjectId,
      baseline,
    }),
  );

  const toneColor = $derived(
    verdict.tone === 'ok'
      ? 'var(--ok-ink)'
      : verdict.tone === 'warn'
        ? 'var(--warn-ink)'
        : verdict.tone === 'err'
          ? 'var(--err-ink)'
          : undefined,
  );

  $effect(() => {
    onVerdict?.(verdict);
  });

  // What was learned about one host does not carry over to another.
  $effect(() => {
    void hostId;
    untrack(() => {
      browsing = false;
      browserUnavailable = false;
      manualOpen = false;
      pickError = null;
    });
  });

  // Ask about the folder where it lives, each time the folder or the host changes.
  $effect(() => {
    const target = cleanFolderPath(path);
    const onHost = hostId;
    void recheck;
    const known = projects ? findProjectByFolder(target, projects, excludeProjectId) : null;
    check = null;
    if (!target || !isAbsoluteFolderPath(target) || known) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      inspectFolder(onHost, target)
        .then((result) => {
          if (!cancelled) check = result;
        })
        .catch((err) => {
          if (cancelled) return;
          check = {
            status: 'unreachable',
            message: err instanceof Error ? err.message : String(err),
            path: target,
            git: { isRepo: false, isRoot: false, branch: null },
          };
        });
    }, CHECK_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  // The typed field always starts from the folder that is chosen.
  $effect(() => {
    const chosen = path;
    untrack(() => {
      manualText = chosen;
    });
  });

  function setPath(next: string) {
    const cleaned = cleanFolderPath(next);
    pickError = null;
    if (cleaned === path) return;
    path = cleaned;
    onChange?.(cleaned);
  }

  async function openManual() {
    manualText = path;
    manualOpen = true;
    await tick();
    manualInput?.focus();
  }

  async function choose() {
    if (disabled || picking) return;
    pickError = null;
    if (source === 'remote') {
      if (typedOnly) await openManual();
      else browsing = !browsing;
      return;
    }
    picking = true;
    try {
      const picked = await pickLocalFolder(hostId, pickerTitle);
      // Null means the dialog was cancelled: the folder chosen before stays.
      if (picked) {
        setPath(picked);
        manualOpen = false;
      }
    } catch (err) {
      pickError = `The folder dialog could not be opened: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      picking = false;
    }
  }

  function applyManual() {
    if (manualError) return;
    setPath(manualText);
  }

  function handleBrowserSelect(selected: string) {
    browsing = false;
    setPath(selected);
    if (host) void rememberFolderParent(host.id, selected);
  }

  function retryBrowser() {
    browserUnavailable = false;
    manualOpen = false;
    browsing = true;
    recheck += 1;
  }
</script>

<div class="min-w-0 space-y-1.5 text-xs" data-folder-chooser>
  <div class="flex min-w-0 items-stretch gap-1.5">
    <div
      class="iris-input flex min-h-[30px] min-w-0 flex-1 items-center gap-1.5 px-2.5 py-1"
      title={path || undefined}
    >
      <SidebarIcon name="folder" class="iris-dim" />
      {#if path}
        <span id="{idPrefix}-path" class="min-w-0 flex-1 select-text break-all font-mono text-scaled-[11px] iris-ink">
          {path}
        </span>
      {:else}
        <span id="{idPrefix}-path" class="min-w-0 flex-1 truncate iris-dim">{emptyText}</span>
      {/if}
      {#if clearable && path && !disabled}
        <button
          type="button"
          class="iris-wash-hover shrink-0 rounded px-1 iris-dim"
          aria-label="Clear the folder"
          title="Clear the folder"
          onclick={() => setPath('')}
        >
          ×
        </button>
      {/if}
    </div>
    {#if !typedOnly}
      <button
        id="{idPrefix}-choose"
        type="button"
        data-nav
        class="{prominent && !path ? 'iris-btn-primary' : 'iris-control'} shrink-0 whitespace-nowrap px-3 py-1 text-xs disabled:opacity-50"
        aria-describedby="{idPrefix}-path"
        aria-expanded={source === 'remote' ? browsing : undefined}
        disabled={disabled || picking}
        onclick={() => void choose()}
      >
        {#if picking}
          Choosing…
        {:else if source === 'remote' && browsing}
          Close browser
        {:else}
          {path ? 'Change…' : 'Choose folder'}
        {/if}
      </button>
    {/if}
  </div>

  {#if pickError}
    <p class="text-scaled-[11px] leading-relaxed" style="color: var(--err-ink);" role="alert">{pickError}</p>
  {/if}

  {#if showStatus && verdict.state !== 'empty'}
    {@const extraDuplicateHint = verdict.duplicate ? duplicateHint?.(verdict.duplicate) : null}
    <div
      class="flex flex-wrap items-center gap-x-2 gap-y-1 text-scaled-[11px] leading-relaxed {toneColor ? '' : 'iris-dim'}"
      style={toneColor ? `color: ${toneColor};` : undefined}
      role={verdict.state === 'error' ? 'alert' : 'status'}
    >
      <span class="[overflow-wrap:anywhere]">
        {verdict.message}{extraDuplicateHint ? ` ${extraDuplicateHint}` : ''}
      </span>
      {#if verdict.git}
        <span class="iris-muted">{verdict.git}</span>
      {/if}
      {#if verdict.duplicate && onJump}
        {@const existing = verdict.duplicate}
        <button type="button" class="iris-control px-2 py-0.5 text-scaled-[11px]" onclick={() => onJump(existing)}>
          Go to {existing.name}
        </button>
      {/if}
    </div>
  {/if}

  {#if browsing && host && source === 'remote' && !typedOnly}
    <RemoteFolderBrowser
      {host}
      startPath={path}
      onSelect={handleBrowserSelect}
      onCancel={() => (browsing = false)}
      onUnavailable={() => {
        browsing = false;
        browserUnavailable = true;
      }}
    />
  {/if}

  {#if typedOnly}
    <p class="iris-tint-warn rounded-lg px-3 py-2 text-scaled-[11px] leading-relaxed">
      Folders on {host?.name} cannot be browsed from here. That needs the iris-gateway-bridge plugin
      on its gateway, which is not installed or is out of date. Type the folder's full path as it is
      on that computer.
      <button type="button" class="underline hover:opacity-80" onclick={retryBrowser}>Check again</button>
    </p>
  {:else}
    <button
      type="button"
      data-nav
      class="iris-focus-ring flex items-center gap-1 rounded-sm text-scaled-[11px] iris-dim hover:opacity-100"
      aria-expanded={manualOpen}
      aria-controls="{idPrefix}-manual"
      {disabled}
      onclick={() => (manualOpen ? (manualOpen = false) : void openManual())}
    >
      <SidebarIcon name="chevron" size={10} class="transition {manualOpen ? 'rotate-90' : ''}" />
      Enter path manually
    </button>
  {/if}

  {#if manualShown}
    <div id="{idPrefix}-manual" class="space-y-1">
      <div class="flex min-w-0 items-center gap-1.5">
        <input
          bind:this={manualInput}
          bind:value={manualText}
          type="text"
          spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          class="iris-input min-w-0 flex-1 px-2.5 py-1.5 font-mono text-scaled-[11px]"
          placeholder={source === 'remote' ? `Full path on ${host?.name}` : '/workspace/demo-app'}
          aria-label={source === 'remote' ? `Folder path on ${host?.name}` : 'Folder path'}
          aria-invalid={manualError ? 'true' : undefined}
          aria-describedby={manualError ? `${idPrefix}-manual-error` : undefined}
          {disabled}
          onblur={applyManual}
          onkeydown={(e) => {
            if (e.key === 'Enter') {
              // Enter applies the path; it must not submit the form around the chooser.
              e.preventDefault();
              applyManual();
            }
          }}
        />
        <button
          type="button"
          class="iris-control shrink-0 px-2.5 py-1 text-scaled-[11px] disabled:opacity-50"
          disabled={disabled || Boolean(manualError) || !manualText.trim()}
          onclick={applyManual}
        >
          Use path
        </button>
      </div>
      {#if manualError}
        <p id="{idPrefix}-manual-error" class="text-scaled-[11px] leading-relaxed" style="color: var(--err-ink);" role="alert">
          {manualError}
        </p>
      {/if}
    </div>
  {/if}
</div>
