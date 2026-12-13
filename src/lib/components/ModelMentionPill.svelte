<script lang="ts">
  import { describeModel, describeProvider, modelAccessibleName } from '../modelDisplay';
  import { modelTint, modelTintStyle } from '../modelTint';
  import ModelLogo from './ModelLogo.svelte';

  /**
   * An `@model:` mention inside the text of a sent message: a rounded pill in the model's
   * tint with its logo and readable name. It is static; the working halo is never shown here.
   *
   * The token as it was typed is the only text of the pill in the document. It is laid over
   * the pill in transparent ink, so it is what a pointer selects and what the selection
   * highlight is drawn on, and the pill is selected as a whole. The readable name is drawn by
   * the stylesheet and is never part of a selection. Selecting and copying therefore yields
   * the original `@model:...` text, for the pill alone or with the text around it.
   *
   * Assistive technology reads the pill in the sentence as text, not as a picture: the lab,
   * the name, and the provider or route behind it, all from the stylesheet too. The typed
   * token is hidden from it.
   *
   * The markup has no white space between its elements: the pill sits in text that keeps
   * its white space, and must add none of its own.
   */
  interface Props {
    /** The token exactly as typed, `@model:` included. */
    token: string;
    /** What follows `@model:`: a model id, or the name of a route. */
    target: string;
    /** Provider the model is offered through, when known. */
    provider?: string | null;
    /** For a named route: the name as configured, shown in place of the model's. */
    routeName?: string | null;
    /** For a named route: the model the route runs. */
    routeModel?: string | null;
  }

  let { token, target, provider = null, routeName = null, routeModel = null }: Props = $props();

  /** The id the logo, name and tint come from. */
  const model = $derived(routeName && routeModel ? routeModel : target);
  const display = $derived(describeModel(model, { provider }));
  const tint = $derived(modelTint(model, { provider }));
  const spokenModel = $derived(modelAccessibleName(model, { provider }));

  /** The provider's name, unless it is the lab that is already read with the model. */
  const service = $derived.by(() => {
    const slug = provider?.trim();
    if (!slug) return null;
    const label = describeProvider(slug).iconLabel ?? slug;
    return label === display.labName ? null : label;
  });

  /** Read before and after the visible name; never shown. */
  const spokenBefore = $derived(routeName ? 'route ' : display.labName ? `${display.labName} ` : '');
  const spokenAfter = $derived(
    routeName
      ? `, ${spokenModel}${service ? ` through ${service}` : ''}`
      : service
        ? ` through ${service}`
        : '',
  );
  const tooltip = $derived(routeName ? `${token} · ${spokenModel}` : token);
</script>

<span class="iris-mention-pill" style={modelTintStyle(tint)} title={tooltip} data-model-mention={target} data-model-tint={tint.id} data-route={routeName ?? undefined} data-spoken-after={spokenAfter}><ModelLogo {model} {provider} size={15} ring={false} decorative /><span class="iris-mention-name" data-name={routeName ?? display.name} data-spoken-before={spokenBefore}><span class="iris-mention-token" aria-hidden="true">{token}</span></span></span>

<style>
  /*
   * An inline box, and not a flex or inline-block one: a webview puts line breaks around
   * the text of those when it copies a selection, and the token must copy in its line.
   * It is also what the token over it is placed against.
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
    /* One unit: a press or a drag inside the pill selects the whole token. */
    -webkit-user-select: all;
    user-select: all;
  }
  .iris-mention-pill :global(.iris-model-logo) {
    margin-right: 0.5em;
  }
  /* Centred on the lower-case letters of the name. */
  .iris-mention-pill :global(.iris-model-logo .iris-lab-icon) {
    vertical-align: -0.22em;
  }
  /* The readable name is drawn, not written, so it is never part of what is copied. */
  .iris-mention-name::after {
    content: attr(data-name);
  }
  /* Read with the name and never seen: generated too, so it is not copied either. */
  .iris-mention-name::before {
    content: attr(data-spoken-before);
  }
  .iris-mention-pill::after {
    content: attr(data-spoken-after);
  }
  .iris-mention-name::before,
  .iris-mention-pill::after {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  /*
   * The typed token: unseen, and exactly as large as the pill, so the pill can be pressed,
   * dragged over and shown selected like the text around it.
   */
  .iris-mention-token {
    position: absolute;
    inset: 0;
    overflow: hidden;
    border-radius: inherit;
    color: transparent;
    /* A forced-colours theme would otherwise paint the token over the name. */
    forced-color-adjust: none;
  }
  /* Selected, the token shows the highlight and still no ink. */
  .iris-mention-token::selection {
    color: transparent;
  }
</style>
