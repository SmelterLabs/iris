<script lang="ts">
  import {
    DOCKER_EXAMPLE_COMMAND,
    DOCKER_EXAMPLE_HTTPS_URL,
    DOCKER_EXAMPLE_URL,
    SANDBOX_TEMPLATES,
    formFromTemplate,
    type SandboxConfig,
    type SandboxProbeResult,
    type SandboxTemplate,
  } from '../sandboxes';
  import SandboxForm from './SandboxForm.svelte';
  import SandboxIcon from './SandboxIcon.svelte';

  /**
   * The guided setup of a browser sandbox, in three steps: why, a starting point, and the
   * connection test before saving. Shown by the Sandbox tab while no sandbox is configured
   * and by Settings → Sandboxes when one is added.
   */
  interface Props {
    sandboxes: readonly SandboxConfig[];
    idPrefix: string;
    onSaved: (
      sandboxes: SandboxConfig[],
      savedId: string | null,
      tested: SandboxProbeResult | null,
    ) => void;
    onCancel?: () => void;
  }

  let { sandboxes, idPrefix, onSaved, onCancel }: Props = $props();

  let template = $state<SandboxTemplate | null>(null);
  let copied = $state(false);
  let copyFailed = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  async function copyCommand() {
    if (copyTimer) clearTimeout(copyTimer);
    try {
      await navigator.clipboard.writeText(DOCKER_EXAMPLE_COMMAND);
      copied = true;
      copyFailed = false;
    } catch {
      // No clipboard access: the command stays selectable on screen.
      copied = false;
      copyFailed = true;
    }
    copyTimer = setTimeout(() => {
      copied = false;
      copyFailed = false;
    }, 2500);
  }
</script>

<ol class="space-y-4" data-sandbox-setup aria-label="Connect a browser sandbox">
  <li class="space-y-1.5" data-setup-step="1">
    <h3 class="flex items-center gap-2 text-scaled-[13px] font-medium iris-ink">
      <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px] iris-muted" aria-hidden="true">1</span>
      Why connect a sandbox?
    </h3>
    <p class="text-xs leading-relaxed iris-muted" data-setup-intro>
      A sandbox is a browser that keeps running on a computer or server you control, and Iris
      shows it next to the chat. Because it is yours and stays on, your logins, cookies and
      two-step sign-ins remain inside your own environment instead of a throwaway browser.
    </p>
  </li>

  <li class="space-y-2" data-setup-step="2">
    <h3 class="flex items-center gap-2 text-scaled-[13px] font-medium iris-ink">
      <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px] iris-muted" aria-hidden="true">2</span>
      Pick a starting point
    </h3>
    <div class="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-2">
      {#each SANDBOX_TEMPLATES as item (item.id)}
        {@const selected = template?.id === item.id}
        <button
          type="button"
          class="{selected
            ? 'iris-control-active'
            : 'iris-control'} flex min-w-0 flex-col items-start gap-0.5 px-3 py-2 text-left"
          aria-pressed={selected}
          data-sandbox-template={item.id}
          onclick={() => (template = item)}
        >
          <span class="text-xs font-medium iris-ink">{item.title}</span>
          <span class="text-scaled-[11px] leading-snug iris-muted">{item.summary}</span>
          {#if item.id === 'local-docker'}
            <span class="break-all font-mono text-scaled-[10px] iris-dim">{item.url}</span>
          {/if}
        </button>
      {/each}
    </div>

    <details class="iris-card-subtle px-3 py-2" data-sandbox-docker>
      <summary class="cursor-pointer text-xs iris-text">Don't have one yet?</summary>
      <div class="mt-2 space-y-2 text-scaled-[11px] leading-relaxed iris-muted">
        <p>
          With <span class="iris-text">Docker</span> installed, this one command starts a Chromium
          browser on this computer that keeps its logins between restarts:
        </p>
        <div class="flex items-start gap-2">
          <pre
            class="iris-input min-w-0 flex-1 select-text whitespace-pre-wrap [overflow-wrap:anywhere] px-2.5 py-2 font-mono text-scaled-[10.5px] leading-relaxed iris-text"
            data-sandbox-docker-command>{DOCKER_EXAMPLE_COMMAND}</pre>
          <button
            type="button"
            class="iris-control flex shrink-0 items-center gap-1 px-2 py-1 text-scaled-[11px]"
            aria-label="Copy the command"
            onclick={() => void copyCommand()}
          >
            <SandboxIcon name="copy" />
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        {#if copyFailed}
          <p role="status">Could not copy. Select the command and copy it by hand.</p>
        {/if}
        <p>
          Then choose <span class="iris-text">Local Docker Browser</span> above: its address,
          <span class="select-text font-mono iris-text">{DOCKER_EXAMPLE_URL}</span>, matches this
          command. If the picture stays blank there, use
          <span class="select-text font-mono iris-text">{DOCKER_EXAMPLE_HTTPS_URL}</span>
          instead; it has a self-signed certificate, so Iris opens it in its own window.
        </p>
        <p>
          The browser has no password of its own and the command only publishes it on this
          computer. The image is the Chromium image of LinuxServer.io; its documentation lists
          every option.
        </p>
      </div>
    </details>
  </li>

  <li class="space-y-2" data-setup-step="3">
    <h3 class="flex items-center gap-2 text-scaled-[13px] font-medium iris-ink">
      <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px] iris-muted" aria-hidden="true">3</span>
      Test the connection and save
    </h3>
    {#if template}
      {#key template.id}
        <SandboxForm
          {sandboxes}
          initial={formFromTemplate(template, sandboxes)}
          urlHint={template.urlHint}
          {idPrefix}
          {onSaved}
          {onCancel}
        />
      {/key}
    {:else}
      <p class="text-xs leading-relaxed iris-dim" data-setup-waiting>
        Pick a starting point in step 2 to fill in the form.
      </p>
      {#if onCancel}
        <div class="flex justify-end">
          <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={onCancel}>
            Cancel
          </button>
        </div>
      {/if}
    {/if}
  </li>
</ol>
