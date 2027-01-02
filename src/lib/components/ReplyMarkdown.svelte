<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { isArtifactPreviewable, openInArtifacts } from '../artifacts';
  import {
    checkChatFile,
    clearMissingFileChecks,
    demoteFilePill,
    getCachedFileCheck,
    promoteFilePill,
    readPillOrigin,
    type FileChecker,
  } from '../chatFileCheck';
  import { checkWorkspaceFiles } from '../attachmentsIpc';
  import { fileIcon } from '../fileIcons';
  import { hasBackendRuntime } from '../transport';
  import {
    classifyMediaExtension,
    formatMediaSize,
    inlineMediaCache,
    type InlineMediaResult,
  } from '../inlineMedia';
  import { openLocalMedia, resolveInlineMedia } from '../inlineMediaIpc';
  import {
    dressCodeBlock,
    highlightPendingCodeElement,
    renderMarkdown,
    ReplyStream,
    StreamingListBlockquote,
    StreamingTable,
  } from '../markdown';
  import { loadClickedMedia, showAllowedMedia } from '../remoteMedia.svelte';
  import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';

  interface Props {
    text: string;
    agentId: string;
    /** Session working folder used to verify file pills before showing them as openable. */
    cwd?: string | null;
    streaming?: boolean;
    onPreview: (subject: PreviewSubject) => void;
    /** Optional override for tests. */
    loadMedia?: (agentId: string, path: string, mode: 'inline' | 'full') => Promise<InlineMediaResult>;
    /** Optional override for tests. */
    openFile?: (agentId: string, path: string) => Promise<void>;
    /** Shows a file in the Artifacts tab. Optional override for tests. */
    openArtifact?: (agentId: string, path: string) => void;
    /** Verifies candidate file pills against the host. Optional override for tests. */
    checkFiles?: FileChecker;
  }

  let {
    text,
    agentId,
    cwd = null,
    streaming = false,
    onPreview,
    loadMedia = resolveInlineMedia,
    openFile = openLocalMedia,
    openArtifact = (artifactAgentId, path) => {
      openInArtifacts({ agentId: artifactAgentId, path });
    },
    checkFiles,
  }: Props = $props();

  let containerEl = $state<HTMLDivElement | null>(null);
  let streamContainerEl = $state<HTMLElement | null>(null);
  let tableBodyEl = $state<HTMLTableSectionElement | null>(null);
  // Props can be getters over a new session summary or turn on every refresh.
  // Only changes to their primitive values should render the text or restart slot observation.
  const plainText = $derived(text);
  const mediaAgent = $derived(agentId);
  const fileCwd = $derived(cwd ?? null);
  const isStreaming = $derived(streaming);
  const reply = new ReplyStream();
  const listQuoteStream = new StreamingListBlockquote();
  const tableStream = new StreamingTable();
  let fallbackText = $state<string | null>(null);
  const activeTable = $derived(
    isStreaming ? tableStream.update(plainText) : (tableStream.reset(), null),
  );
  const tablePrefixHtml = $derived(activeTable?.prefixHtml ?? '');
  const tableHeadRowHtml = $derived(activeTable?.headRowHtml ?? '');
  const activeStream = $derived(
    isStreaming && !activeTable ? listQuoteStream.update(plainText) : (listQuoteStream.reset(), null),
  );
  const streamPrefixHtml = $derived(activeStream?.prefixHtml ?? '');
  const streamTag = $derived(activeStream?.tag ?? null);
  const pieces = $derived(
    activeTable || activeStream
      ? []
      : fallbackText === plainText
        ? [renderMarkdown(plainText, { cache: !isStreaming, streaming: isStreaming })]
        : reply.draw(plainText, isStreaming),
  );
  const domSwapKey = $derived(
    activeTable
      ? `table:${activeTable.id}`
      : activeStream
        ? `stream:${activeStream.id}`
        : pieces,
  );

  // The code block that is being written: its finished lines stay, what follows them is replaced.
  let drawnCode: { body: Element; lines: string[]; count: number; nodes: number } | null = null;
  function clearDrawnCode(): void {
    if (drawnCode?.body.isConnected) drawnCode.body.replaceChildren();
    drawnCode = null;
  }
  onDestroy(() => {
    drawnCode = null;
    previousSlots.clear();
  });
  $effect(() => {
    const open = pieces.at(-1);
    void mediaAgent;
    if (!containerEl || !open || typeof open === 'string') {
      clearDrawnCode();
      return;
    }
    const block = containerEl.lastElementChild;
    const body = block?.matches('.iris-code-block') ? block.querySelector(':scope > pre > code') : null;
    if (!body) {
      clearDrawnCode();
      reply.reset();
      fallbackText = plainText;
      return;
    }
    try {
      if (
        drawnCode?.body !== body ||
        drawnCode.lines !== open.lines ||
        drawnCode.count > open.lines.length ||
        body.childNodes.length < drawnCode.nodes
      ) {
        if (drawnCode && drawnCode.body !== body && drawnCode.body.isConnected) drawnCode.body.replaceChildren();
        body.replaceChildren();
        drawnCode = { body, lines: open.lines, count: 0, nodes: 0 };
      }
      while (body.childNodes.length > drawnCode.nodes) body.lastChild!.remove();
      if (drawnCode.count < open.lines.length) {
        body.insertAdjacentHTML('beforeend', open.lines.slice(drawnCode.count).join(''));
        drawnCode.count = open.lines.length;
        drawnCode.nodes = body.childNodes.length;
      }
      if (open.rest) body.insertAdjacentHTML('beforeend', open.rest);
      if (block) dressCodeBlock(block, open.marks);
    } catch {
      clearDrawnCode();
      reply.reset();
      fallbackText = plainText;
    }
  });

  // {@html} replaces a fence once when the block it is in is finished, and on every delta while
  // that block is a list or a quote. Match them by order within this append-only reply so
  // reading and keyboard scrolling can continue.
  $effect.pre(() => {
    const root = containerEl;
    if (!isStreaming || !root?.closest('[data-transcript-scroll] [data-block="reply"]')) return;
    const key = domSwapKey;
    const selector = '.iris-code-block > pre';
    const positions = Array.from(root.querySelectorAll<HTMLElement>(selector), (body, index) => ({
      index,
      top: body.scrollTop,
      left: body.scrollLeft,
      focused: document.activeElement === body,
    })).filter(({ top, left, focused }) => top || left || focused);
    if (!positions.length) return;
    void tick().then(() => {
      if (!root.isConnected || key !== domSwapKey) return;
      const bodies = root.querySelectorAll<HTMLElement>(selector);
      for (const { index, top, left, focused } of positions) {
        const body = bodies[index];
        if (!body) continue;
        body.scrollTop = top;
        body.scrollLeft = left;
        if (focused) body.focus({ preventScroll: true });
      }
    });
  });

  /**
   * True when `slot` has no non-whitespace content after it inside `root`. While a reply is
   * still streaming, a trailing `MEDIA:` directive may still be receiving more characters of its
   * filename, so we wait until either more text follows or streaming ends before fetching it.
   */
  function isTrailingInContainer(root: HTMLElement, slot: HTMLElement): boolean {
    let cur: Node | null = slot;
    while (cur && cur !== root) {
      let sibling = cur.nextSibling;
      while (sibling) {
        if ((sibling.textContent ?? '').trim().length > 0) return false;
        if (sibling instanceof HTMLElement && sibling.querySelector('img, audio, video, .iris-media-slot')) {
          return false;
        }
        sibling = sibling.nextSibling;
      }
      cur = cur.parentNode;
    }
    return true;
  }

  function buildPreviewSubject(
    currentAgentId: string,
    path: string,
    alt: string,
    initial: InlineMediaResult,
  ): PreviewSubject {
    const dims =
      initial.width && initial.height ? `${initial.width} × ${initial.height}` : null;
    const sizeLabel = formatMediaSize(initial.size);
    const metaLine = [initial.mime, dims, sizeLabel].filter(Boolean).join(' · ');
    const details = [metaLine, path].filter(Boolean);
    return {
      fullscreen: true,
      title: alt || initial.name,
      details,
      load: async () => {
        const full = await inlineMediaCache.getOrLoad(currentAgentId, path, 'full', () =>
          loadMedia(currentAgentId, path, 'full'),
        );
        if (full.status === 'ok' && full.dataUrl) {
          return { kind: 'image', url: full.dataUrl };
        }
        throw new Error(full.reason ?? 'Could not load full-resolution image.');
      },
    };
  }

  function renderUnavailablePill(slot: HTMLElement, name: string, path: string, reason: string | null): HTMLElement {
    slot.replaceChildren();
    slot.dataset.mediaState = 'unavailable';
    const pill = document.createElement('span');
    pill.className = 'iris-media-unavailable';
    pill.title = path;
    const nameEl = document.createElement('span');
    nameEl.className = 'iris-media-name';
    nameEl.textContent = name;
    pill.appendChild(nameEl);
    if (reason) {
      const reasonEl = document.createElement('span');
      reasonEl.className = 'iris-media-reason';
      reasonEl.textContent = `· ${reason}`;
      pill.appendChild(reasonEl);
    }
    slot.appendChild(pill);
    return pill;
  }

  function playbackFailure(slot: HTMLElement, agent: string, path: string, alt: string,
    name: string, reason: string | null): void {
    const pill = renderUnavailablePill(slot, name, path, reason);
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'iris-media-file-btn';
    retry.textContent = 'Retry';
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      try {
        const fresh = await inlineMediaCache.getOrLoad(agent, path, 'inline', () =>
          loadMedia(agent, path, 'inline'));
        if (pill.isConnected) renderSlotResult(slot, agent, path, alt, fresh);
      } catch {
        retry.disabled = false;
      }
    });
    pill.appendChild(retry);
  }

  function renderSlotResult(
    slot: HTMLElement,
    currentAgentId: string,
    path: string,
    alt: string,
    result: InlineMediaResult,
  ): void {
    if (result.status === 'unavailable') {
      if (result.kind === 'audio' || result.kind === 'video') {
        playbackFailure(slot, currentAgentId, path, alt, result.name, result.reason);
      } else {
        renderUnavailablePill(slot, result.name, path, result.reason);
      }
      return;
    }

    slot.replaceChildren();
    slot.dataset.mediaState = result.status;

    if (result.kind === 'image' && result.dataUrl) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'iris-media-img-btn';
      btn.title = `${alt || result.name}\n${path}`;
      btn.setAttribute('aria-label', `Preview ${alt || result.name}`);
      btn.addEventListener('click', () => {
        onPreview(buildPreviewSubject(currentAgentId, path, alt, result));
      });

      const img = document.createElement('img');
      img.src = result.dataUrl;
      img.alt = alt || result.name;
      img.loading = 'lazy';
      img.addEventListener('error', () => {
        inlineMediaCache.delete(currentAgentId, path, 'inline');
        if (slot.isConnected) {
          renderUnavailablePill(slot, result.name, path, 'Image could not be displayed.');
        }
      });
      btn.appendChild(img);
      slot.appendChild(btn);
      return;
    }

    const source = result.streamUrl ?? result.dataUrl;
    const onPlaybackError = () => {
      if (!slot.isConnected) return;
      if (inlineMediaCache.get(currentAgentId, path, 'inline') === result) {
        inlineMediaCache.delete(currentAgentId, path, 'inline');
      }
      const label = result.kind === 'audio' ? 'Audio' : 'Video';
      playbackFailure(slot, currentAgentId, path, alt, result.name, label + ' could not be played.');
    };
    if (result.kind === 'audio' && source) {
      const card = document.createElement('span');
      card.className = 'iris-media-audio-card';
      card.title = path;

      const caption = document.createElement('span');
      caption.className = 'iris-media-caption';
      const size = formatMediaSize(result.size);
      caption.textContent = size ? `${result.name} · ${size}` : result.name;
      card.appendChild(caption);

      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';
      audio.addEventListener('error', onPlaybackError, { once: true });
      audio.src = source;
      card.appendChild(audio);

      slot.appendChild(card);
      return;
    }

    if (result.kind === 'video' && source) {
      const card = document.createElement('span');
      card.className = 'iris-media-video-card';
      card.title = path;

      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.playsInline = true;
      video.addEventListener('error', onPlaybackError, { once: true });
      video.src = source;
      card.appendChild(video);

      const caption = document.createElement('span');
      caption.className = 'iris-media-caption';
      const size = formatMediaSize(result.size);
      caption.textContent = size ? `${result.name} · ${size}` : result.name;
      card.appendChild(caption);

      slot.appendChild(card);
      return;
    }

    // General file (`MEDIA:/path/to/doc.pdf`, etc.). A file the Artifacts tab can show opens
    // there, on any host; another kind opens in its own app when Rust marks it openable.
    const inArtifacts = isArtifactPreviewable(path);
    const canOpen = inArtifacts || (result.local && result.openable);
    const fileEl = document.createElement(canOpen ? 'button' : 'span');
    fileEl.className = canOpen ? 'iris-media-file-btn' : 'iris-media-file-chip';
    fileEl.dataset.fileIcon = fileIcon(path);
    fileEl.title = inArtifacts ? `Open ${path} in Artifacts` : canOpen ? `Open ${path}` : path;
    if (canOpen && fileEl instanceof HTMLButtonElement) {
      fileEl.type = 'button';
      fileEl.addEventListener('click', () => {
        if (inArtifacts) openArtifact(currentAgentId, path);
        else void openFile(currentAgentId, path);
      });
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'iris-media-name';
    nameEl.textContent = result.name;
    fileEl.appendChild(nameEl);

    const size = formatMediaSize(result.size);
    if (size) {
      const meta = document.createElement('span');
      meta.className = 'iris-media-reason';
      meta.textContent = `· ${size}`;
      fileEl.appendChild(meta);
    }
    slot.appendChild(fileEl);
  }

  let drawnStream: {
    el: HTMLElement;
    id: number;
    chunks: number;
    settledNodes: number;
  } | null = null;
  let drawnTable: { body: HTMLTableSectionElement; id: number; chunks: number; hasPending: boolean } | null = null;
  let previousSlots = new Map<string, HTMLElement[]>();

  onDestroy(() => {
    drawnStream = null;
    listQuoteStream.reset();
    drawnTable = null;
    tableStream.reset();
  });

  // Append only newly completed <li> or blockquote <p> chunks into the mounted streaming
  // container so earlier items keep their DOM identity and layout across streamed deltas.
  $effect(() => {
    const snap = activeStream;
    const el = streamContainerEl;
    if (!snap || !el) {
      drawnStream = null;
      return;
    }
    if (
      !drawnStream ||
      drawnStream.el !== el ||
      drawnStream.id !== snap.id ||
      drawnStream.chunks > snap.completedItems.length ||
      el.childNodes.length < drawnStream.settledNodes
    ) {
      el.replaceChildren();
      drawnStream = { el, id: snap.id, chunks: 0, settledNodes: 0 };
    }
    while (el.childNodes.length > drawnStream.settledNodes) {
      el.lastChild!.remove();
    }
    if (drawnStream.chunks < snap.completedItems.length) {
      const added = snap.completedItems.slice(drawnStream.chunks).join('');
      if (added) el.insertAdjacentHTML('beforeend', added);
      drawnStream.chunks = snap.completedItems.length;
      drawnStream.settledNodes = el.childNodes.length;
    }
    if (snap.pendingHtml) {
      el.insertAdjacentHTML('beforeend', snap.pendingHtml);
    }
  });

  // Append only newly completed <tr> chunks into the mounted streaming <tbody> so
  // earlier rows keep their DOM identity and layout instead of rebuilding the table.
  $effect(() => {
    const table = activeTable;
    const tbody = tableBodyEl;
    if (!table || !tbody) {
      drawnTable = null;
      return;
    }
    if (
      !drawnTable ||
      drawnTable.body !== tbody ||
      drawnTable.id !== table.id ||
      drawnTable.chunks > table.completedRows.length
    ) {
      tbody.replaceChildren();
      drawnTable = { body: tbody, id: table.id, chunks: 0, hasPending: false };
    }
    if (drawnTable.hasPending) {
      tbody.lastElementChild?.remove();
      drawnTable.hasPending = false;
    }
    if (drawnTable.chunks < table.completedRows.length) {
      const added = table.completedRows.slice(drawnTable.chunks).join('');
      if (added) tbody.insertAdjacentHTML('beforeend', added);
      drawnTable.chunks = table.completedRows.length;
    }
    if (table.pendingRowHtml) {
      tbody.insertAdjacentHTML('beforeend', table.pendingRowHtml);
      drawnTable.hasPending = true;
    }
  });

  // Files from the web that the user loaded stay loaded when the text is drawn again.
  const remoteMediaTrigger = $derived(
    activeTable
      ? activeTable.remoteMediaVersion > 0
        ? `table:${activeTable.id}:${activeTable.remoteMediaVersion}`
        : ''
      : activeStream
        ? activeStream.remoteMediaVersion > 0
          ? `stream:${activeStream.id}:${activeStream.remoteMediaVersion}`
          : ''
        : pieces,
  );
  $effect(() => {
    const trigger = remoteMediaTrigger;
    void mediaAgent;
    if (!containerEl || !trigger) return;
    showAllowedMedia(containerEl);
  });

  const mediaSlotTrigger = $derived(
    activeTable
      ? `table:${activeTable.id}:${activeTable.mediaVersion}`
      : activeStream
        ? activeStream.hasMediaSlots
          ? `stream:${activeStream.id}:${activeStream.revision}`
          : `stream:${activeStream.id}`
        : pieces,
  );

  // Colour deferred code blocks (beyond the per-message synchronous highlight budget) as they near view.
  $effect(() => {
    const root = containerEl;
    void pieces;
    void mediaAgent;
    if (!root || isStreaming) return;
    const pending = root.querySelectorAll<HTMLElement>('code[data-hljs-pending]');
    if (pending.length === 0 || typeof IntersectionObserver !== 'function') return;
    let cancelled = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (cancelled) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          observer.unobserve(el);
          if (el.isConnected) highlightPendingCodeElement(el);
        }
      },
      { rootMargin: '400px 0px' },
    );
    for (const el of pending) observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  });

  $effect(() => {
    const root = containerEl;
    const _trigger = mediaSlotTrigger;
    const currentAgentId = mediaAgent;
    const streamingNow = isStreaming;
    if (!root) return;

    let cancelled = false;
    const slots = root.querySelectorAll<HTMLElement>('.iris-media-slot[data-media-path]');
    const hydrateSlot = (slot: HTMLElement, path: string, alt: string) => {
      const cached = inlineMediaCache.get(currentAgentId, path, 'inline');
      if (cached) {
        renderSlotResult(slot, currentAgentId, path, alt, cached);
        return;
      }
      // The request belongs to this node. An edit can retain it while the
      // observer is replaced, even for failures that do not enter the cache.
      slot.dataset.mediaState = 'loading';
      void inlineMediaCache
        .getOrLoad(currentAgentId, path, 'inline', () => loadMedia(currentAgentId, path, 'inline'))
        .then((result) => {
          if (slot.isConnected && root.contains(slot)) {
            renderSlotResult(slot, currentAgentId, path, alt, result);
          }
        })
        .catch((err) => {
          if (slot.isConnected && root.contains(slot)) {
            const kind = classifyMediaExtension(path);
            const name = slot.dataset.mediaName ?? 'media';
            const reason = err instanceof Error ? err.message : 'Could not load media.';
            if (kind === 'audio' || kind === 'video') {
              playbackFailure(slot, currentAgentId, path, alt, name, reason);
            } else {
              renderUnavailablePill(slot, name, path, reason);
            }
          }
        });
    };

    // An edit of a block replaces its {@html} tree. Reattach matching slots in
    // occurrence order, including failures that the shared cache does not keep.
    const remaining = previousSlots;
    previousSlots = new Map();
    const pendingObserve: Array<{ slot: HTMLElement; path: string; alt: string }> = [];
    for (let slot of slots) {
      const encoded = slot.dataset.mediaPath;
      if (!encoded) continue;
      let path: string;
      try {
        path = decodeURIComponent(encoded);
      } catch {
        continue;
      }
      if (streamingNow && isTrailingInContainer(root, slot)) {
        continue;
      }
      const alt = slot.dataset.mediaAlt ?? '';
      const key = JSON.stringify([currentAgentId, path, alt]);
      const retained = remaining.get(key)?.shift();
      if (retained && retained !== slot) {
        slot.replaceWith(retained);
        slot = retained;
      }
      const matches = previousSlots.get(key) ?? [];
      matches.push(slot);
      previousSlots.set(key, matches);
      if (slot.dataset.mediaState) continue;
      const cached = inlineMediaCache.get(currentAgentId, path, 'inline');
      if (cached) {
        renderSlotResult(slot, currentAgentId, path, alt, cached);
        continue;
      }
      pendingObserve.push({ slot, path, alt });
    }

    let observer: IntersectionObserver | null = null;
    if (pendingObserve.length > 0) {
      if (typeof IntersectionObserver === 'function') {
        const metaBySlot = new Map<Element, { slot: HTMLElement; path: string; alt: string }>();
        observer = new IntersectionObserver(
          (entries) => {
            if (cancelled) return;
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              const info = metaBySlot.get(entry.target);
              if (!info) continue;
              observer?.unobserve(entry.target);
              metaBySlot.delete(entry.target);
              hydrateSlot(info.slot, info.path, info.alt);
            }
          },
          { rootMargin: '400px 0px' },
        );
        for (const item of pendingObserve) {
          metaBySlot.set(item.slot, item);
          observer.observe(item.slot);
        }
      } else {
        for (const item of pendingObserve) {
          hydrateSlot(item.slot, item.path, item.alt);
        }
      }
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  });

  // Verify candidate file pills against the chat's folder so only real files get the purple
  // openable pill. Settled pills are checked once per `(agentId, cwd, path)` via the batched cache.
  const fileCheckTrigger = $derived(
    activeTable
      ? `table:${activeTable.id}:${activeTable.completedRows.length}`
      : activeStream
        ? `stream:${activeStream.id}:${activeStream.completedItems.length}`
        : pieces,
  );
  let wasStreamingForFiles = false;
  const verifiedPills = new WeakMap<HTMLElement, string>();
  $effect(() => {
    const root = containerEl;
    const _trigger = fileCheckTrigger;
    const currentAgentId = mediaAgent;
    const currentCwd = fileCwd;
    const streamingNow = isStreaming;
    const customChecker = checkFiles;
    const wasStreaming = wasStreamingForFiles;
    wasStreamingForFiles = streamingNow;
    if (!root) return;
    const shouldVerify = customChecker !== undefined || hasBackendRuntime();
    if (!shouldVerify) return;
    const checker = customChecker ?? checkWorkspaceFiles;
    if (wasStreaming && !streamingNow && checker === checkWorkspaceFiles) {
      clearMissingFileChecks(currentAgentId, currentCwd);
    }

    let cancelled = false;
    const pills = root.querySelectorAll<HTMLElement>('[data-artifact-path], [data-artifact-candidate]');
    for (const pill of pills) {
      const origin = readPillOrigin(pill);
      if (!origin) continue;
      const checkKey = `${currentAgentId}\0${currentCwd ?? ''}\0${origin.path}`;
      if (streamingNow && isTrailingInContainer(root, pill)) {
        verifiedPills.delete(pill);
        demoteFilePill(pill, 'pending');
        continue;
      }
      if (wasStreaming && !streamingNow && pill.dataset.artifactState === 'missing') {
        verifiedPills.delete(pill);
      }
      if (verifiedPills.get(pill) === checkKey) continue;

      const apply = (res: Awaited<ReturnType<typeof checkChatFile>>) => {
        verifiedPills.set(pill, checkKey);
        if (res.status === 'found') {
          promoteFilePill(pill, res.path);
        } else if (res.status === 'ambiguous' || res.status === 'unknown') {
          promoteFilePill(pill);
        } else {
          demoteFilePill(pill, 'missing');
        }
      };

      if (checker === checkWorkspaceFiles) {
        const cached = getCachedFileCheck(currentAgentId, currentCwd, origin.path);
        if (cached) {
          apply(cached);
          continue;
        }
      }

      demoteFilePill(pill, 'pending');
      void checkChatFile(currentAgentId, currentCwd, origin.path, checker).then((res) => {
        if (cancelled || !pill.isConnected || !root.contains(pill)) return;
        apply(res);
      });
    }

    return () => {
      cancelled = true;
    };
  });

  function handleClick(e: MouseEvent) {
    if (loadClickedMedia(e)) return;
    const target = e.target as HTMLElement | null;
    // Native control clicks stay inside the player. Cancel the surface click's
    // default play/pause only. Focused video already handles Space on keyup.
    if (target instanceof HTMLVideoElement && !target.closest('a')) {
      e.preventDefault();
      onPreview({
        fullscreen: true,
        title: target.closest('.iris-media-video-card')?.querySelector('.iris-media-caption')?.textContent || 'Video',
        video: target,
      });
      return;
    }
    const artifactLink = target?.closest<HTMLElement>('[data-artifact-path]');
    if (artifactLink) {
      e.preventDefault();
      if (e.detail && window.getSelection()?.isCollapsed === false) return;
      try {
        openArtifact(agentId, decodeURIComponent(artifactLink.dataset.artifactPath ?? ''));
      } catch {
        // A path that cannot be decoded opens nothing.
      }
      return;
    }
    const img = target?.closest<HTMLImageElement>('img[data-media-preview-url]');
    if (!img) return;
    // Linked images (e.g. `[![badge](img)](https://...)`) should follow their link.
    if (img.closest('a')) return;
    const url = img.dataset.mediaPreviewUrl;
    if (!url) return;
    // A standalone Markdown image has no wrapping button to receive focus.
    img.tabIndex = -1;
    img.focus({ preventScroll: true });
    const alt = img.alt || 'Image';
    onPreview({
      fullscreen: true,
      title: alt,
      details: url.startsWith('data:') ? [] : [url],
      load: async () => ({ kind: 'image', url }),
    });
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div bind:this={containerEl} class="iris-md" onclick={handleClick}>
  {#key mediaAgent}
    {#if activeTable}
      {@html tablePrefixHtml}
      <div class="iris-table-wrap">
        <table>
          <thead>{@html tableHeadRowHtml}</thead>
          <tbody bind:this={tableBodyEl}></tbody>
        </table>
      </div>
    {:else if streamTag}
      {#if streamPrefixHtml}{@html streamPrefixHtml}{/if}{#if streamTag === 'ul'}<ul bind:this={streamContainerEl}></ul>{:else if streamTag === 'ol'}<ol bind:this={streamContainerEl}></ol>{:else}<blockquote bind:this={streamContainerEl}></blockquote>{/if}
    {:else}
      {#each pieces as html, index (index)}{@html typeof html === 'string' ? html : html.frame}{/each}
    {/if}
  {/key}
</div>
