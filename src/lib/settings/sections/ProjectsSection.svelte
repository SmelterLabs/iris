<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import FolderChooser from '../../components/FolderChooser.svelte';
  import { hiddenProjectKey } from '../../hiddenProjects';
  import {
    defaultFolderHostId,
    nextProjectName,
    suggestProjectName,
    type FolderVerdict,
  } from '../../projectFolder';
  import type { HiddenProject, ProjectConfig } from '../../types';
  import SettingGroup from '../SettingGroup.svelte';
  import WorkspaceField from '../WorkspaceField.svelte';
  import { settingsFocus } from '../settingsFocus.svelte';
  import type { SettingsSectionProps } from '../types';
  import {
    agentsUsingProject,
    countLabel,
    effectiveProjectName,
    parseCommandError,
    toProjectInput,
    validateProjectForm,
    type FieldErrors,
    type ProjectForm,
    type WorkspaceSnapshot,
  } from '../workspace';
  import {
    createProject,
    getWorkspace,
    removeProject,
    restoreProject,
    updateProject,
  } from '../workspaceIpc';

  /**
   * Settings → Projects: configured project folders and hidden projects.
   * Keeps the existing behavior until Step 4 adds the search filter redesign.
   */
  let { ui }: SettingsSectionProps = $props();

  type Mode =
    | { kind: 'idle' }
    | { kind: 'add-project' }
    | { kind: 'edit-project'; id: string }
    | { kind: 'remove-project'; id: string };

  let workspace = $state<WorkspaceSnapshot | null>(null);
  let loadError = $state<string | null>(null);

  let mode = $state<Mode>({ kind: 'idle' });
  let errors = $state<FieldErrors>({});
  let formError = $state<string | null>(null);
  let busy = $state(false);

  const hiddenProjects = $derived(ui.hiddenProjects ?? []);
  let restoring = $state<string | null>(null);
  let restoreError = $state<string | null>(null);

  let projectForm = $state<ProjectForm>({ name: '', path: '', defaultAgentId: '' });
  let projectRemoveChoice = $state<'clear' | 'reassign'>('clear');
  let projectReassignTo = $state('');
  let projectHostId = $state<string | null>(null);
  let projectFolderBaseline = $state<string | null>(null);
  let projectVerdict = $state<FolderVerdict | null>(null);
  let projectNameSuggestion = '';

  const hosts = $derived(workspace?.hosts ?? []);
  const agents = $derived(workspace?.agents ?? []);
  const projects = $derived(workspace?.projects ?? []);
  const projectHost = $derived(hosts.find((h) => h.id === projectHostId) ?? null);

  onMount(() => {
    void (async () => {
      try {
        workspace = await getWorkspace();
      } catch (err) {
        loadError = parseCommandError(err).message;
      }
    })();
  });

  function hostName(hostId: string): string {
    return hosts.find((h) => h.id === hostId)?.name ?? 'Unknown gateway';
  }

  function closeMode() {
    errors = {};
    formError = null;
    mode = { kind: 'idle' };
  }

  function clearError(field: string) {
    if (field in errors) {
      const { [field]: _dropped, ...rest } = errors;
      errors = rest;
    }
  }

  function openAddProject() {
    errors = {};
    formError = null;
    projectForm = { name: '', path: '', defaultAgentId: '' };
    projectHostId = defaultFolderHostId(hosts, null);
    projectFolderBaseline = null;
    projectVerdict = null;
    projectNameSuggestion = '';
    mode = { kind: 'add-project' };
  }

  function openEditProject(project: ProjectConfig) {
    errors = {};
    formError = null;
    projectForm = {
      name: project.name,
      path: project.path,
      defaultAgentId: project.defaultAgentId ?? '',
    };
    projectHostId = defaultFolderHostId(hosts, agentsUsingProject(agents, project)[0]?.hostId ?? null);
    projectFolderBaseline = project.path;
    projectVerdict = null;
    mode = { kind: 'edit-project', id: project.id };
  }

  function handleProjectFolderChange(folder: string) {
    clearError('path');
    clearError('name');
    if (mode.kind !== 'add-project') return;
    projectForm.name = nextProjectName(projectForm.name, projectNameSuggestion, folder);
    projectNameSuggestion = suggestProjectName(folder);
  }

  async function jumpToProject(project: ProjectConfig) {
    openEditProject(project);
    await tick();
    document.getElementById(`settings-project-${project.id}`)?.scrollIntoView({ block: 'nearest' });
  }

  // A project someone asked to edit from outside Settings (the sidebar's "Change folder").
  $effect(() => {
    if (!workspace || !settingsFocus.projectId) return;
    untrack(() => {
      const id = settingsFocus.takeProject();
      const project = projects.find((p) => p.id === id);
      if (project) void jumpToProject(project);
    });
  });

  function openRemoveProject(project: ProjectConfig) {
    errors = {};
    formError = null;
    projectRemoveChoice = 'clear';
    projectReassignTo = projects.find((p) => p.id !== project.id)?.id ?? '';
    mode = { kind: 'remove-project', id: project.id };
  }

  async function saveProject() {
    if (!workspace || busy) return;
    const editingId = mode.kind === 'edit-project' ? mode.id : null;
    const { path: _folder, ...nameErrors } = validateProjectForm(projectForm, projects, editingId);
    formError = null;
    if (!projectForm.path.trim()) {
      errors = { path: 'Choose the project folder.' };
      return;
    }
    errors = nameErrors;
    if (!projectVerdict?.canUse) {
      if (projectVerdict?.state === 'checking') {
        formError = 'The folder is still being checked. Try again in a moment.';
      }
      return;
    }
    if (Object.keys(errors).length > 0) return;
    busy = true;
    try {
      const input = toProjectInput(projectForm);
      workspace = editingId ? await updateProject(editingId, input) : await createProject(input);
      closeMode();
    } catch (err) {
      const failure = parseCommandError(err);
      errors = failure.fields;
      formError = Object.keys(failure.fields).length > 0 ? null : failure.message;
    } finally {
      busy = false;
    }
  }

  async function confirmRemoveProject(project: ProjectConfig) {
    if (busy) return;
    const dependents = agentsUsingProject(agents, project).length;
    busy = true;
    formError = null;
    try {
      workspace = await removeProject(
        project.id,
        dependents > 0 && projectRemoveChoice === 'reassign' ? projectReassignTo : null,
      );
      closeMode();
    } catch (err) {
      formError = parseCommandError(err).message;
    } finally {
      busy = false;
    }
  }

  async function restore(entry: HiddenProject) {
    if (restoring) return;
    restoring = hiddenProjectKey(entry);
    restoreError = null;
    try {
      workspace = await restoreProject(entry);
    } catch (err) {
      restoreError = parseCommandError(err).message;
    } finally {
      restoring = null;
    }
  }
</script>

{#snippet projectFields(idPrefix: string)}
  <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
    <WorkspaceField label="Name" forId="{idPrefix}-name" error={errors.name}>
      <input
        id="{idPrefix}-name"
        type="text"
        class="iris-input w-full px-2.5 py-1.5 text-xs"
        placeholder={effectiveProjectName({ name: '', path: projectForm.path }) || 'Demo App'}
        aria-invalid={errors.name ? 'true' : undefined}
        bind:value={projectForm.name}
        oninput={() => clearError('name')}
      />
    </WorkspaceField>
    <div class="min-w-0 space-y-3">
      {#if hosts.length > 1}
        <WorkspaceField
          label="Folder is on"
          forId="{idPrefix}-host"
          hint="Where Iris looks for the folder. A project itself is only a folder path."
        >
          <select
            id="{idPrefix}-host"
            class="iris-input w-full px-2.5 py-1.5 text-xs"
            bind:value={projectHostId}
          >
            {#each hosts as host (host.id)}
              <option value={host.id}>{host.name}{host.isLocal ? ' (this computer)' : ''}</option>
            {/each}
          </select>
        </WorkspaceField>
      {/if}
      <WorkspaceField label="Folder" forId="{idPrefix}-path-choose" error={errors.path}>
        <FolderChooser
          host={projectHost}
          bind:path={projectForm.path}
          idPrefix="{idPrefix}-path"
          {projects}
          excludeProjectId={mode.kind === 'edit-project' ? mode.id : null}
          baseline={projectFolderBaseline}
          pickerTitle="Choose the project folder"
          prominent
          onChange={handleProjectFolderChange}
          onVerdict={(v) => (projectVerdict = v)}
          onJump={(project) => void jumpToProject(project)}
        />
      </WorkspaceField>
      <WorkspaceField
        label="Default agent"
        forId="{idPrefix}-agent"
        error={errors.defaultAgentId}
        hint="New sessions in this project start on this agent. Automatic uses the agent whose default project this is, then the agent last used here, then the default agent for new sessions."
      >
        <select
          id="{idPrefix}-agent"
          class="iris-input w-full px-2.5 py-1.5 text-xs"
          aria-invalid={errors.defaultAgentId ? 'true' : undefined}
          bind:value={projectForm.defaultAgentId}
          onchange={() => clearError('defaultAgentId')}
        >
          <option value="">Automatic</option>
          {#each hosts as host (host.id)}
            {@const hostAgents = agents.filter((a) => a.hostId === host.id)}
            {#if hostAgents.length > 0}
              <optgroup label={host.name}>
                {#each hostAgents as agent (agent.id)}
                  <option value={agent.id}>{agent.name}</option>
                {/each}
              </optgroup>
            {/if}
          {/each}
        </select>
      </WorkspaceField>
    </div>
  </div>
{/snippet}

{#snippet formActions(submitLabel: string, busyLabel: string)}
  {#if formError}
    <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{formError}</p>
  {/if}
  <div class="flex items-center justify-end gap-2">
    <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>Cancel</button>
    <button type="submit" class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50" disabled={busy}>
      {busy ? busyLabel : submitLabel}
    </button>
  </div>
{/snippet}

{#snippet rowButtons(editing: boolean, removing: boolean, onEdit: () => void, onRemove: () => void)}
  <div class="flex shrink-0 items-center gap-1.5">
    <button
      type="button"
      class="{editing ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
      aria-expanded={editing}
      onclick={() => (editing ? closeMode() : onEdit())}
    >
      Edit
    </button>
    <button
      type="button"
      class="{removing ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
      aria-expanded={removing}
      onclick={() => (removing ? closeMode() : onRemove())}
    >
      Remove
    </button>
  </div>
{/snippet}

{#if loadError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
{/if}

{#snippet addProjectAction()}
  <button
    type="button"
    class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
    disabled={!workspace || mode.kind === 'add-project'}
    onclick={openAddProject}
  >
    Add project
  </button>
{/snippet}

<SettingGroup
  title="Projects"
  note="Named folders that sessions are grouped under."
  action={addProjectAction}
>
  {#if mode.kind === 'add-project'}
    <form
      class="space-y-3 px-4 py-3.5"
      onsubmit={(e) => {
        e.preventDefault();
        void saveProject();
      }}
    >
      <div class="text-[13px] font-medium iris-ink">New project</div>
      {@render projectFields('project-new')}
      {@render formActions('Add project', 'Adding…')}
    </form>
  {/if}

  {#if workspace && projects.length === 0 && mode.kind !== 'add-project'}
    <p class="px-4 py-3.5 text-xs iris-muted">
      No projects yet. Without one, sessions are grouped by the name of their folder.
    </p>
  {/if}

  {#each projects as project (project.id)}
    {@const editing = mode.kind === 'edit-project' && mode.id === project.id}
    {@const removing = mode.kind === 'remove-project' && mode.id === project.id}
    {@const dependents = agentsUsingProject(agents, project)}
    {@const defaultAgent = agents.find((a) => a.id === project.defaultAgentId) ?? null}
    <div id="settings-project-{project.id}" class="px-4 py-3.5">
      <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div class="min-w-0 flex-1 max-md:basis-full">
          <div class="truncate text-[13px] font-medium iris-ink">{project.name}</div>
          <div class="mt-1 select-text break-all font-mono text-xs iris-muted">{project.path}</div>
          {#if dependents.length > 0}
            <div class="mt-1 text-xs iris-dim">
              Default project of {dependents.map((a) => a.name).join(', ')}
            </div>
          {/if}
          {#if defaultAgent}
            <div class="mt-1 text-xs iris-dim">New sessions start on {defaultAgent.name}</div>
          {/if}
        </div>
        {@render rowButtons(
          editing,
          removing,
          () => openEditProject(project),
          () => openRemoveProject(project),
        )}
      </div>

      {#if editing}
        <form
          class="iris-hairline-t mt-3 space-y-3 pt-3"
          onsubmit={(e) => {
            e.preventDefault();
            void saveProject();
          }}
        >
          {@render projectFields(`project-${project.id}`)}
          {#if dependents.length > 0}
            <p class="text-xs leading-relaxed iris-dim">
              If you change the folder, {countLabel(dependents.length, 'agent')} with this default project
              {dependents.length === 1 ? 'follows' : 'follow'} it.
            </p>
          {/if}
          {@render formActions('Save project', 'Saving…')}
        </form>
      {/if}

      {#if removing}
        {@const others = projects.filter((p) => p.id !== project.id)}
        <div class="iris-hairline-t mt-3 space-y-2.5 pt-3 text-xs">
          <p class="leading-relaxed iris-text">
            Remove <span class="font-medium iris-ink">{project.name}</span> from Iris? The folder and its
            sessions are kept, but the sidebar's project list no longer shows them, and the project
            loses its place in a custom sidebar order. Restore it from Hidden projects below.
          </p>
          {#if dependents.length > 0}
            <p class="leading-relaxed iris-text">
              It is the default project of
              <span class="font-medium iris-ink">{dependents.map((a) => a.name).join(', ')}</span>.
            </p>
            <div class="space-y-1.5" role="radiogroup" aria-label="What happens to the default project">
              <label class="flex items-center gap-2">
                <input type="radio" name="project-remove-{project.id}" value="clear" bind:group={projectRemoveChoice} />
                <span>Leave {dependents.length === 1 ? 'that agent' : 'those agents'} without a default project</span>
              </label>
              {#if others.length > 0}
                <label class="flex flex-wrap items-center gap-2">
                  <input
                    type="radio"
                    name="project-remove-{project.id}"
                    value="reassign"
                    bind:group={projectRemoveChoice}
                  />
                  <span>Use this project instead:</span>
                  <select
                    class="iris-control px-2 py-1 text-xs"
                    aria-label="Project to use instead"
                    bind:value={projectReassignTo}
                    onchange={() => (projectRemoveChoice = 'reassign')}
                  >
                    {#each others as other (other.id)}
                      <option value={other.id}>{other.name}</option>
                    {/each}
                  </select>
                </label>
              {/if}
            </div>
          {/if}
          {#if formError}
            <p class="iris-tint-err rounded-lg px-3 py-2" role="alert">{formError}</p>
          {/if}
          <div class="flex items-center justify-end gap-2">
            <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>Cancel</button>
            <button
              type="button"
              class="iris-btn-danger px-3 py-1.5 text-xs disabled:opacity-50"
              disabled={busy}
              onclick={() => confirmRemoveProject(project)}
            >
              {busy ? 'Removing…' : 'Remove project'}
            </button>
          </div>
        </div>
      {/if}
    </div>
  {/each}
</SettingGroup>

{#if hiddenProjects.length > 0}
  <SettingGroup
    title="Hidden projects"
    note="Taken out of the sidebar's project list. Folders and sessions are kept."
  >
    {#if restoreError}
      <p class="iris-tint-err px-4 py-3 text-xs" role="alert">{restoreError}</p>
    {/if}
    <ul class="divide-y divide-[var(--glass-hairline)]">
      {#each hiddenProjects as entry (hiddenProjectKey(entry))}
        <li
          class="flex items-center justify-between gap-4 px-4 py-3"
          data-hidden-project={entry.path}
        >
          <div class="min-w-0 flex-1">
            <div class="truncate text-[13px] font-medium iris-ink">{entry.name}</div>
            <div class="mt-0.5 select-text break-all font-mono text-xs iris-muted">{entry.path}</div>
            {#if entry.hostId && hosts.length > 1}
              <div class="mt-0.5 text-xs iris-dim">On {hostName(entry.hostId)}</div>
            {/if}
          </div>
          <button
            type="button"
            class="iris-control shrink-0 px-3 py-1.5 text-xs disabled:opacity-50"
            aria-label="Restore {entry.name}"
            disabled={restoring !== null}
            onclick={() => restore(entry)}
          >
            {restoring === hiddenProjectKey(entry) ? 'Restoring…' : 'Restore'}
          </button>
        </li>
      {/each}
    </ul>
  </SettingGroup>
{/if}
