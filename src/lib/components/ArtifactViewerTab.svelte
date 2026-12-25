<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import {
    activeArtifact,
    artifactDetails,
    artifactDirname,
    artifactSessionKey,
    artifacts,
    closeArtifact,
    describePreviewProblem,
    failedPreview,
    openInArtifacts,
    selectArtifact,
    shelfFor,
    type ArtifactItem,
    type ArtifactProblem,
    type FilePreview,
  } from '../artifacts';
  import {
    base64ToObjectUrl,
    highlightSource,
    renderMermaidBlocks,
    type HighlightedSource,
  } from '../artifactRender';
  import {
    artifactFileActions,
    previewWorkspaceFile,
    type ArtifactFileActions,
    type ArtifactLoader,
  } from '../artifactsIpc';
  import { isRemoteHttpUrl } from '../inlineMedia';
  import { codeBlockText } from '../codeBlock';
  import { renderMarkdown } from '../markdown';
  import { loadClickedMedia, showAllowedMedia } from '../remoteMedia.svelte';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { activeTheme } from '../theme.svelte';
  import RightRailIcon, { type RightRailIconName } from './RightRailIcon.svelte';

  /**
   * The Artifacts tab of the right rail: a shelf of the files opened in the session on
   * screen, and a reader for the one that is selected.
   *
   * Only the selected file's content is held. It is read when its pill is shown and dropped
   * (with its object URL) when another one is, so a long shelf costs a list of names.
   */
  interface Props extends RightRailTabProps {
    /** Reads a file. Replaced in tests. */
    load?: ArtifactLoader;
    /** Opens or saves a file outside the tab. Replaced in tests. */
    files?: ArtifactFileActions;
    /** Draws the diagrams of a rendered document. Replaced in tests. */
    drawDiagrams?: (root: HTMLElement, isCurrent: () => boolean) => Promise<number>;
  }

  let {
    active,
    context,
    load = previewWorkspaceFile,
    files = artifactFileActions,
    drawDiagrams = renderMermaidBlocks,
  }: Props = $props();

  /** Most pictures of one Markdown document that are read from disk. */
  const MAX_DOCUMENT_IMAGES = 24;
  /**
   * The only media type the PDF frame is given. The frame has no sandbox and an object URL has
   * the origin of Iris, so a file of another type (an SVG, say) could run scripts as Iris.
   */
  const PDF_MIME = 'application/pdf';

  type View =
    | { phase: 'idle' }
    | { phase: 'loading'; id: string }
    | { phase: 'failed'; id: string; preview: FilePreview; problem: ArtifactProblem }
    | {
        phase: 'ready';
        id: string;
        preview: FilePreview | null;
        /** Source of a text artifact. */
        text: string | null;
        /** Object URL of an image or a PDF. */
        url: string | null;
      };

  const sessionKey = $derived(artifactSessionKey(context.session));
  const shelf = $derived(shelfFor($artifacts, sessionKey));
  const item = $derived(activeArtifact(shelf));

  let view = $state.raw<View>({ phase: 'idle' });
  let reloads = $state(0);
  // What the view was loaded for, so a tab switch does not read the file again. Opening an
  // artifact again puts a new item object on the shelf, which reads it again.
  let loadedItem: ArtifactItem | null = null;
  let loadedRound = -1;
  let loadToken = 0;

  // Choices that belong to one artifact and survive switching away and back.
  let htmlSource = $state<Record<string, boolean>>({});
  let actualSize = $state<Record<string, boolean>>({});
  let imageSize = $state<{ width: number; height: number } | null>(null);
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let fileActionBusy = $state(false);
  let fileActionError = $state('');

  let documentEl = $state<HTMLElement | null>(null);
  let documentUrls: string[] = [];

  function releaseView() {
    const current = untrack(() => view);
    if (current.phase === 'ready' && current.url) URL.revokeObjectURL(current.url);
    for (const url of documentUrls) URL.revokeObjectURL(url);
    documentUrls = [];
  }

  async function show(target: ArtifactItem) {
    const token = ++loadToken;
    releaseView();
    imageSize = null;
    copied = false;
    fileActionError = '';
    if (target.text !== null) {
      view = { phase: 'ready', id: target.id, preview: null, text: target.text, url: null };
      return;
    }
    if (target.format.kind === 'unsupported') {
      // The backend is not asked about this file, so where it is comes from its session.
      const local =
        target.agentId === context.session?.agentId && context.sessionIsLocal !== false;
      const preview = { ...failedPreview('unsupported', target, ''), local };
      view = {
        phase: 'failed',
        id: target.id,
        preview,
        problem: describePreviewProblem(preview),
      };
      return;
    }
    view = { phase: 'loading', id: target.id };
    let preview: FilePreview;
    try {
      preview = await load(target.agentId, target.path, target.base);
    } catch {
      preview = failedPreview('error', target, '');
    }
    if (token !== loadToken) return;
    const binary = target.format.kind === 'image' || target.format.kind === 'pdf';
    // The kind comes from the name that was asked for and the type from the file that was read,
    // which can differ: `report.pdf#x.svg`, or a symlink `manual.pdf` to an SVG.
    const notPdf = target.format.kind === 'pdf' && preview.mime !== PDF_MIME;
    if (preview.status === 'ok' && preview.content !== null) {
      if (binary && preview.encoding === 'base64' && !notPdf) {
        try {
          const url = base64ToObjectUrl(preview.content, preview.mime ?? 'application/octet-stream');
          view = { phase: 'ready', id: target.id, preview: { ...preview, content: null }, text: null, url };
          return;
        } catch {
          preview = failedPreview('error', target, 'This file could not be decoded.');
        }
      } else if (!binary && preview.encoding === 'text') {
        view = {
          phase: 'ready',
          id: target.id,
          preview: { ...preview, content: null },
          text: preview.content,
          url: null,
        };
        return;
      } else {
        preview = { ...failedPreview('unsupported', target, ''), local: preview.local };
      }
    } else if (preview.status === 'ok') {
      preview = failedPreview('error', target, '');
    }
    view = { phase: 'failed', id: target.id, preview, problem: describePreviewProblem(preview) };
  }

  $effect(() => {
    const target = item;
    const round = reloads;
    if (!active) return;
    if (!target) {
      untrack(() => {
        loadToken += 1;
        releaseView();
        loadedItem = null;
        view = { phase: 'idle' };
      });
      return;
    }
    if (target === loadedItem && round === loadedRound) return;
    loadedItem = target;
    loadedRound = round;
    untrack(() => void show(target));
  });

  onDestroy(() => {
    loadToken += 1;
    releaseView();
    clearTimeout(copyTimer);
  });

  // --- What is on screen ------------------------------------------------------------------
  const ready = $derived(view.phase === 'ready' && item && view.id === item.id ? view : null);
  const failed = $derived(view.phase === 'failed' && item && view.id === item.id ? view : null);
  const kind = $derived(item?.format.kind ?? 'unsupported');
  const showsSource = $derived(
    Boolean(ready && item && (kind === 'code' || (kind === 'html' && htmlSource[item.id]))),
  );
  const source = $derived.by<HighlightedSource | null>(() => {
    if (!ready || !item || !showsSource || ready.text === null) return null;
    return highlightSource(ready.text, item.format.language);
  });
  const documentHtml = $derived(
    ready && kind === 'markdown' && ready.text !== null
      ? renderMarkdown(ready.text, { cache: false })
      : '',
  );
  const shownPath = $derived(ready?.preview?.path || failed?.preview.path || item?.path || '');
  const details = $derived.by(() => {
    if (!item) return '';
    const parts = [artifactDetails(item, ready?.preview ?? null)];
    if (kind === 'image' && imageSize) parts.push(`${imageSize.width} × ${imageSize.height}`);
    if (source && !source.highlighted && item.format.language !== 'text') {
      parts.push('shown without colours');
    }
    if (source?.shortened) parts.push('shortened');
    return parts.filter(Boolean).join(' · ');
  });
  const canCopy = $derived(Boolean(ready && ready.text !== null));

  /**
   * Ways to take the file on screen out of the viewer: offered beside a file that is shown and
   * for one that cannot be shown because of its size or format, only ever run by a click here.
   * On the desktop a file of this computer is opened where it is; any other is downloaded.
   */
  const fileActions = $derived.by(() => {
    const shown = ready?.preview ?? failed?.preview;
    if (!item || !shown || !['ok', 'too_large', 'unsupported'].includes(shown.status)) return [];
    const { agentId, path, base } = item;
    const { openInBrowser, reveal, download } = files;
    const hostId = agentId === context.session?.agentId ? context.session.hostId : null;
    const actions: { label: string; icon: RightRailIconName; run: () => Promise<void> }[] = [];
    if (shown.local && openInBrowser && kind === 'html') {
      const run = () => openInBrowser(agentId, path, base);
      actions.push({ label: 'Open in browser', icon: 'browser', run });
    }
    if (shown.local && reveal && hostId) {
      const run = () => reveal(agentId, path, base, hostId);
      actions.push({ label: 'Reveal in folder', icon: 'files', run });
    }
    if (actions.length === 0) {
      actions.push({ label: 'Download', icon: 'download', run: () => download(agentId, path, base) });
    }
    return actions;
  });

  async function runFileAction(run: () => Promise<void>) {
    const token = loadToken;
    fileActionBusy = true;
    fileActionError = '';
    try {
      await run();
    } catch (err) {
      const reason = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      if (token === loadToken) fileActionError = reason || 'That did not work. Try again.';
    } finally {
      fileActionBusy = false;
    }
  }

  /** Folder that links and pictures inside the document on screen are relative to. */
  function documentBase(): string | null {
    return artifactDirname(ready?.preview?.path || item?.path || '') ?? item?.base ?? null;
  }

  // Diagrams and pictures of a Markdown document, once its HTML is in the page.
  $effect(() => {
    const root = documentEl;
    const html = documentHtml;
    void activeTheme.name;
    const current = item;
    if (!root || !html || !current) return;
    const token = loadToken;
    const isCurrent = () => token === loadToken && root.isConnected;
    void tick().then(() => {
      if (!isCurrent()) return;
      showAllowedMedia(root);
      void drawDiagrams(root, isCurrent);
      void loadDocumentImages(root, current, isCurrent);
    });
  });

  async function loadDocumentImages(root: HTMLElement, owner: ArtifactItem, isCurrent: () => boolean) {
    if (!owner.agentId) return;
    const base = documentBase();
    const targets: Array<{ el: HTMLElement; path: string; alt: string }> = [];
    for (const slot of root.querySelectorAll<HTMLElement>('.iris-media-slot[data-media-path]')) {
      if (slot.dataset.mediaKind !== 'image') continue;
      try {
        targets.push({
          el: slot,
          path: decodeURIComponent(slot.dataset.mediaPath ?? ''),
          alt: slot.dataset.mediaAlt ?? slot.dataset.mediaName ?? '',
        });
      } catch {
        // A path that cannot be decoded stays a name.
      }
    }
    for (const img of root.querySelectorAll<HTMLImageElement>('img[data-media-preview-url]')) {
      const path = img.dataset.mediaPreviewUrl ?? '';
      if (!path || isRemoteHttpUrl(path) || /^data:/i.test(path)) continue;
      targets.push({ el: img, path, alt: img.alt });
    }
    for (const target of targets.slice(0, MAX_DOCUMENT_IMAGES)) {
      let preview: FilePreview;
      try {
        preview = await load(owner.agentId, target.path, base);
      } catch {
        continue;
      }
      if (!isCurrent()) return;
      if (preview.status !== 'ok' || preview.encoding !== 'base64' || !preview.content) continue;
      if (!preview.mime?.startsWith('image/')) continue;
      const url = base64ToObjectUrl(preview.content, preview.mime);
      documentUrls.push(url);
      const img = document.createElement('img');
      img.src = url;
      img.alt = target.alt;
      img.className = 'iris-artifact-doc-img';
      target.el.replaceWith(img);
    }
  }

  // --- Actions ----------------------------------------------------------------------------
  async function copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function copySource() {
    if (!ready || ready.text === null) return;
    if (!(await copyText(ready.text))) return;
    copied = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied = false;
    }, 1400);
  }

  async function handleDocumentClick(e: MouseEvent) {
    if (loadClickedMedia(e)) return;
    const target = e.target as HTMLElement | null;
    const link = target?.closest<HTMLElement>('[data-artifact-path]');
    if (link && item) {
      e.preventDefault();
      if (e.detail && window.getSelection()?.isCollapsed === false) return;
      let path = '';
      try {
        path = decodeURIComponent(link.dataset.artifactPath ?? '');
      } catch {
        return;
      }
      // A link inside a document is relative to the folder the document is in.
      if (item.agentId) {
        openInArtifacts({ path, agentId: item.agentId, base: documentBase(), sessionKey });
      }
      return;
    }
    const button = target?.closest<HTMLButtonElement>('button.iris-code-copy');
    const code = codeBlockText(button?.closest('.iris-code-block'));
    if (!button || !code) return;
    if (!(await copyText(code))) return;
    const label = button.textContent;
    button.textContent = 'Copied!';
    setTimeout(() => {
      button.textContent = label ?? 'Copy';
    }, 1400);
  }

  function handleImageLoad(e: Event) {
    const img = e.currentTarget as HTMLImageElement;
    imageSize =
      img.naturalWidth > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null;
  }

  function handleImageError() {
    if (!item || !ready) return;
    releaseView();
    const preview = failedPreview('error', item, 'This picture could not be displayed.');
    view = { phase: 'failed', id: item.id, preview, problem: describePreviewProblem(preview) };
  }

  function reload() {
    reloads += 1;
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-artifacts-tab>
  {#if shelf.items.length === 0}
    <div
      class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
      data-artifacts-empty
    >
      <span class="iris-dim"><RightRailIcon name="artifacts" class="h-6 w-6" /></span>
      <h2 class="text-sm font-medium iris-ink">No artifacts open</h2>
      <p class="max-w-[17rem] text-xs leading-relaxed iris-muted">
        Click a file path or a file link in the chat to read it here, beside the conversation.
      </p>
      <p class="max-w-[17rem] text-[11px] leading-relaxed iris-dim">
        Markdown, web pages, images, PDF files, code and diffs.
      </p>
    </div>
  {:else}
    <div class="iris-artifact-shelf" role="toolbar" aria-label="Open artifacts" data-artifact-shelf>
      {#each shelf.items as entry (entry.id)}
        {@const selected = entry.id === shelf.activeId}
        <div
          class="iris-artifact-pill {selected ? 'iris-artifact-pill-active' : ''}"
          data-artifact-pill={entry.name}
          data-selected={selected}
        >
          <button
            type="button"
            class="iris-artifact-pill-name"
            aria-pressed={selected}
            title={entry.path || entry.name}
            onclick={() => selectArtifact(sessionKey, entry.id)}
          >
            {entry.name}
          </button>
          <button
            type="button"
            class="iris-artifact-pill-close"
            aria-label="Close {entry.name}"
            title="Close"
            onclick={() => closeArtifact(sessionKey, entry.id)}
          >
            <RightRailIcon name="close" class="h-2.5 w-2.5" />
          </button>
        </div>
      {/each}
    </div>

    {#if item}
      <!-- In a narrow rail the controls move below the name instead of covering it. -->
      <div class="iris-hairline-b flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1">
        <div class="min-w-28 flex-1">
          <div class="truncate text-xs font-medium iris-ink" title={shownPath} data-artifact-title>
            {item.name}
          </div>
          <div class="truncate text-[10.5px] iris-dim" data-artifact-details>
            {details}
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-1">
          {#if ready && kind === 'html'}
            <div class="iris-artifact-segmented" role="group" aria-label="View">
              <button
                type="button"
                class={htmlSource[item.id] ? '' : 'iris-artifact-segment-on'}
                aria-pressed={!htmlSource[item.id]}
                onclick={() => (htmlSource[item.id] = false)}
              >
                Preview
              </button>
              <button
                type="button"
                class={htmlSource[item.id] ? 'iris-artifact-segment-on' : ''}
                aria-pressed={Boolean(htmlSource[item.id])}
                onclick={() => (htmlSource[item.id] = true)}
              >
                Source
              </button>
            </div>
          {/if}
          {#if ready && kind === 'image'}
            <div class="iris-artifact-segmented" role="group" aria-label="Zoom">
              <button
                type="button"
                class={actualSize[item.id] ? '' : 'iris-artifact-segment-on'}
                aria-pressed={!actualSize[item.id]}
                onclick={() => (actualSize[item.id] = false)}
              >
                Fit
              </button>
              <button
                type="button"
                class={actualSize[item.id] ? 'iris-artifact-segment-on' : ''}
                aria-pressed={Boolean(actualSize[item.id])}
                onclick={() => (actualSize[item.id] = true)}
              >
                100%
              </button>
            </div>
          {/if}
          {#if ready && kind === 'code'}
            <span class="iris-artifact-badge" data-artifact-language>{item.format.label}</span>
          {/if}
          {#if canCopy}
            <button
              type="button"
              class="iris-artifact-action"
              title="Copy the file's text"
              data-artifact-copy
              onclick={copySource}
            >
              {copied ? 'Copied!' : 'Copy'}
            </button>
          {/if}
          {#if item.text === null}
            <button
              type="button"
              class="iris-artifact-action"
              title="Read the file again"
              data-artifact-reload
              disabled={view.phase === 'loading'}
              onclick={reload}
            >
              Reload
            </button>
          {/if}
          {#if ready}
            {#each fileActions as action (action.label)}
              <button
                type="button"
                class="iris-artifact-action inline-flex items-center"
                title={action.label}
                aria-label={action.label}
                disabled={fileActionBusy}
                onclick={() => runFileAction(action.run)}
              >
                <RightRailIcon name={action.icon} />
              </button>
            {/each}
          {/if}
        </div>
      </div>
      {#if fileActionError}
        <p
          class="iris-hairline-b shrink-0 px-2.5 py-1.5 text-[11px] leading-relaxed iris-text"
          role="alert"
          data-artifact-action-error
        >
          {fileActionError}
        </p>
      {/if}

      {#if failed}
        <div
          class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
          role="alert"
          data-artifact-error={failed.preview.status}
        >
          <h2 class="text-sm font-medium iris-ink">{failed.problem.title}</h2>
          <p class="max-w-[19rem] text-xs leading-relaxed iris-muted">{failed.problem.detail}</p>
          {#if shownPath}
            <p class="max-w-full break-all font-mono text-[10.5px] iris-dim">{shownPath}</p>
          {/if}
          <div class="mt-1 flex flex-wrap items-center justify-center gap-1.5">
            {#each fileActions as action (action.label)}
              <button
                type="button"
                class="iris-pill px-2.5 py-0.5 text-[11px]"
                disabled={fileActionBusy}
                onclick={() => runFileAction(action.run)}
              >
                {action.label}
              </button>
            {/each}
            {#if failed.problem.retry}
              <button type="button" class="iris-pill px-2.5 py-0.5 text-[11px]" onclick={reload}>
                Try again
              </button>
            {/if}
            <button
              type="button"
              class="iris-pill px-2.5 py-0.5 text-[11px]"
              onclick={() => closeArtifact(sessionKey, item.id)}
            >
              Close
            </button>
          </div>
        </div>
      {:else if !ready}
        <div class="flex flex-1 items-center justify-center p-6">
          <p class="text-xs iris-dim" role="status" data-artifact-loading>Loading…</p>
        </div>
      {:else if source}
        <div class="iris-artifact-code" data-artifact-view="source">
          <pre class="iris-artifact-gutter" aria-hidden="true">{source.gutter}</pre>
          <pre class="iris-artifact-source"><code class="hljs">{@html source.html}</code></pre>
        </div>
      {:else if kind === 'markdown'}
        <div class="min-h-0 flex-1 overflow-auto px-4 py-3" data-artifact-view="markdown">
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            bind:this={documentEl}
            class="iris-md iris-artifact-doc text-[13px] iris-text"
            onclick={handleDocumentClick}
          >
            <!-- Diagrams are drawn in the theme's colours, so another theme draws them again. -->
            {#key activeTheme.name}
              {@html documentHtml}
            {/key}
          </div>
        </div>
      {:else if kind === 'html'}
        <!-- Scripts may run, but the page gets no access to Iris: without allow-same-origin
             it has an origin of its own, and it cannot navigate the window or open others. -->
        <iframe
          class="iris-artifact-frame"
          title={item.name}
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          srcdoc={ready.text ?? ''}
          data-artifact-view="html"
        ></iframe>
      {:else if kind === 'image' && ready.url}
        <div
          class="iris-artifact-stage {actualSize[item.id] ? 'iris-artifact-stage-actual' : ''}"
          data-artifact-view="image"
          data-zoom={actualSize[item.id] ? 'actual' : 'fit'}
        >
          <img src={ready.url} alt={item.name} onload={handleImageLoad} onerror={handleImageError} />
        </div>
      {:else if kind === 'pdf' && ready.url && ready.preview?.mime === PDF_MIME}
        <iframe
          class="iris-artifact-frame"
          title={item.name}
          src={ready.url}
          data-artifact-view="pdf"
        ></iframe>
      {/if}
    {/if}
  {/if}
</div>
