<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import SandboxForm from '../components/SandboxForm.svelte';
  import SandboxSetupGuide from '../components/SandboxSetupGuide.svelte';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';
  import {
    describeProbe,
    displayModeLabel,
    sandboxFormFrom,
    sandboxNameError,
    type SandboxConfig,
    type SandboxProbeResult,
    type SandboxTone,
  } from '../sandboxes';
  import {
    listSandboxes,
    listenSandboxesChanged,
    removeSandbox,
    renameSandbox,
    testSandboxConnection,
    updateSandbox,
  } from '../sandboxesIpc';
  import { onEventsMissed } from '../transport';
  import SettingGroup from './SettingGroup.svelte';
  import WorkspaceField from './WorkspaceField.svelte';
  import type { SettingsSectionProps } from './types';
  import { parseCommandError } from './workspace';

  /**
   * "Sandboxes": the remote browsers shown in the Sandbox tab of the workspace rail. Add
   * (through the guided setup), edit, rename, remove and test them.
   *
   * Reads and writes through its own commands, and the Sandbox tab follows through
   * `iris://sandboxes-changed`.
   */
  let { onHeaderActionChange }: Partial<SettingsSectionProps> = $props();
  const TINT: Record<SandboxTone, string> = {
    ok: 'iris-tint-ok',
    warn: 'iris-tint-warn',
    err: 'iris-tint-err',
    dim: 'iris-card-subtle',
  };

  type Mode =
    | { kind: 'idle' }
    | { kind: 'add' }
    | { kind: 'edit'; id: string }
    | { kind: 'rename'; id: string };

  interface RowTest {
    result: SandboxProbeResult;
    /** Set when the test changed where the sandbox is shown. */
    changedTo: SandboxConfig['displayMode'] | null;
  }

  let sandboxes = $state<SandboxConfig[] | null>(null);
  let loadError = $state<string | null>(null);
  let mode = $state<Mode>({ kind: 'idle' });

  let renameValue = $state('');
  let renameError = $state<string | null>(null);
  let renaming = $state(false);

  let testingId = $state<string | null>(null);
  let tests = $state<Record<string, RowTest>>({});
  let rowErrors = $state<Record<string, string>>({});

  let unlisten: (() => void) | null = null;
  let destroyed = false;

  const list = $derived(sandboxes ?? []);
  /** With nothing configured the guided setup is the page; no button has to be found first. */
  const showGuide = $derived(
    sandboxes !== null && (mode.kind === 'add' || (list.length === 0 && mode.kind === 'idle')),
  );

  const stopMissed = onEventsMissed(() => {
    void listSandboxes().then(
      (list) => {
        if (!destroyed) sandboxes = list;
      },
      () => {
        // The list on screen stays.
      },
    );
  });

  onMount(() => {
    void (async () => {
      try {
        const stop = await listenSandboxesChanged((next) => (sandboxes = next));
        if (destroyed) stop();
        else unlisten = stop;
        sandboxes = await listSandboxes();
      } catch (err) {
        loadError = parseCommandError(err).message;
        sandboxes = [];
      }
    })();
  });

  onDestroy(() => {
    destroyed = true;
    unlisten?.();
    stopMissed();
    onHeaderActionChange?.(null);
  });

  $effect(() => {
    if (list.length > 0) {
      onHeaderActionChange?.({
        label: 'Add sandbox',
        disabled: mode.kind === 'add',
        onClick: () => (mode = { kind: 'add' }),
      });
    } else {
      onHeaderActionChange?.(null);
    }
  });

  function closeMode() {
    mode = { kind: 'idle' };
    renameError = null;
  }

  function handleSaved(
    next: SandboxConfig[],
    savedId: string | null,
    tested: SandboxProbeResult | null,
  ) {
    sandboxes = next;
    if (savedId) {
      forgetRow(savedId);
      // Keep the reason of the test the save followed on the sandbox's row.
      if (tested) tests = { ...tests, [savedId]: { result: tested, changedTo: null } };
    }
    closeMode();
  }

  function forgetRow(id: string) {
    const { [id]: _test, ...restTests } = tests;
    tests = restTests;
    const { [id]: _error, ...restErrors } = rowErrors;
    rowErrors = restErrors;
  }

  /** Rename opens with its field focused and the old name selected, ready to type over. */
  function focusAndSelect(node: HTMLInputElement) {
    node.focus();
    node.select();
  }

  function openRename(sandbox: SandboxConfig) {
    renameValue = sandbox.name;
    renameError = null;
    mode = { kind: 'rename', id: sandbox.id };
  }

  async function saveRename(sandbox: SandboxConfig) {
    renameError = sandboxNameError(renameValue, list, sandbox.id);
    if (renameError || renaming) return;
    renaming = true;
    try {
      sandboxes = await renameSandbox(sandbox.id, renameValue.trim());
      closeMode();
    } catch (err) {
      const failure = parseCommandError(err);
      renameError = failure.fields.name ?? failure.message;
    } finally {
      renaming = false;
    }
  }

  async function confirmRemove(sandbox: SandboxConfig, opener: HTMLElement) {
    const confirmed = await confirmDialog({
      title: 'Remove sandbox?',
      message: `Remove ${quoteSubject(sandbox.name, 'this sandbox')} from Iris?`,
      detail: 'Only the entry in Iris is removed. The sandbox itself keeps running where it is hosted.',
      confirmLabel: 'Remove',
      destructive: true,
      returnFocus: opener,
    });
    if (!confirmed) return;
    try {
      sandboxes = await removeSandbox(sandbox.id);
      forgetRow(sandbox.id);
      if (mode.kind !== 'idle' && mode.kind !== 'add' && mode.id === sandbox.id) closeMode();
    } catch (err) {
      rowErrors = { ...rowErrors, [sandbox.id]: parseCommandError(err).message };
    }
  }

  /** Test a saved sandbox and store the display the test works out, saying so. */
  async function testRow(sandbox: SandboxConfig) {
    if (testingId) return;
    testingId = sandbox.id;
    forgetRow(sandbox.id);
    try {
      const result = await testSandboxConnection(sandbox.url);
      let changedTo: RowTest['changedTo'] = null;
      if (
        result.outcome === 'reachable' &&
        result.displayMode &&
        result.displayMode !== sandbox.displayMode
      ) {
        sandboxes = await updateSandbox(sandbox.id, {
          name: sandbox.name,
          url: sandbox.url,
          description: sandbox.description ?? null,
          displayMode: result.displayMode,
        });
        changedTo = result.displayMode;
      }
      tests = { ...tests, [sandbox.id]: { result, changedTo } };
    } catch (err) {
      rowErrors = { ...rowErrors, [sandbox.id]: parseCommandError(err).message };
    } finally {
      testingId = null;
    }
  }
</script>

{#snippet addSandboxAction()}
  {#if list.length > 0 && !onHeaderActionChange}
    <button
      type="button"
      class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
      data-sandbox-add
      disabled={mode.kind === 'add'}
      onclick={() => (mode = { kind: 'add' })}
    >
      Add sandbox
    </button>
  {/if}
{/snippet}

<div class="space-y-6" data-sandboxes-section>
  {#if loadError}
    <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
  {/if}

  {#if sandboxes === null}
    <p class="text-xs iris-dim" role="status">Loading…</p>
  {/if}

  {#if showGuide}
    <SettingGroup title={list.length === 0 ? 'Connect your first sandbox' : 'New sandbox'}>
      <div class="px-4 py-3.5">
        <SandboxSetupGuide
          sandboxes={list}
          idPrefix="settings-sandbox-new"
          onSaved={handleSaved}
          onCancel={list.length > 0 ? closeMode : undefined}
        />
      </div>
    </SettingGroup>
  {/if}

  {#if list.length > 0}
    <SettingGroup
      title="Configured sandboxes"
      note="Iris stores only the name and address; you sign in inside the sandbox."
      action={addSandboxAction}
    >
      {#each list as sandbox (sandbox.id)}
        {@const editing = mode.kind === 'edit' && mode.id === sandbox.id}
        {@const renamingThis = mode.kind === 'rename' && mode.id === sandbox.id}
        {@const test = tests[sandbox.id]}
        {@const summary = test ? describeProbe(test.result) : null}
        <div class="px-4 py-3.5" data-sandbox-row={sandbox.id}>
          <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <div class="min-w-0 flex-1 max-md:basis-full">
              <div class="flex flex-wrap items-center gap-2">
                <span class="truncate text-scaled-[13px] font-medium iris-ink" data-sandbox-name>{sandbox.name}</span>
                <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px] iris-dim" data-sandbox-mode={sandbox.displayMode}>
                  {displayModeLabel(sandbox.displayMode)}
                </span>
              </div>
              <div class="mt-1 select-text break-all font-mono text-xs iris-muted">{sandbox.url}</div>
              {#if sandbox.description}
                <div class="mt-1 break-words text-xs leading-relaxed iris-dim">{sandbox.description}</div>
              {/if}
            </div>
            <div class="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                data-sandbox-row-test
                disabled={testingId !== null}
                onclick={() => void testRow(sandbox)}
              >
                {testingId === sandbox.id ? 'Testing…' : 'Test connection'}
              </button>
              <button
                type="button"
                class="{renamingThis ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
                aria-expanded={renamingThis}
                data-sandbox-rename
                onclick={() => (renamingThis ? closeMode() : openRename(sandbox))}
              >
                Rename
              </button>
              <button
                type="button"
                class="{editing ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
                aria-expanded={editing}
                data-sandbox-edit
                onclick={() => (editing ? closeMode() : (mode = { kind: 'edit', id: sandbox.id }))}
              >
                Edit
              </button>
              <button
                type="button"
                class="iris-control px-2.5 py-1 text-xs"
                data-sandbox-remove
                onclick={(e) => void confirmRemove(sandbox, e.currentTarget)}
              >
                Remove
              </button>
            </div>
          </div>

          {#if rowErrors[sandbox.id]}
            <p class="iris-tint-err mt-3 rounded-lg px-3 py-2 text-xs" role="alert">
              {rowErrors[sandbox.id]}
            </p>
          {/if}

          {#if test && summary}
            <div
              class="{TINT[summary.tone]} mt-3 space-y-1 rounded-lg px-3 py-2 text-xs"
              role="status"
              data-sandbox-test-result={test.result.outcome}
            >
              <div class="font-medium">
                {summary.title}{#if test.result.latencyMs !== null && test.result.outcome === 'reachable'}
                  <span class="font-normal iris-dim">&nbsp;· {test.result.latencyMs} ms</span>{/if}
              </div>
              <p class="leading-relaxed">{test.result.message}</p>
              {#if test.changedTo}
                <p class="leading-relaxed" data-sandbox-mode-changed={test.changedTo}>
                  Saved: this sandbox now {test.changedTo === 'window'
                    ? 'opens in its own window'
                    : 'shows inside the rail'}.
                </p>
              {/if}
            </div>
          {/if}

          {#if renamingThis}
            <form
              class="mt-3 flex flex-wrap items-start gap-2"
              novalidate
              onsubmit={(e) => {
                e.preventDefault();
                void saveRename(sandbox);
              }}
            >
              <div class="min-w-[12rem] flex-1">
                <WorkspaceField label="New name" forId="sandbox-rename-{sandbox.id}" error={renameError}>
                  <input
                    id="sandbox-rename-{sandbox.id}"
                    type="text"
                    class="iris-input w-full px-2.5 py-1.5 text-xs"
                    autocomplete="off"
                    use:focusAndSelect
                    aria-invalid={renameError ? 'true' : undefined}
                    bind:value={renameValue}
                    oninput={() => (renameError = null)}
                  />
                </WorkspaceField>
              </div>
              <div class="mt-[1.15rem] flex items-center gap-2">
                <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>
                  Cancel
                </button>
                <button
                  type="submit"
                  class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
                  disabled={renaming}
                >
                  {renaming ? 'Saving…' : 'Save name'}
                </button>
              </div>
            </form>
          {/if}

          {#if editing}
            <div class="iris-hairline-t mt-3 pt-3">
              <SandboxForm
                sandboxes={list}
                editing={sandbox}
                initial={sandboxFormFrom(sandbox)}
                idPrefix="settings-sandbox-{sandbox.id}"
                onSaved={handleSaved}
                onCancel={closeMode}
              />
            </div>
          {/if}
        </div>
      {/each}
    </SettingGroup>
  {/if}
</div>
