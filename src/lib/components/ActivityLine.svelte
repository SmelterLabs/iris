<script lang="ts">
  import {
    formatDuration,
    formatToolArgs,
    formatToolResult,
    type ActivityItem,
  } from '../transcript';
  import ActivityReasoning from './ActivityReasoning.svelte';

  /**
   * One event of the activity stream as a single gray line. A tool call and its result
   * are the same line; clicking it shows the arguments and the result in a plain
   * monospace block underneath. Details are formatted only while they are shown.
   *
   * A reasoning step is one line with the start of its text; opened, the whole text is
   * shown in a contained block that scrolls by itself (`ActivityReasoning.svelte`). The
   * parent opens the step that is still arriving without a click.
   */
  interface Props {
    item: ActivityItem;
    expanded: boolean;
    /** The item is the reasoning step that is still arriving. */
    active?: boolean;
    onToggle: () => void;
  }

  let { item, expanded, active = false, onToggle }: Props = $props();

  /** Characters of reasoning shown on its one line; the rest is a click away. */
  const REASONING_LINE = 220;
  const REASONING_EXPAND_MIN = 80;

  function isSpace(code: number): boolean {
    return (
      code === 32 ||
      (code >= 9 && code <= 13) ||
      code === 0xa0 ||
      code === 0xfeff ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000 ||
      code === 0x1680
    );
  }

  /**
   * Collapse whitespace from the start of a reasoning step up to `REASONING_LINE` chars,
   * computing both its single-line preview and expandability in one bounded pass.
   */
  function headReasoningPreview(text: string): { line: string; expandable: boolean } {
    let out = '';
    let pendingSpace = false;
    let hasNewline = false;
    let truncated = false;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 10) hasNewline = true;
      if (isSpace(code)) {
        if (out.length > 0) pendingSpace = true;
        continue;
      }
      if (out.length >= REASONING_LINE) {
        truncated = true;
        break;
      }
      if (pendingSpace) {
        if (out.length + 1 >= REASONING_LINE) {
          truncated = true;
          break;
        }
        out += ' ';
        pendingSpace = false;
      }
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        if (out.length + 2 > REASONING_LINE) {
          truncated = true;
          break;
        }
        out += text[i] + text[++i];
        continue;
      }
      out += text[i];
    }

    return {
      line: truncated ? `${out}…` : out,
      expandable: truncated || out.length > REASONING_EXPAND_MIN || hasNewline,
    };
  }

  /**
   * Collapse whitespace from the end of a live folded reasoning step, scanning only the
   * trailing window needed for `REASONING_LINE` characters.
   */
  function tailReasoningPreview(text: string): string {
    const chars: string[] = [];
    let pendingSpace = false;
    let truncated = false;

    for (let i = text.length - 1; i >= 0; i--) {
      const code = text.charCodeAt(i);
      if (isSpace(code)) {
        if (chars.length > 0) pendingSpace = true;
        continue;
      }
      if (chars.length >= REASONING_LINE) {
        truncated = true;
        break;
      }
      if (pendingSpace) {
        chars.push(' ');
        pendingSpace = false;
        if (chars.length >= REASONING_LINE) {
          truncated = true;
          break;
        }
      }
      chars.push(text[i]);
    }

    if (truncated && chars.length > 0) {
      const edge = chars[chars.length - 1].charCodeAt(0);
      if (edge >= 0xdc00 && edge <= 0xdfff) chars.pop();
    }

    const tail = chars.reverse().join('');
    return truncated ? `…${tail}` : tail;
  }

  const reasoningHead = $derived(
    item.kind === 'reasoning' && !active ? headReasoningPreview(item.text) : null,
  );

  const reasoningLine = $derived.by(() => {
    if (item.kind !== 'reasoning') return '';
    // Still arriving with its block closed by the user: follow its end. Otherwise its start.
    if (active && !expanded) return tailReasoningPreview(item.text);
    return reasoningHead ? reasoningHead.line : headReasoningPreview(item.text).line;
  });

  const expandable = $derived(
    item.kind === 'tool'
      ? Boolean(item.args || item.result) || item.state === 'unknown'
      : item.kind === 'reasoning'
        ? active || Boolean(reasoningHead?.expandable)
        : item.detail !== null,
  );

  const toolResult = $derived(
    expanded && item.kind === 'tool' ? formatToolResult(item.result) : null,
  );
  const toolArgs = $derived(expanded && item.kind === 'tool' ? formatToolArgs(item.args) : '');

  const stateLabel = $derived(
    item.kind !== 'tool'
      ? ''
      : item.state === 'running'
        ? 'running'
        : item.state === 'error'
          ? 'failed'
          : item.state === 'unknown'
            ? 'no result recorded'
            : 'done',
  );
</script>

{#snippet line()}
  {#if item.kind === 'tool'}
    <span class="iris-activity-glyph" aria-hidden="true">
      {#if item.state === 'running'}
        <span class="iris-activity-spinner"></span>
      {:else if item.state === 'error'}
        ✕
      {:else if item.state === 'unknown'}
        ○
      {:else}
        ✓
      {/if}
    </span>
    <span class="iris-activity-name">{item.name}</span>
    <span class="sr-only">{stateLabel}</span>
    <span class="iris-activity-summary">{item.summary}</span>
    {#if item.durationSec !== null && item.state !== 'running'}
      <span class="iris-activity-duration">{formatDuration(item.durationSec)}</span>
    {/if}
  {:else if item.kind === 'reasoning'}
    <span class="iris-activity-glyph" aria-hidden="true">·</span>
    <span class="iris-activity-summary iris-activity-reasoning">
      {#if active && expanded}Thinking…{:else}{reasoningLine}{/if}
    </span>
  {:else}
    <span class="iris-activity-glyph" aria-hidden="true">{item.tone === 'error' ? '!' : '·'}</span>
    <span class="iris-activity-summary">{item.text}</span>
  {/if}
{/snippet}

<div
  class="iris-activity-item"
  data-activity-item={item.kind}
  data-state={item.kind === 'tool' ? item.state : item.kind === 'status' ? item.tone : undefined}
  data-live-reasoning={item.kind === 'reasoning' && active ? 'true' : undefined}
  data-error={(item.kind === 'tool' && item.state === 'error') ||
  (item.kind === 'status' && item.tone === 'error')
    ? 'true'
    : undefined}
>
  {#if expandable}
    <button
      type="button"
      class="iris-activity-line iris-activity-button"
      aria-expanded={expanded}
      onclick={onToggle}
    >
      {@render line()}
    </button>
  {:else}
    <div class="iris-activity-line">
      {@render line()}
    </div>
  {/if}

  {#if expanded && expandable}
    {#if item.kind === 'tool'}
      <div class="iris-activity-detail">
        {#if toolArgs}
          <div class="iris-activity-detail-label">Arguments</div>
          <pre class="iris-activity-pre">{toolArgs}</pre>
        {/if}
        {#if toolResult && toolResult.body}
          <div class="iris-activity-detail-label">
            Result{#if toolResult.meta}<span class="iris-activity-detail-meta">&nbsp;· {toolResult.meta}</span>{/if}
          </div>
          <pre class="iris-activity-pre">{toolResult.body}</pre>
        {:else if item.state === 'running'}
          <div class="iris-activity-detail-label">Still running</div>
        {:else if item.state === 'unknown'}
          <div class="iris-activity-detail-label">No result was recorded for this call.</div>
        {/if}
      </div>
    {:else if item.kind === 'reasoning'}
      <ActivityReasoning text={item.text} live={active} />
    {:else}
      <div class="iris-activity-detail">
        <pre class="iris-activity-pre">{item.detail ?? item.text}</pre>
      </div>
    {/if}
  {/if}
</div>
