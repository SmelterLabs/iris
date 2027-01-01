<script lang="ts">
  import { splitChangePath } from '../changes';
  import { buildToolStepDetail, type ToolStepFileAction } from '../toolStepDetail';
  import { formatToolArgs, formatToolResult } from '../transcript';
  import DiffView from './DiffView.svelte';

  /**
   * Readable view of an opened tool step — shared by the chat activity stream
   * (`ActivityLine.svelte`) and sub-agent streams (`SubagentStreamPane.svelte`).
   *
   * Mounted only while a step is expanded so closed steps do zero parsing or diffing.
   * File diffs reuse `DiffView.svelte` directly (read-only, text-only, never HTML).
   */
  interface Props {
    name: string;
    args: string | null;
    result: string | null;
    state: 'running' | 'done' | 'error' | 'unknown';
    summary?: string;
    /** Optional quiet hint shown when a step has no output yet (e.g. running or unrecorded). */
    emptyHint?: string | null;
    /** Slightly tighter layout inside the narrower sub-agent stream pane. */
    compact?: boolean;
    /** Opens a file in Iris's Artifacts viewer. */
    onOpenFile?: ((path: string) => void) | null;
    /** Opens the Changes tab on this chat's changes (revealing `path`). */
    onSeeInChanges?: ((path: string) => void) | null;
    /** True when `path` is currently listed in this chat's changes. */
    isFileInChanges?: ((path: string) => boolean) | null;
  }

  let {
    name,
    args,
    result,
    state: stepState,
    summary = '',
    emptyHint = null,
    compact = false,
    onOpenFile = null,
    onSeeInChanges = null,
    isFileInChanges = null,
  }: Props = $props();

  let showRaw = $state(false);
  const uid = $props.id();

  const detail = $derived(
    buildToolStepDetail({
      name,
      args,
      result,
      state: stepState,
      summary,
    }),
  );

  // Raw JSON is only formatted when the reader asks for it.
  const rawArgs = $derived(showRaw ? formatToolArgs(args) : '');
  const rawResult = $derived(showRaw ? formatToolResult(result) : null);

  function actionBadge(
    action: 'edited' | 'created' | 'written' | 'deleted' | 'moved',
    failed: boolean,
    state: Props['state'],
  ): string {
    if (failed) return 'Not made';
    if (state === 'running') return 'Not finished';
    if (state === 'unknown') return 'Result unknown';
    switch (action) {
      case 'created':
        return 'New file';
      case 'written':
        return 'Written';
      case 'deleted':
        return 'Deleted';
      case 'moved':
        return 'Moved';
      default:
        return 'Edited';
    }
  }

  function unconfirmedDiffNote(state: Props['state']): string | null {
    if (state === 'running') return 'Requested change — still running.';
    if (state === 'unknown') return 'Requested change — no result was recorded for this call.';
    return null;
  }

  const hasUnconfirmedDiffNote = $derived(
    !detail.failed &&
      (stepState === 'running' || stepState === 'unknown') &&
      detail.diffs.some((section) => Boolean(section.diff)),
  );

  function truncationLabel(omittedLines: number, omittedChars: number): string {
    if (omittedLines > 0) {
      return `… ${omittedLines.toLocaleString('en-US')} more ${omittedLines === 1 ? 'line' : 'lines'} not shown`;
    }
    if (omittedChars > 0) {
      return `… ${omittedChars.toLocaleString('en-US')} more ${omittedChars === 1 ? 'character' : 'characters'} not shown`;
    }
    return '… output truncated';
  }

  function canShowInChanges(file: ToolStepFileAction): boolean {
    return Boolean(onSeeInChanges && file.cleanPath && isFileInChanges?.(file.cleanPath));
  }
</script>

{#snippet fileBar(
  file: ToolStepFileAction,
  badge: string | null,
  counts: { added: number; removed: number } | null,
  meta: readonly string[],
)}
  {@const hasPath = Boolean(file.path)}
  {@const shown = hasPath ? splitChangePath(file.path) : null}
  {@const showOpen = Boolean(onOpenFile && file.canOpen && file.cleanPath)}
  {@const showChanges = canShowInChanges(file)}
  <div class="iris-step-file-bar" data-step-file-bar={file.path}>
    <div class="iris-step-file-id">
      {#if shown}
        <span class="iris-step-file-path" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
          {#if file.oldPath}
            <span class="iris-dim">{file.oldPath} → </span>
          {/if}
          <span class="iris-dim">{shown.dir}</span><span class="iris-text">{shown.name}</span>
        </span>
      {/if}
      {#if badge}
        <span
          class="iris-step-tag"
          class:iris-step-tag-err={detail.failed}
          data-step-action-badge
        >
          {badge}
        </span>
      {/if}
      {#if counts && (counts.added > 0 || counts.removed > 0)}
        <span class="iris-step-counts" data-step-diff-counts>
          {#if counts.added > 0}
            <span class="iris-change-added" aria-hidden="true">+{counts.added}</span>
          {/if}
          {#if counts.removed > 0}
            <span class="iris-change-deleted" aria-hidden="true">−{counts.removed}</span>
          {/if}
          <span class="sr-only">
            {counts.added} added, {counts.removed} removed
          </span>
        </span>
      {/if}
      {#each meta as item}
        <span class="iris-step-meta-pill">{item}</span>
      {/each}
    </div>
    {#if showOpen || showChanges}
      <div class="iris-step-file-actions">
        {#if showOpen && file.cleanPath}
          <button
            type="button"
            class="iris-step-action-btn iris-focus-ring"
            data-step-open-file={file.cleanPath}
            onclick={() => onOpenFile?.(file.cleanPath!)}
          >
            Open file
          </button>
        {/if}
        {#if showChanges && file.cleanPath}
          <button
            type="button"
            class="iris-step-action-btn iris-focus-ring"
            data-step-see-changes={file.cleanPath}
            onclick={() => onSeeInChanges?.(file.cleanPath!)}
          >
            See in Changes
          </button>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<div
  class="iris-step-detail"
  class:iris-step-detail-compact={compact}
  data-tool-step-detail
  data-step-kind={detail.kind}
  data-step-failed={detail.failed ? 'true' : undefined}
>
  {#if detail.notMadeTitle}
    <div class="iris-step-not-made" role="status" data-step-not-made>
      <div class="iris-step-not-made-title">{detail.notMadeTitle}</div>
      {#if detail.errorMessage}
        <div class="iris-step-not-made-reason">{detail.errorMessage}</div>
      {/if}
    </div>
  {/if}

  {#if detail.diffs.length > 0}
    <div class="iris-step-diff-list">
      {#each detail.diffs as section, idx (`${section.file.path}:${idx}`)}
        {@const pendingNote = !detail.failed && section.diff ? unconfirmedDiffNote(stepState) : null}
        <div class="iris-step-diff-card" data-step-diff-section={section.file.path}>
          {@render fileBar(
            section.file,
            actionBadge(section.action, detail.failed, stepState),
            detail.failed ? null : { added: section.addedCount, removed: section.removedCount },
            [],
          )}
          {#if pendingNote}
            <div class="iris-step-note" data-step-pending-diff>{pendingNote}</div>
          {/if}
          {#if !detail.failed && section.diff}
            <div
              class="iris-step-diff-box"
              class:iris-step-diff-no-lines={!section.hasLineNumbers}
              data-step-diff-view
            >
              <DiffView diff={section.diff} comments={[]} version="" onStart={null} />
            </div>
          {/if}
          {#if section.note}
            <div class="iris-step-note" data-step-diff-note>{section.note}</div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if detail.kind === 'read' && detail.file}
    {@render fileBar(detail.file, null, null, detail.meta)}
  {/if}

  {#if detail.kind === 'command'}
    {#if detail.command || detail.meta.length > 0}
      <div class="iris-step-cmd-card" data-step-command-card>
        {#if detail.command}
          <pre class="iris-step-cmd-text" data-step-command><span class="iris-step-cmd-prompt" aria-hidden="true">$ </span>{detail.command}</pre>
        {/if}
        {#if detail.meta.length > 0}
          <div class="iris-step-meta-row" data-step-meta>
            {#each detail.meta as item}
              <span
                class="iris-step-meta-pill"
                class:iris-step-meta-pill-err={detail.failed && item.startsWith('exit ')}
              >
                {item}
              </span>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  {/if}

  {#if detail.kind === 'search' && detail.search}
    <div class="iris-step-search-bar" data-step-search-bar>
      {#if detail.search.pattern}
        <span class="iris-step-search-query" data-step-search-pattern>{detail.search.pattern}</span>
      {/if}
      {#if detail.search.path}
        <span class="iris-step-meta-pill">in {detail.search.path}</span>
      {/if}
      {#if detail.search.glob}
        <span class="iris-step-meta-pill">{detail.search.glob}</span>
      {/if}
      {#each detail.meta as item}
        <span class="iris-step-meta-pill">{item}</span>
      {/each}
    </div>
  {/if}

  {#if detail.kind === 'generic' && detail.entries.length > 0}
    <dl class="iris-step-kv" data-step-kv>
      {#each detail.entries as entry (entry.key)}
        <div class="iris-step-kv-row" class:iris-step-kv-row-multi={entry.multiline}>
          <dt class="iris-step-kv-key">{entry.key}</dt>
          <dd class="iris-step-kv-val">{entry.value}</dd>
        </div>
      {/each}
    </dl>
  {/if}

  {#if detail.output}
    <div class="iris-step-output" data-step-output>
      <div class="iris-step-section-label">
        {detail.output.label}{#if detail.output.meta}<span class="iris-activity-detail-meta"> · {detail.output.meta}</span>{/if}
      </div>
      {#if detail.output.binary}
        <div class="iris-step-note">{detail.output.text}</div>
      {:else}
        <pre
          class="iris-step-pre"
          class:iris-step-pre-err={detail.output.tone === 'error'}
        >{detail.output.text}</pre>
        {#if detail.output.truncated}
          <div class="iris-step-note" data-step-output-truncated>
            {truncationLabel(detail.output.omittedLines, detail.output.omittedChars)}
          </div>
        {/if}
      {/if}
    </div>
  {:else if detail.errorMessage && !detail.notMadeTitle}
    <div class="iris-step-not-made" role="status">
      <div class="iris-step-not-made-reason">{detail.errorMessage}</div>
    </div>
  {:else if emptyHint}
    <div class="iris-step-hint" data-step-empty-hint>{emptyHint}</div>
  {:else if stepState === 'running' && !hasUnconfirmedDiffNote}
    <div class="iris-step-hint" data-step-empty-hint>Still running…</div>
  {:else if stepState === 'unknown' && !hasUnconfirmedDiffNote}
    <div class="iris-step-hint" data-step-empty-hint>No result was recorded for this call.</div>
  {/if}

  {#if detail.notice}
    <div class="iris-step-note" data-step-notice>{detail.notice}</div>
  {/if}

  {#if detail.hasRaw}
    <div class="iris-step-raw-footer">
      <button
        type="button"
        class="iris-step-raw-toggle iris-focus-ring"
        aria-expanded={showRaw}
        aria-controls="step-raw-{uid}"
        data-step-raw-toggle
        onclick={() => (showRaw = !showRaw)}
      >
        {showRaw ? 'Hide raw data' : 'Show raw data'}
      </button>
      {#if showRaw}
        <div id="step-raw-{uid}" class="iris-step-raw" data-step-raw>
          {#if rawArgs}
            <div class="iris-step-section-label">Raw arguments</div>
            <pre class="iris-step-pre">{rawArgs}</pre>
          {/if}
          {#if rawResult && rawResult.body}
            <div class="iris-step-section-label">
              Raw result{#if rawResult.meta}<span class="iris-activity-detail-meta"> · {rawResult.meta}</span>{/if}
            </div>
            <pre class="iris-step-pre">{rawResult.body}</pre>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>
