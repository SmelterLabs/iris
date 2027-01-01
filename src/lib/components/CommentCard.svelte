<script lang="ts">
  import { tick } from 'svelte';
  import { cancelComment, draftComment, removeComment, saveComment } from '../fileCommentStore.svelte';
  import type { FileComment } from '../fileComments';
  import { detectPlatform, formatChord } from '../shortcuts';

  /** One comment in the Artifacts tab: its text with Edit and Remove, or its editor. */
  interface Props {
    comment: FileComment;
    /** `contentVersion` of the text on screen. */
    version: string;
    /** The commented words or line are no longer in the file. */
    missing?: boolean;
  }

  let { comment, version, missing = false }: Props = $props();

  let editor = $state<HTMLTextAreaElement | null>(null);
  let editButton = $state<HTMLButtonElement | null>(null);
  const saveChord = formatChord({ key: 'Enter', mod: true }, detectPlatform());

  async function edit() {
    draftComment(comment, comment.body);
    await tick();
    editor?.focus();
  }

  async function save() {
    saveComment(comment, missing ? null : version);
    await tick();
    editButton?.focus({ preventScroll: true });
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      void save();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      // Never throws away words that are only here: that is what Cancel is for.
      if ((comment.draft ?? '').trim() === comment.body) cancelComment(comment);
    }
  }
</script>

<div class="iris-comment" role="group" aria-label="Your comment" data-comment={comment.id}>
  {#if missing}
    <div class="mb-1.5 text-scaled-[11.5px] iris-muted" data-comment-missing>
      {comment.anchor.kind === 'line' ? 'This line is no longer here:' : 'These words are no longer here:'}
      <span class="line-clamp-3 break-words iris-text">“{comment.anchor.quote.trim()}”</span>
    </div>
  {/if}
  <div class="flex items-center gap-3 text-scaled-[11.5px]">
    <span class="flex-1 font-semibold iris-accent-ink">Your comment</span>
    {#if comment.draft === null}
      <button bind:this={editButton} type="button" class="iris-comment-link" onclick={edit}>Edit</button>
      <button type="button" class="iris-comment-link" onclick={() => removeComment(comment.id)}>
        Remove
      </button>
    {/if}
  </div>
  {#if comment.draft === null}
    <div class="mt-1 whitespace-pre-wrap break-words" data-comment-body>{comment.body}</div>
  {:else}
    <textarea
      bind:this={editor}
      value={comment.draft}
      oninput={(e) => draftComment(comment, e.currentTarget.value)}
      class="iris-comment-editor"
      rows="2"
      aria-label="Comment"
      placeholder="What should change?"
      onkeydown={handleKeydown}
    ></textarea>
    <div class="mt-1.5 flex items-center justify-end gap-1.5">
      <button type="button" class="iris-comment-button" onclick={() => cancelComment(comment)}>
        Cancel
      </button>
      <button
        type="button"
        class="iris-comment-button iris-btn-primary"
        title={`Save (${saveChord})`}
        disabled={!comment.draft.trim()}
        onclick={save}
      >
        Save
      </button>
    </div>
  {/if}
</div>
