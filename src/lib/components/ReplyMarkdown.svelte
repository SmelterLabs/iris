<script lang="ts">
  import {
    formatMediaSize,
    inlineMediaCache,
    type InlineMediaResult,
  } from '../inlineMedia';
  import { openLocalMedia, resolveInlineMedia } from '../inlineMediaIpc';
  import { renderMarkdown } from '../markdown';
  import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';

  interface Props {
    text: string;
    agentId: string;
    streaming?: boolean;
    onPreview: (subject: PreviewSubject) => void;
    /** Optional override for tests. */
    loadMedia?: (agentId: string, path: string, mode: 'inline' | 'full') => Promise<InlineMediaResult>;
    /** Optional override for tests. */
    openFile?: (agentId: string, path: string) => Promise<void>;
  }

  let {
    text,
    agentId,
    streaming = false,
    onPreview,
    loadMedia = resolveInlineMedia,
    openFile = openLocalMedia,
  }: Props = $props();

  let containerEl = $state<HTMLDivElement | null>(null);
  const renderedHtml = $derived(renderMarkdown(text, { cache: !streaming }));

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
      title: alt || initial.name,
      details,
      load: async () => {
        const full = await inlineMediaCache.getOrLoad(currentAgentId, path, 'full', () =>
          loadMedia(currentAgentId, path, 'full'),
        );
        if (full.status === 'ok' && full.dataUrl) {
          return { kind: 'image', url: full.dataUrl };
        }
        if (initial.dataUrl) {
          return { kind: 'image', url: initial.dataUrl };
        }
        throw new Error(full.reason ?? 'Could not load full-resolution image.');
      },
    };
  }

  function renderSlotResult(
    slot: HTMLElement,
    currentAgentId: string,
    path: string,
    alt: string,
    result: InlineMediaResult,
  ): void {
    slot.replaceChildren();
    slot.dataset.mediaState = result.status;

    if (result.status === 'unavailable') {
      const pill = document.createElement('span');
      pill.className = 'iris-media-unavailable';
      pill.title = path;
      const nameEl = document.createElement('span');
      nameEl.className = 'iris-media-name';
      nameEl.textContent = result.name;
      pill.appendChild(nameEl);
      if (result.reason) {
        const reasonEl = document.createElement('span');
        reasonEl.className = 'iris-media-reason';
        reasonEl.textContent = `· ${result.reason}`;
        pill.appendChild(reasonEl);
      }
      slot.appendChild(pill);
      return;
    }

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
      btn.appendChild(img);
      slot.appendChild(btn);
      return;
    }

    if (result.kind === 'audio' && result.dataUrl) {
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
      audio.src = result.dataUrl;
      card.appendChild(audio);

      slot.appendChild(card);
      return;
    }

    if (result.kind === 'video' && result.dataUrl) {
      const card = document.createElement('span');
      card.className = 'iris-media-video-card';
      card.title = path;

      const video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.src = result.dataUrl;
      card.appendChild(video);

      const caption = document.createElement('span');
      caption.className = 'iris-media-caption';
      const size = formatMediaSize(result.size);
      caption.textContent = size ? `${result.name} · ${size}` : result.name;
      card.appendChild(caption);

      slot.appendChild(card);
      return;
    }

    // General file (`MEDIA:/path/to/doc.pdf`, etc.)
    const fileBtn = document.createElement(result.local ? 'button' : 'span');
    fileBtn.className = result.local ? 'iris-media-file-btn' : 'iris-media-file-chip';
    fileBtn.title = result.local ? `Open ${path}` : path;
    if (result.local && fileBtn instanceof HTMLButtonElement) {
      fileBtn.type = 'button';
      fileBtn.addEventListener('click', () => {
        void openFile(currentAgentId, path);
      });
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'iris-media-name';
    nameEl.textContent = result.name;
    fileBtn.appendChild(nameEl);

    const size = formatMediaSize(result.size);
    if (size) {
      const meta = document.createElement('span');
      meta.className = 'iris-media-reason';
      meta.textContent = `· ${size}`;
      fileBtn.appendChild(meta);
    }
    slot.appendChild(fileBtn);
  }

  $effect(() => {
    const root = containerEl;
    const _html = renderedHtml;
    const currentAgentId = agentId;
    if (!root) return;

    let cancelled = false;
    const slots = root.querySelectorAll<HTMLElement>('.iris-media-slot[data-media-path]');
    for (const slot of slots) {
      const encoded = slot.dataset.mediaPath;
      if (!encoded) continue;
      let path: string;
      try {
        path = decodeURIComponent(encoded);
      } catch {
        continue;
      }
      const alt = slot.dataset.mediaAlt ?? '';
      const cached = inlineMediaCache.get(currentAgentId, path, 'inline');
      if (cached) {
        renderSlotResult(slot, currentAgentId, path, alt, cached);
        continue;
      }
      void inlineMediaCache
        .getOrLoad(currentAgentId, path, 'inline', () => loadMedia(currentAgentId, path, 'inline'))
        .then((result) => {
          if (!cancelled && slot.isConnected) {
            renderSlotResult(slot, currentAgentId, path, alt, result);
          }
        })
        .catch((err) => {
          if (!cancelled && slot.isConnected) {
            renderSlotResult(slot, currentAgentId, path, alt, {
              status: 'unavailable',
              kind: 'file',
              name: slot.dataset.mediaName ?? 'media',
              mime: null,
              size: null,
              width: null,
              height: null,
              dataUrl: null,
              local: false,
              reason: err instanceof Error ? err.message : 'Could not load media.',
            });
          }
        });
    }

    return () => {
      cancelled = true;
    };
  });

  function handleClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest<HTMLButtonElement>('button.iris-media-img-btn[data-media-preview-url]');
    if (!btn) return;
    const url = btn.dataset.mediaPreviewUrl;
    if (!url) return;
    const alt = btn.dataset.mediaAlt || 'Image';
    onPreview({
      title: alt,
      details: url.startsWith('data:') ? [] : [url],
      load: async () => ({ kind: 'image', url }),
    });
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div bind:this={containerEl} class="iris-md" onclick={handleClick}>
  {@html renderedHtml}
</div>
