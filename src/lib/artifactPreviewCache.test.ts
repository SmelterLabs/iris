import { describe, expect, it, vi } from 'vitest';
import { detectArtifactFormat, failedPreview, type ArtifactItem, type FilePreview } from './artifacts';
import type { HighlightedSource } from './artifactRender';
import {
  ARTIFACT_PREVIEW_CACHE_MAX_BYTES,
  ARTIFACT_PREVIEW_CACHE_MAX_ENTRIES,
  ARTIFACT_PREVIEW_CACHE_TTL_MS,
  artifactPreviewCacheKey,
  artifactPreviewScopePrefix,
  createArtifactPreviewCache,
} from './artifactPreviewCache';

function item(path: string, agentId = 'agent-alpha', base: string | null = '/workspace/demo-app'): ArtifactItem {
  return {
    id: `file\n${agentId}\n${path}`,
    name: path.split('/').pop() ?? path,
    format: detectArtifactFormat(path),
    agentId,
    path,
    base,
    text: null,
  };
}

function okPreview(path: string, content: string, patch: Partial<FilePreview> = {}): FilePreview {
  return {
    status: 'ok',
    name: path.split('/').pop() ?? path,
    path,
    size: content.length,
    limit: 2 * 1024 * 1024,
    encoding: 'text',
    content,
    mime: 'text/plain',
    local: false,
    reason: null,
    ...patch,
  };
}

function makeSource(text: string): HighlightedSource {
  return {
    html: `<span>${text}</span>`,
    gutter: '1',
    lineCount: 1,
    highlighted: true,
    shortened: false,
  };
}

describe('artifactPreviewCacheKey', () => {
  it('isolates the same relative path across hosts, agents, and project roots', () => {
    const kHostA = artifactPreviewCacheKey(item('README.md', 'agent-alpha', null), {
      hostId: 'host-a',
      projectRoot: '/workspace/demo-app',
    });
    const kHostB = artifactPreviewCacheKey(item('README.md', 'agent-alpha', null), {
      hostId: 'host-b',
      projectRoot: '/workspace/demo-app',
    });
    const kAgentB = artifactPreviewCacheKey(item('README.md', 'agent-beta', null), {
      hostId: 'host-a',
      projectRoot: '/workspace/demo-app',
    });
    const kProjB = artifactPreviewCacheKey(item('README.md', 'agent-alpha', null), {
      hostId: 'host-a',
      projectRoot: '/workspace/other-app',
    });
    expect(new Set([kHostA, kHostB, kAgentB, kProjB]).size).toBe(4);
  });

  it('normalizes equivalent relative and absolute paths on the same host and agent', () => {
    const rel = artifactPreviewCacheKey(item('docs/../README.md', 'agent-alpha', '/workspace/demo-app'), {
      hostId: 'host-a',
      projectRoot: '/workspace/demo-app',
    });
    const abs = artifactPreviewCacheKey(item('/workspace/demo-app/README.md', 'agent-alpha', null), {
      hostId: 'host-a',
      projectRoot: '/workspace/demo-app',
    });
    // Relative paths keep their base scope to stay isolated from bare paths, while equivalent
    // normalized relative paths share one key and identical absolute paths share one key.
    const rel2 = artifactPreviewCacheKey(item('./README.md', 'agent-alpha', '/workspace/demo-app'), {
      hostId: 'host-a',
      projectRoot: '/workspace/demo-app',
    });
    const abs2 = artifactPreviewCacheKey(item('/workspace/demo-app/docs/../README.md', 'agent-alpha', '/workspace/demo-app'), {
      hostId: 'host-a',
      projectRoot: '/workspace/demo-app',
    });
    expect(rel).toBe(rel2);
    expect(abs).toBe(abs2);
    expect(rel.startsWith(artifactPreviewScopePrefix('host-a', 'agent-alpha'))).toBe(true);
    expect(abs.startsWith(artifactPreviewScopePrefix('host-a', 'agent-alpha'))).toBe(true);
  });

  it('isolates different format kinds or languages for the same path', () => {
    const asImage = { ...item('report.pdf#x.svg'), format: detectArtifactFormat('x.svg') };
    const asPdf = { ...item('report.pdf#x.svg'), format: detectArtifactFormat('report.pdf') };
    expect(artifactPreviewCacheKey(asImage, { hostId: 'host-a' })).not.toBe(
      artifactPreviewCacheKey(asPdf, { hostId: 'host-a' }),
    );
  });
});

describe('createArtifactPreviewCache', () => {
  it('caches ok text previews, strips duplicate preview.content, and memoizes rendered Markdown and code', () => {
    const cache = createArtifactPreviewCache();
    expect(cache.maxEntries).toBe(ARTIFACT_PREVIEW_CACHE_MAX_ENTRIES);
    expect(cache.maxBytes).toBe(ARTIFACT_PREVIEW_CACHE_MAX_BYTES);
    expect(cache.ttlMs).toBe(ARTIFACT_PREVIEW_CACHE_TTL_MS);

    const mdKey = artifactPreviewCacheKey(item('guide.md'), { hostId: 'host-local' });
    const tsKey = artifactPreviewCacheKey(item('app.ts'), { hostId: 'host-local' });
    expect(cache.set(mdKey, okPreview('/workspace/demo-app/guide.md', '# Guide'), '# Guide')).toBe(true);
    expect(cache.set(tsKey, okPreview('/workspace/demo-app/app.ts', 'export const x = 1;'), 'export const x = 1;')).toBe(true);

    const hit = cache.get(mdKey);
    expect(hit?.text).toBe('# Guide');
    expect(hit?.preview.content).toBeNull();

    const renderMd = vi.fn((src: string) => `<h1>${src}</h1>`);
    const highlight = vi.fn((src: string) => makeSource(src));
    for (let i = 0; i < 10; i += 1) {
      expect(cache.getOrRenderMarkdown(mdKey, '# Guide', renderMd)).toBe('<h1># Guide</h1>');
      expect(cache.getOrHighlightSource(tsKey, 'export const x = 1;', 'typescript', highlight).html).toBe(
        '<span>export const x = 1;</span>',
      );
    }
    // Count-based win assertion: 10 views render once, 9 revisits hit cached HTML/source.
    expect(renderMd).toHaveBeenCalledTimes(1);
    expect(highlight).toHaveBeenCalledTimes(1);

    // Text mismatch never returns stale HTML.
    expect(cache.getOrRenderMarkdown(mdKey, '# Updated', renderMd)).toBe('<h1># Updated</h1>');
    expect(renderMd).toHaveBeenCalledTimes(2);
  });

  it('never caches binary payloads, non-ok errors, or oversized single entries', () => {
    const cache = createArtifactPreviewCache({ maxEntries: 4, maxBytes: 100 });
    const key = artifactPreviewCacheKey(item('notes.md'), { hostId: 'host-local' });
    expect(cache.set(key, okPreview('notes.md', 'hello'), 'hello')).toBe(true);
    expect(cache.size).toBe(1);

    // Non-ok status is never cached and removes any prior stale entry for that key.
    expect(cache.set(key, failedPreview('unreachable', { name: 'notes.md', path: 'notes.md' }, 'down'), '')).toBe(false);
    expect(cache.get(key)).toBeNull();
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);

    // Binary base64 payload is never cached.
    const binKey = artifactPreviewCacheKey(item('logo.png'), { hostId: 'host-local' });
    expect(cache.set(binKey, okPreview('logo.png', 'abc', { encoding: 'base64', mime: 'image/png' }), 'abc')).toBe(false);
    expect(cache.size).toBe(0);

    // Oversized single entry (> maxBytes) is rejected without evicting healthy entries.
    expect(cache.set(key, okPreview('notes.md', 'small'), 'small')).toBe(true);
    const bigKey = artifactPreviewCacheKey(item('huge.html'), { hostId: 'host-local' });
    const hugeText = 'x'.repeat(60); // 120 UTF-16 bytes > 100
    expect(cache.set(bigKey, okPreview('huge.html', hugeText), hugeText)).toBe(false);
    expect(cache.get(bigKey)).toBeNull();
    expect(cache.get(key)?.text).toBe('small');
    expect(cache.totalBytes).toBe(10);
  });

  it('enforces maxEntries LRU eviction and refreshes recency on get()', () => {
    const cache = createArtifactPreviewCache({ maxEntries: 3, maxBytes: 1024 });
    const keys = [0, 1, 2, 3].map((i) => artifactPreviewCacheKey(item(`file-${i}.md`), { hostId: 'host-local' }));
    cache.set(keys[0], okPreview('file-0.md', '0'), '0');
    cache.set(keys[1], okPreview('file-1.md', '1'), '1');
    cache.set(keys[2], okPreview('file-2.md', '2'), '2');
    // Touch keys[0] so keys[1] becomes the least recently used entry.
    expect(cache.get(keys[0])?.text).toBe('0');
    cache.set(keys[3], okPreview('file-3.md', '3'), '3');

    expect(cache.size).toBe(3);
    expect(cache.get(keys[1])).toBeNull();
    expect(cache.get(keys[0])?.text).toBe('0');
    expect(cache.get(keys[2])?.text).toBe('2');
    expect(cache.get(keys[3])?.text).toBe('3');
  });

  it('enforces maxBytes LRU eviction across both raw text and attached rendered HTML', () => {
    const cache = createArtifactPreviewCache({ maxEntries: 10, maxBytes: 200 });
    const k1 = artifactPreviewCacheKey(item('a.md'), { hostId: 'host-local' });
    const k2 = artifactPreviewCacheKey(item('b.md'), { hostId: 'host-local' });
    const k3 = artifactPreviewCacheKey(item('c.md'), { hostId: 'host-local' });
    const chunk = 'a'.repeat(40); // 80 UTF-16 bytes
    cache.set(k1, okPreview('a.md', chunk), chunk);
    cache.set(k2, okPreview('b.md', chunk), chunk);
    expect(cache.totalBytes).toBe(160);

    // Inserting k3 (80 bytes -> 240 > 200) evicts LRU k1.
    cache.set(k3, okPreview('c.md', chunk), chunk);
    expect(cache.get(k1)).toBeNull();
    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBe(160);

    // Attaching rendered HTML to k3 (50 chars = 100 bytes -> 260 > 200) evicts k2 and keeps k3.
    const html = 'h'.repeat(50);
    cache.getOrRenderMarkdown(k3, chunk, () => html);
    expect(cache.get(k2)).toBeNull();
    expect(cache.get(k3)?.documentHtml).toBe(html);
    expect(cache.totalBytes).toBe(180);

    // Oversized rendered output (> maxBytes on its own) is skipped without breaking totalBytes.
    const hugeHtml = 'z'.repeat(120); // 80 + 240 = 320 > 200
    cache.set(k1, okPreview('a.md', 'hi'), 'hi');
    cache.getOrRenderMarkdown(k1, 'hi', () => hugeHtml);
    expect(cache.get(k1)?.documentHtml).toBeNull();
    expect(cache.totalBytes).toBeLessThanOrEqual(200);
  });

  it('expires entries after ttlMs and reclaims their byte budget', () => {
    let clock = 1_000;
    const cache = createArtifactPreviewCache({ ttlMs: 60_000, now: () => clock });
    const key = artifactPreviewCacheKey(item('notes.md'), { hostId: 'host-local' });
    cache.set(key, okPreview('notes.md', 'fresh'), 'fresh');
    expect(cache.totalBytes).toBe(10);

    clock += 60_000;
    expect(cache.get(key)?.text).toBe('fresh');

    clock += 1;
    expect(cache.get(key)).toBeNull();
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });

  it('invalidates by single key, by (hostId, agentId) scope, and on clear()', () => {
    const cache = createArtifactPreviewCache();
    const a1 = artifactPreviewCacheKey(item('one.md', 'agent-alpha'), { hostId: 'host-a' });
    const a2 = artifactPreviewCacheKey(item('two.md', 'agent-alpha'), { hostId: 'host-a' });
    const b1 = artifactPreviewCacheKey(item('one.md', 'agent-alpha'), { hostId: 'host-b' });
    const c1 = artifactPreviewCacheKey(item('one.md', 'agent-beta'), { hostId: 'host-a' });
    for (const k of [a1, a2, b1, c1]) cache.set(k, okPreview('x.md', 'ok'), 'ok');

    expect(cache.invalidateScope('host-a', 'agent-alpha')).toBe(2);
    expect(cache.invalidationVersion).toBe(1);
    expect(cache.get(a1)).toBeNull();
    expect(cache.get(a2)).toBeNull();
    expect(cache.get(b1)?.text).toBe('ok');
    expect(cache.get(c1)?.text).toBe('ok');

    expect(cache.delete(b1)).toBe(true);
    expect(cache.delete(b1)).toBe(false);
    expect(cache.size).toBe(1);

    cache.clear();
    expect(cache.invalidationVersion).toBe(2);
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });
});
