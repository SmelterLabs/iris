<script lang="ts">
  import { tick } from 'svelte';
  import {
    allSites,
    chosenSites,
    filterSites,
    importFailure,
    listingNotes,
    listingText,
    selectShown,
    selectionText,
    siteLabelText,
    siteResultText,
    sourceSteps,
    summaryHeadline,
    summaryNotes,
    toggleSite,
    waitingText,
    type ImportFailure,
    type ImportListing,
    type ImportSource,
    type ImportSummary,
  } from '../browserImport';
  import {
    browserImportBegin,
    browserImportCancel,
    browserImportDrop,
    browserImportRead,
    browserImportSources,
    browserImportWrite,
  } from '../browserImportIpc';
  import { portal } from '../menuKeys';
  import SidebarIcon from './SidebarIcon.svelte';

  /**
   * Import sign-ins: choose a browser, read its cookies, choose sites, copy them into the
   * Browser tab.
   *
   * The dialog never holds a cookie. Reading leaves them in the backend and returns a site
   * list; closing the dialog at any step tells the backend to drop them.
   *
   * It is a modal dialog (`iris-modal-backdrop` around an `iris-float` panel), which is what
   * takes the Browser tab's native page off screen while it is open.
   */
  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();

  type Phase = 'loading' | 'choose' | 'reading' | 'sites' | 'writing' | 'done';

  let phase = $state<Phase>('loading');
  let unavailable = $state<string | null>(null);
  let sources = $state<ImportSource[]>([]);
  let sourceId = $state<string | null>(null);
  let failure = $state<ImportFailure | null>(null);
  let listing = $state<ImportListing | null>(null);
  let selection = $state<Set<string>>(new Set());
  let filter = $state('');
  let summary = $state<ImportSummary | null>(null);

  let panel = $state<HTMLDivElement | null>(null);
  /** Counts openings, so an answer that arrives after the dialog closed is ignored. */
  let run = 0;
  /** Counts reads and their cancellations, so the answer of a cancelled read is ignored. */
  let readRun = 0;
  /** The request number of the read that is waiting, for cancelling exactly that one. */
  let waitingRequest: number | null = null;
  /** The list the backend holds cookies for, for dropping exactly those. */
  let heldToken: number | null = null;

  /** Stop this dialog's waiting read and drop this dialog's list. Nothing else is touched. */
  function releaseBackend() {
    const request = waitingRequest;
    const token = heldToken;
    waitingRequest = null;
    heldToken = null;
    if (request !== null) void browserImportCancel(request).catch(() => {});
    if (token !== null) void browserImportDrop(token).catch(() => {});
  }

  const source = $derived(sources.find((entry) => entry.id === sourceId) ?? null);
  const shown = $derived(listing ? filterSites(listing.sites, filter) : []);
  const chosen = $derived(listing ? chosenSites(listing.sites, selection) : []);

  function reset() {
    phase = 'loading';
    unavailable = null;
    sources = [];
    sourceId = null;
    failure = null;
    listing = null;
    selection = new Set();
    filter = '';
    summary = null;
  }

  async function loadSources(current: number) {
    try {
      const answer = await browserImportSources();
      if (current !== run) return;
      if (!answer.available) {
        unavailable = answer.reason?.trim() || 'Importing sign-ins is not available here yet.';
      } else {
        sources = answer.sources;
        sourceId = answer.sources[0]?.id ?? null;
      }
    } catch (err) {
      if (current !== run) return;
      failure = importFailure(err, 'The browsers on this computer could not be listed.');
    }
    phase = 'choose';
    void focusFirst();
  }

  async function focusFirst() {
    await tick();
    const target =
      panel?.querySelector<HTMLElement>('[data-import-focus]') ??
      panel?.querySelector<HTMLElement>('[data-import-close]');
    target?.focus();
  }

  $effect(() => {
    if (!open) return;
    const current = ++run;
    reset();
    void loadSources(current);
    // Capture phase on the window: no shortcut of the app or of Settings reacts underneath.
    window.addEventListener('keydown', handleKeydown, true);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      run += 1;
      window.removeEventListener('keydown', handleKeydown, true);
      document.removeEventListener('focusin', handleFocusIn);
      // Whatever was read and not written is dropped, and a waiting read is stopped.
      releaseBackend();
    };
  });

  function close() {
    // A write that has started finishes; its result is worth seeing.
    if (phase === 'writing') return;
    onClose();
  }

  function focusable(): HTMLElement[] {
    if (!panel) return [];
    return [
      ...panel.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), [tabindex="0"]',
      ),
    ];
  }

  function handleKeydown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (phase === 'reading') void cancelRead();
      else close();
    } else if (e.key === 'Tab') {
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !panel?.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !panel?.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  /** Focus that lands outside the dialog is brought back. */
  function handleFocusIn(e: FocusEvent) {
    if (panel && e.target instanceof Node && !panel.contains(e.target)) void focusFirst();
  }

  async function read() {
    const from = source;
    if (!from || phase !== 'choose') return;
    const current = run;
    const thisRead = ++readRun;
    failure = null;
    phase = 'reading';
    void focusFirst();
    try {
      const request = await browserImportBegin();
      // Cancelled before the read was even asked for: it is never asked for. The number is
      // simply not used. It must not be cancelled: it can be higher than the number of a
      // read started since, and a cancel covers every lower number too.
      if (current !== run || thisRead !== readRun) return;
      waitingRequest = request;
      const answer = await browserImportRead(from.id, request);
      if (current !== run || thisRead !== readRun) {
        // Cancelled, and the answer came anyway: nothing of it is used or kept. Its own
        // list is dropped by its own token, so a read started since is left alone.
        void browserImportDrop(answer.token).catch(() => {});
        return;
      }
      waitingRequest = null;
      heldToken = answer.token;
      listing = answer;
      selection = allSites(answer.sites);
      filter = '';
      phase = 'sites';
    } catch (err) {
      if (current !== run || thisRead !== readRun) return;
      waitingRequest = null;
      const problem = importFailure(err, `The sign-ins of ${from.name} could not be read.`);
      // Cancelling is the person's own doing and needs no message.
      failure = problem.kind === 'cancelled' ? null : problem;
      phase = 'choose';
    }
    void focusFirst();
  }

  /** Stop waiting at once; whatever the read still answers is ignored. */
  async function cancelRead() {
    if (phase !== 'reading') return;
    readRun += 1;
    failure = null;
    phase = 'choose';
    void focusFirst();
    releaseBackend();
  }

  /** Back to the browsers: what was read is dropped. */
  function back() {
    releaseBackend();
    listing = null;
    selection = new Set();
    failure = null;
    phase = 'choose';
    void focusFirst();
  }

  async function write() {
    if (!listing || chosen.length === 0 || phase !== 'sites') return;
    const current = run;
    const token = listing.token;
    // The write uses the held cookies up, whatever its outcome.
    heldToken = null;
    phase = 'writing';
    try {
      const result = await browserImportWrite(token, chosen);
      if (current !== run) return;
      summary = result;
      listing = null;
      phase = 'done';
    } catch (err) {
      if (current !== run) return;
      // The backend has dropped what it held, so the list is of no use any more.
      failure = importFailure(err, 'The sign-ins could not be imported.');
      listing = null;
      selection = new Set();
      phase = 'choose';
    }
    void focusFirst();
  }
</script>

{#if open}
  <div
    use:portal
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
    data-browser-import-dialog={phase}
  >
    <div
      bind:this={panel}
      class="iris-float flex max-h-full w-full max-w-lg flex-col p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="browser-import-title"
      aria-describedby="browser-import-intro"
      tabindex="-1"
    >
      <div class="mb-3 flex shrink-0 items-start justify-between gap-3">
        <div>
          <h2 id="browser-import-title" class="text-sm font-semibold iris-ink">Import sign-ins</h2>
          <p id="browser-import-intro" class="mt-0.5 text-[11px] leading-relaxed iris-dim">
            Copies cookies for the sites you choose from another browser on this computer into
            the Browser tab. Passwords, history and bookmarks are not touched.
          </p>
        </div>
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring grid size-6 shrink-0 place-items-center rounded iris-dim disabled:opacity-40"
          aria-label="Close"
          title="Close (Esc)"
          disabled={phase === 'writing'}
          data-import-close
          onclick={close}
        >
          <SidebarIcon name="close" size={12} />
        </button>
      </div>

      {#if phase === 'loading'}
        <p class="py-6 text-center text-xs iris-dim" role="status">Looking for browsers…</p>
      {:else if phase === 'choose'}
        {#if failure}
          <p
            class="iris-tint-err mb-3 shrink-0 rounded-lg px-3 py-2 text-xs leading-relaxed"
            role="alert"
            data-import-error={failure.kind}
          >
            {failure.message}
          </p>
        {/if}
        {#if unavailable}
          <p class="iris-card-subtle rounded-lg px-3 py-2 text-xs leading-relaxed iris-muted" data-import-unavailable>
            {unavailable}
          </p>
        {:else if sources.length === 0}
          <p class="iris-card-subtle rounded-lg px-3 py-2 text-xs leading-relaxed iris-muted" data-import-empty>
            No browser Iris can import from was found on this computer. Iris looks for Chrome,
            Edge, Brave, Vivaldi, Opera, Chromium and Firefox.
          </p>
        {:else}
          <div class="min-h-0 overflow-y-auto">
            <div class="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Browser to import from">
              {#each sources as entry, index (entry.id)}
                <button
                  type="button"
                  role="radio"
                  aria-checked={entry.id === sourceId}
                  class="{entry.id === sourceId ? 'iris-pill-active' : 'iris-pill'} px-2.5 py-1 text-xs"
                  data-import-source={entry.id}
                  data-import-focus={index === 0 ? '' : undefined}
                  onclick={() => {
                    sourceId = entry.id;
                    failure = null;
                  }}
                >
                  {entry.name}
                </button>
              {/each}
            </div>
            {#if source}
              <ol class="mt-3 list-decimal space-y-1.5 pl-5 text-xs leading-relaxed iris-text" data-import-steps>
                {#each sourceSteps(source) as step (step)}
                  <li class="select-text">{step}</li>
                {/each}
              </ol>
              <p class="mt-3 text-[11px] leading-relaxed iris-dim">
                You choose the sites in the next step. Cookies of sites you leave out are never
                copied, and nothing is saved to a file on the way.
              </p>
            {/if}
          </div>
        {/if}
        <div class="mt-4 flex shrink-0 items-center justify-end gap-2">
          <button type="button" class="iris-control px-3 py-1 text-xs" onclick={close}>
            {unavailable || sources.length === 0 ? 'Close' : 'Cancel'}
          </button>
          {#if source}
            <button type="button" class="iris-btn-primary px-3 py-1 text-xs" data-import-read onclick={read}>
              Read sign-ins
            </button>
          {/if}
        </div>
      {:else if phase === 'reading'}
        <p class="py-6 text-center text-xs leading-relaxed iris-muted" role="status" data-import-waiting>
          {source ? waitingText(source) : 'Reading…'}
        </p>
        <div class="flex shrink-0 items-center justify-end gap-2">
          <button
            type="button"
            class="iris-control px-3 py-1 text-xs"
            data-import-cancel-read
            data-import-focus
            onclick={cancelRead}
          >
            Cancel
          </button>
        </div>
      {:else if (phase === 'sites' || phase === 'writing') && listing}
        <p class="shrink-0 text-xs leading-relaxed iris-text" data-import-listing>{listingText(listing)}</p>
        <div class="mt-2 flex shrink-0 flex-wrap items-center gap-1.5">
          <input
            type="text"
            class="iris-input h-7 min-w-[8rem] flex-1 px-2 text-xs"
            placeholder="Filter sites"
            aria-label="Filter sites"
            autocomplete="off"
            spellcheck="false"
            disabled={phase === 'writing'}
            data-import-filter
            data-import-focus
            bind:value={filter}
          />
          <button
            type="button"
            class="iris-control px-2 py-1 text-[11px]"
            disabled={phase === 'writing' || shown.length === 0}
            data-import-select-all
            onclick={() => (selection = selectShown(selection, shown, true))}
          >
            Select all
          </button>
          <button
            type="button"
            class="iris-control px-2 py-1 text-[11px]"
            disabled={phase === 'writing' || shown.length === 0}
            data-import-select-none
            onclick={() => (selection = selectShown(selection, shown, false))}
          >
            Select none
          </button>
        </div>
        <ul
          class="iris-card-subtle mt-2 min-h-[6rem] flex-1 overflow-y-auto rounded-lg py-1"
          aria-label="Sites to import"
          data-import-sites
        >
          {#each shown as entry (entry.site)}
            <li>
              <label class="iris-wash-hover flex cursor-pointer items-center gap-2 px-3 py-1 text-xs">
                <input
                  type="checkbox"
                  class="h-3 w-3 shrink-0"
                  checked={selection.has(entry.site)}
                  disabled={phase === 'writing'}
                  data-import-site={entry.site}
                  onchange={() => (selection = toggleSite(selection, entry.site))}
                />
                <span class="min-w-0 flex-1 truncate iris-ink" title={entry.site}>{entry.site}</span>
                {#if entry.label}
                  <span
                    class="iris-tint-warn shrink-0 rounded px-1.5 py-px text-[10px]"
                    data-import-label={entry.label}
                  >
                    {siteLabelText(entry.label)}
                  </span>
                {/if}
                <span class="shrink-0 tabular-nums text-[11px] iris-dim">{entry.cookies}</span>
              </label>
            </li>
          {:else}
            <li class="px-3 py-2 text-xs iris-dim">No site matches the filter.</li>
          {/each}
        </ul>
        {#each listingNotes(listing) as note (note)}
          <p class="mt-2 shrink-0 text-[11px] leading-relaxed iris-dim" data-import-note>{note}</p>
        {/each}
        <div class="mt-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
          <span class="text-[11px] iris-muted" role="status" data-import-count>
            {selectionText(chosen.length, listing.sites.length)}
          </span>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="iris-control px-3 py-1 text-xs"
              disabled={phase === 'writing'}
              data-import-back
              onclick={back}
            >
              Back
            </button>
            <button
              type="button"
              class="iris-btn-primary px-3 py-1 text-xs disabled:opacity-50"
              disabled={phase === 'writing' || chosen.length === 0}
              data-import-write
              onclick={write}
            >
              {phase === 'writing'
                ? 'Importing…'
                : `Import ${chosen.length} ${chosen.length === 1 ? 'site' : 'sites'}`}
            </button>
          </div>
        </div>
      {:else if phase === 'done' && summary}
        <p class="shrink-0 text-xs font-medium leading-relaxed iris-ink" role="status" data-import-headline>
          {summaryHeadline(summary)}
        </p>
        <ul
          class="iris-card-subtle mt-2 min-h-0 flex-1 overflow-y-auto rounded-lg py-1"
          aria-label="Imported sites"
          data-import-results
        >
          {#each summary.sites as entry (entry.site)}
            <li class="flex items-center gap-2 px-3 py-1 text-xs" data-import-result={entry.site}>
              <span class="min-w-0 flex-1 select-text truncate iris-ink" title={entry.site}>{entry.site}</span>
              <span class="shrink-0 text-[11px] iris-dim">{siteResultText(entry)}</span>
            </li>
          {/each}
        </ul>
        {#each summaryNotes(summary) as note, index (note)}
          <p
            class="mt-2 shrink-0 text-[11px] leading-relaxed {index === 0 ? 'iris-muted' : 'iris-dim'}"
            data-import-note
          >
            {note}
          </p>
        {/each}
        <div class="mt-3 flex shrink-0 items-center justify-end gap-2">
          <button
            type="button"
            class="iris-btn-primary px-3 py-1 text-xs"
            data-import-done
            data-import-focus
            onclick={close}
          >
            Done
          </button>
        </div>
      {/if}
    </div>
  </div>
{/if}
