<script lang="ts">
  import { untrack } from 'svelte';
  import {
    describeProbe,
    probeMatchesUrl,
    toSandboxInput,
    validateSandboxForm,
    type SandboxConfig,
    type SandboxFieldErrors,
    type SandboxForm,
    type SandboxProbeResult,
    type SandboxTone,
  } from '../sandboxes';
  import { createSandbox, testSandboxConnection, updateSandbox } from '../sandboxesIpc';
  import { parseCommandError } from '../settings/workspace';
  import WorkspaceField from '../settings/WorkspaceField.svelte';

  /**
   * The form of one browser sandbox: name, address, description, the connection test and
   * where the sandbox is shown, and the agent tools that open and close it. Used by the guided setup
   * and by Settings → Sandboxes.
   *
   * Saving always follows a connection test of the address in the form. A sandbox that
   * answers is saved with the display the test worked out (unless the user picked the other
   * one afterwards). One that does not answer is not saved silently: the result is shown and
   * the button becomes **Save anyway**.
   */
  interface Props {
    /** Every configured sandbox, for the duplicate-name check. */
    sandboxes: readonly SandboxConfig[];
    /** The sandbox being edited, or null for a new one. */
    editing?: SandboxConfig | null;
    initial: SandboxForm;
    /** Shown under the address field. */
    urlHint?: string;
    idPrefix: string;
    /** `tested` is the connection test the save followed, so its reason can stay on screen. */
    onSaved: (
      sandboxes: SandboxConfig[],
      savedId: string | null,
      tested: SandboxProbeResult | null,
    ) => void;
    onCancel?: () => void;
  }

  let {
    sandboxes,
    editing = null,
    initial,
    urlHint = '',
    idPrefix,
    onSaved,
    onCancel,
  }: Props = $props();

  const TINT: Record<SandboxTone, string> = {
    ok: 'iris-tint-ok',
    warn: 'iris-tint-warn',
    err: 'iris-tint-err',
    dim: 'iris-card-subtle',
  };

  let form = $state<SandboxForm>(untrack(() => ({ ...initial })));
  let errors = $state<SandboxFieldErrors>({});
  let formError = $state<string | null>(null);
  let testing = $state(false);
  let saving = $state(false);
  let result = $state<SandboxProbeResult | null>(null);
  /** The user picked a display after the test; the test no longer changes it. */
  let displayChosen = $state(false);
  let testRequest = 0;

  const tested = $derived(probeMatchesUrl(result, form.url));
  const shown = $derived(tested ? result : null);
  const summary = $derived(shown ? describeProbe(shown) : null);
  /** The address was tested and did not answer: saving needs a second, explicit click. */
  const saveAnyway = $derived(Boolean(shown) && shown?.outcome !== 'reachable');
  const busy = $derived(testing || saving);

  function clearError(field: keyof SandboxFieldErrors) {
    if (errors[field]) errors = { ...errors, [field]: undefined };
    formError = null;
  }

  function validate(): boolean {
    errors = validateSandboxForm(form, sandboxes, editing?.id ?? null);
    return Object.values(errors).every((message) => !message);
  }

  async function runTest(): Promise<SandboxProbeResult | null> {
    const request = ++testRequest;
    testing = true;
    formError = null;
    try {
      const next = await testSandboxConnection(form.url);
      if (request !== testRequest) return null;
      result = next;
      if (next.outcome === 'invalid_url') errors = { ...errors, url: next.message };
      if (next.outcome === 'reachable' && next.displayMode && !displayChosen) {
        form.displayMode = next.displayMode;
      }
      return next;
    } catch (err) {
      if (request === testRequest) formError = parseCommandError(err).message;
      return null;
    } finally {
      if (request === testRequest) testing = false;
    }
  }

  async function handleTest() {
    errors = { ...errors, url: validateSandboxForm(form, sandboxes, editing?.id ?? null).url };
    if (errors.url) return;
    displayChosen = false;
    await runTest();
  }

  async function handleSubmit() {
    if (busy || !validate()) return;
    if (!tested) {
      const next = await runTest();
      // No answer: show the result and wait for an explicit "Save anyway".
      if (!next || next.outcome !== 'reachable') return;
    }
    saving = true;
    formError = null;
    try {
      const input = toSandboxInput(form);
      const before = new Set(sandboxes.map((sandbox) => sandbox.id));
      const list = editing ? await updateSandbox(editing.id, input) : await createSandbox(input);
      const savedId = editing?.id ?? list.find((sandbox) => !before.has(sandbox.id))?.id ?? null;
      onSaved(list, savedId, probeMatchesUrl(result, form.url) ? result : null);
    } catch (err) {
      const failure = parseCommandError(err);
      errors = { ...errors, ...failure.fields };
      formError = Object.keys(failure.fields).length > 0 ? null : failure.message;
    } finally {
      saving = false;
    }
  }

  function chooseDisplay(mode: SandboxForm['displayMode']) {
    form.displayMode = mode;
    displayChosen = true;
  }

  const saveLabel = $derived(
    saving
      ? 'Saving…'
      : testing
        ? 'Testing…'
        : saveAnyway
          ? 'Save anyway'
          : editing
            ? 'Save changes'
            : tested
              ? 'Save sandbox'
              : 'Test and save',
  );
</script>

<form
  class="space-y-3"
  data-sandbox-form
  novalidate
  onsubmit={(e) => {
    e.preventDefault();
    void handleSubmit();
  }}
>
  <WorkspaceField label="Name" forId="{idPrefix}-name" error={errors.name}>
    <input
      id="{idPrefix}-name"
      type="text"
      class="iris-input w-full px-2.5 py-1.5 text-xs"
      placeholder="My browser sandbox"
      autocomplete="off"
      aria-invalid={errors.name ? 'true' : undefined}
      aria-describedby={errors.name ? `${idPrefix}-name-error` : undefined}
      bind:value={form.name}
      oninput={() => clearError('name')}
    />
  </WorkspaceField>

  <WorkspaceField
    label="Address"
    forId="{idPrefix}-url"
    error={errors.url}
    hint={urlHint || 'An http:// or https:// address, the one you would open in a browser.'}
  >
    <input
      id="{idPrefix}-url"
      type="url"
      inputmode="url"
      spellcheck="false"
      autocomplete="off"
      class="iris-input w-full px-2.5 py-1.5 font-mono text-scaled-[11px]"
      placeholder="https://sandbox.example.com/"
      aria-invalid={errors.url ? 'true' : undefined}
      aria-describedby={errors.url ? `${idPrefix}-url-error` : undefined}
      bind:value={form.url}
      oninput={() => clearError('url')}
    />
  </WorkspaceField>

  <WorkspaceField
    label="Description (optional)"
    forId="{idPrefix}-description"
    error={errors.description}
  >
    <input
      id="{idPrefix}-description"
      type="text"
      class="iris-input w-full px-2.5 py-1.5 text-xs"
      placeholder="What this sandbox is for"
      autocomplete="off"
      aria-invalid={errors.description ? 'true' : undefined}
      bind:value={form.description}
      oninput={() => clearError('description')}
    />
  </WorkspaceField>

  <WorkspaceField
    label="Open when an agent uses these tools (optional)"
    forId="{idPrefix}-agent-tools"
    error={errors.agentTools}
    hint="Tool names, or parts of names, separated by commas. When an agent in the chat you are looking at starts one, the rail opens on this sandbox. Tool names are shown in the chat as the agent works."
  >
    <input
      id="{idPrefix}-agent-tools"
      type="text"
      spellcheck="false"
      autocomplete="off"
      class="iris-input w-full px-2.5 py-1.5 font-mono text-scaled-[11px]"
      placeholder="remote_browser, remote_computer"
      aria-invalid={errors.agentTools ? 'true' : undefined}
      aria-describedby={errors.agentTools ? `${idPrefix}-agent-tools-error` : undefined}
      bind:value={form.agentTools}
      oninput={() => clearError('agentTools')}
    />
  </WorkspaceField>

  <WorkspaceField
    label="Close when an agent uses these tools (optional)"
    forId="{idPrefix}-release-tools"
    error={errors.releaseTools}
    hint="The tools an agent calls when it is done with this sandbox, written the same way. When one succeeds, the Sandbox tab that opened for that agent closes. A tab you opened yourself stays open."
  >
    <input
      id="{idPrefix}-release-tools"
      type="text"
      spellcheck="false"
      autocomplete="off"
      class="iris-input w-full px-2.5 py-1.5 font-mono text-scaled-[11px]"
      placeholder="remote_release"
      aria-invalid={errors.releaseTools ? 'true' : undefined}
      aria-describedby={errors.releaseTools ? `${idPrefix}-release-tools-error` : undefined}
      bind:value={form.releaseTools}
      oninput={() => clearError('releaseTools')}
    />
  </WorkspaceField>

  <div class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
        data-sandbox-test
        disabled={busy}
        onclick={() => void handleTest()}
      >
        {testing ? 'Testing…' : 'Test connection'}
      </button>
      <span class="min-w-0 flex-1 text-scaled-[11px] leading-relaxed iris-dim">
        Iris checks that the address answers and whether it can be shown inside the rail.
      </span>
    </div>

    {#if shown && summary}
      <div
        class="{TINT[summary.tone]} space-y-1 rounded-lg px-3 py-2 text-xs"
        role="status"
        data-sandbox-test-result={shown.outcome}
        data-display-mode={shown.displayMode ?? ''}
      >
        <div class="font-medium">
          {summary.title}{#if shown.latencyMs !== null && shown.outcome === 'reachable'}
            <span class="font-normal iris-dim">&nbsp;· {shown.latencyMs} ms</span>{/if}
        </div>
        <p class="leading-relaxed">{shown.message}</p>
        {#if saveAnyway}
          <p class="leading-relaxed">
            You can still save it, for example when the sandbox is switched off right now. Iris
            checks again every time you open it.
          </p>
        {/if}
      </div>
    {/if}
  </div>

  {#if shown?.outcome === 'reachable' || editing}
    <fieldset class="min-w-0 space-y-1">
      <legend class="text-scaled-[11px] font-medium iris-muted">Where it is shown</legend>
      <div class="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Where the sandbox is shown">
        {#each [['embedded', 'Inside the rail'], ['window', 'In its own window']] as const as [mode, label] (mode)}
          <button
            type="button"
            role="radio"
            aria-checked={form.displayMode === mode}
            class="{form.displayMode === mode ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
            data-display-choice={mode}
            onclick={() => chooseDisplay(mode)}
          >
            {label}
          </button>
        {/each}
      </div>
      {#if shown?.outcome === 'reachable' && shown.displayMode && shown.displayMode !== form.displayMode}
        <p class="text-scaled-[11px] leading-relaxed" style="color: var(--warn-ink);">
          {shown.displayMode === 'window'
            ? 'The test found that this sandbox refuses to be shown inside another app. Inside the rail, Iris will explain that instead of showing it.'
            : 'The test found that this sandbox can be shown inside the rail.'}
        </p>
      {/if}
    </fieldset>
  {/if}

  {#if formError}
    <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{formError}</p>
  {/if}

  <div class="flex flex-wrap items-center justify-end gap-2">
    {#if onCancel}
      <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={onCancel}>
        Cancel
      </button>
    {/if}
    <button
      type="submit"
      class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
      data-sandbox-save
      disabled={busy}
    >
      {saveLabel}
    </button>
  </div>
</form>
