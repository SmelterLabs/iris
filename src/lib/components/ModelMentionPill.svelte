<script lang="ts">
  import { describeModel, modelAccessibleName } from '../modelDisplay';
  import { modelTint, modelTintStyle } from '../modelTint';
  import ModelLogo from './ModelLogo.svelte';

  /**
   * An `@model:` mention inside the text of a sent message: a rounded pill in the model's
   * tint with its logo and readable name. It is static; the working halo is never shown here.
   *
   * The token as it was typed stays the only text of the pill in the document, hidden from
   * view, and the readable name is drawn by the stylesheet. Selecting and copying a message
   * therefore yields the original `@model:...` text, in any selection that includes the pill.
   * Assistive technology reads the pill as one item named after the model.
   *
   * The markup has no white space between its elements: the pill sits in text that keeps
   * its white space, and must add none of its own.
   */
  interface Props {
    /** The token exactly as typed, `@model:` included. */
    token: string;
    /** The identifier after `@model:`. */
    target: string;
    /** Provider prefix of the identifier, when it has one. */
    provider?: string | null;
  }

  let { token, target, provider = null }: Props = $props();

  const display = $derived(describeModel(target, { provider }));
  const tint = $derived(modelTint(target, { provider }));
</script>

<span class="iris-mention-pill" style={modelTintStyle(tint)} role="img" aria-label={modelAccessibleName(target, { provider })} title={token} data-model-mention={target} data-model-tint={tint.id}><ModelLogo model={target} {provider} size={15} ring={false} decorative /><span class="iris-mention-name" data-name={display.name}><span class="iris-mention-token">{token}</span></span></span>

<style>
  /*
   * An inline box, and not a flex or inline-block one: a webview puts line breaks around
   * the text of those when it copies a selection, and the token must copy in its line.
   */
  .iris-mention-pill {
    display: inline;
    position: relative;
    top: -1px;
    margin: 0 2px;
    padding: 2px 0.83em 2px 0.58em;
    border-radius: 999px;
    /* 12px in a 13px message, and it follows the message's text size. */
    font-size: 0.92em;
    font-weight: 500;
    white-space: nowrap;
    background: var(--model-tint-bg);
    color: var(--model-tint-ink);
    box-shadow:
      inset 0 0 0 1px var(--model-tint-edge),
      inset 0 1px 0 var(--model-mention-sheen);
  }
  .iris-mention-pill :global(.iris-model-logo) {
    margin-right: 0.5em;
    /* Centred on the lower-case letters of the name. */
    vertical-align: -0.22em;
  }
  /* The readable name is drawn, not written, so it is never part of what is copied. */
  .iris-mention-name::after {
    content: attr(data-name);
  }
  /* The typed token: in the document and in every selection, taking no room on screen. */
  .iris-mention-token {
    font-size: 0;
  }
</style>
