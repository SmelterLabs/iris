<script lang="ts">
  /**
   * Shown in place of a transcript, or of a whole chat, that could not be drawn, so that the
   * rest of Iris keeps working. Drawing is tried again when `watch` changes or on request.
   */
  interface Props {
    /** What was to be drawn: a new value is a reason to try again. */
    watch: unknown;
    onRetry: () => void;
  }

  let { watch, onRetry }: Props = $props();

  let failedWith: { watch: unknown } | null = null;
  $effect(() => {
    const now = watch;
    if (failedWith === null) failedWith = { watch: now };
    else if (failedWith.watch !== now) onRetry();
  });
</script>

<div class="iris-chat-column py-4">
  <div class="iris-tint-err flex items-center justify-between gap-2 rounded-xl p-3 text-xs" role="alert" data-transcript-error>
    <span class="min-w-0 break-words">Iris could not show this chat. Its messages are safe on the gateway, and your other chats still work.</span>
    <button type="button" class="iris-control shrink-0 px-2.5 py-1" onclick={onRetry}>Try again</button>
  </div>
</div>
