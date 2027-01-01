<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import FolderChooser from '../../components/FolderChooser.svelte';
  import SidebarIcon from '../../components/SidebarIcon.svelte';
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
   * Settings → Projects: compact, filterable list of configured project folders, each
   * opening its edit/remove form in place, plus hidden projects with one-click Restore.
   */
  let { ui, onHeaderActionChange }: SettingsSectionProps = $props();

  type Mode =
    | { kind: 'idle' }
    | { kind: 'add-project' }
    | { kind: 'edit-project'; id: string }
    | { kind: 'remove-project'; id: string };

  let workspace = $state<WorkspaceSnapshot | null>(null);
  let loadError = $state<string | null>(null);

  let filterQuery = $state('');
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

  const normalizedFilter = $derived(filterQuery.trim().toLowerCase());
  const filteredProjects = $derived.by(() => {
    if (!normalizedFilter) return projects;
    return projects.filter((project) => {
      const defaultAgentName =
        agents.find((a) => a.id === project.defaultAgentId)?.name.toLowerCase() ?? '';
      return (
        project.name.toLowerCase().includes(normalizedFilter) ||
        project.path.toLowerCase().includes(normalizedFilter) ||
        defaultAgentName.includes(normalizedFilter)
      );
    });
  });

  onMount(() => {
    void (async () => {
      try {
        workspace = await getWorkspace();
      } catch (err) {
        loadError = parseCommandError(err).message;
      }
    })();
  });

  onDestroy(() => {
    onHeaderActionChange?.(null);
  });

  $effect(() => {
    onHeaderActionChange?.({
      label: 'Add project',
      disabled: !workspace || mode.kind === 'add-project',
      onClick: openAddProject,
    });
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
    projectHostId = defaultFolderHostId(
      hosts,
      agentsUsingProject(agents, project)[0]?.hostId ?? null,
    );
    projectFolderBaseline = project.path;
    projectVerdict = null;
    mode = { kind: 'edit-project', id: project.id };
  }

  function toggleProjectRow(project: ProjectConfig) {
    if ((mode.kind === 'edit-project' || mode.kind === 'remove-project') && mode.id === project.id) {
      closeMode();
      return;
    }
    openEditProject(project);
  }

  function handleProjectFolderChange(folder: string) {
    clearError('path');
    clearError('name');
    if (mode.kind !== 'add-project') return;
    projectForm.name = nextProjectName(projectForm.name, projectNameSuggestion, folder);
    projectNameSuggestion = suggestProjectName(folder);
  }

  async function jumpToProject(project: ProjectConfig) {
    if (
      normalizedFilter &&
      !filteredProjects.some((p) => p.id === project.id)
    ) {
      filterQuery = '';
    }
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
        hint="New sessions in this project start on this agent."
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

{#if loadError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
{/if}

<!-- Fallback Add project button when mounted standalone without SettingsView's header slot -->
{#if !onHeaderActionChange}
  <div class="flex justify-end">
    <button
      type="button"
      class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={!workspace || mode.kind === 'add-project'}
      onclick={openAddProject}
    >
      Add project
    </button>
  </div>
{/if}

{#if mode.kind === 'add-project'}
  <SettingGroup title="New project">
    <form
      class="space-y-3.5 px-4 py-4"
      onsubmit={(e) => {
        e.preventDefault();
        void saveProject();
      }}
    >
      {@render projectFields('project-new')}
      {#if formError}
        <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{formError}</p>
      {/if}
      <div class="flex items-center justify-end gap-2">
        <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>
          Cancel
        </button>
        <button
          type="submit"
          class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={busy}
        >
          {busy ? 'Adding…' : 'Add project'}
        </button>
      </div>
    </form>
  </SettingGroup>
{/if}

{#if projects.length > 0}
  <div class="flex flex-wrap items-center gap-2.5">
    <div class="relative min-w-[12rem] flex-1">
      <input
        type="search"
        class="iris-input w-full py-1.5 pl-8 pr-2.5 text-xs"
        placeholder="Filter projects"
        aria-label="Filter projects"
        autocomplete="off"
        spellcheck="false"
        data-projects-filter
        bind:value={filterQuery}
      />
      <SidebarIcon
        name="search"
        size={13}
        class="pointer-events-none absolute left-2.5 top-1/2 z-10 -translate-y-1/2 iris-dim"
      />
    </div>
    {#if normalizedFilter}
      <span class="text-xs iris-muted" role="status" data-projects-filter-count>
        {filteredProjects.length} of {projects.length}
      </span>
      <button
        type="button"
        class="iris-control px-2.5 py-1 text-xs"
        aria-label="Clear project filter"
        onclick={() => (filterQuery = '')}
      >
        Clear
      </button>
    {/if}
  </div>
{/if}

<SettingGroup title="Projects" note={projects.length > 0 ? `${projects.length} configured` : undefined}>
  {#if workspace && projects.length === 0 && mode.kind !== 'add-project'}
    <p class="px-4 py-3.5 text-xs iris-muted">
      No projects yet. Without one, sessions are grouped by the name of their folder.
    </p>
  {:else if normalizedFilter && filteredProjects.length === 0}
    <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 text-xs">
      <span class="iris-muted">No project matches “{filterQuery.trim()}”.</span>
      <button
        type="button"
        class="iris-control px-2.5 py-1 text-xs"
        onclick={() => (filterQuery = '')}
      >
        Clear filter
      </button>
    </div>
  {:else}
    {#each filteredProjects as project (project.id)}
      {@const editing = mode.kind === 'edit-project' && mode.id === project.id}
      {@const removing = mode.kind === 'remove-project' && mode.id === project.id}
      {@const open = editing || removing}
      {@const dependents = agentsUsingProject(agents, project)}
      {@const defaultAgent = agents.find((a) => a.id === project.defaultAgentId) ?? null}
      <div id="settings-project-{project.id}" data-project-row={project.id}>
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring flex min-h-[50px] w-full items-center gap-3 px-4 py-2.5 text-left transition-colors"
          aria-expanded={open}
          data-project-toggle={project.id}
          onclick={() => toggleProjectRow(project)}
        >
          <span class="min-w-0 flex-1">
            <span class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span class="truncate text-scaled-[13px] font-medium leading-[1.3] iris-ink">{project.name}</span>
              {#if defaultAgent}
                <span class="iris-pill px-1.5 py-0.5 text-scaled-[11px] iris-muted">
                  Starts on {defaultAgent.name}
                </span>
              {/if}
              {#if dependents.length > 0}
                <span class="text-xs iris-dim">
                  Default for {dependents.map((a) => a.name).join(', ')}
                </span>
              {/if}
            </span>
            <span class="mt-0.5 block truncate font-mono text-xs iris-muted" title={project.path}>
              {project.path}
            </span>
          </span>
          <SidebarIcon
            name="chevron"
            size={12}
            class="shrink-0 iris-dim transition-transform {open ? 'rotate-90' : ''}"
          />
        </button>

        {#if editing}
          <form
            class="iris-hairline-t space-y-3.5 px-4 py-4"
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
            {#if formError}
              <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{formError}</p>
            {/if}
            <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                class="iris-btn-danger px-3 py-1.5 text-xs"
                onclick={() => openRemoveProject(project)}
              >
                Remove project
              </button>
              <div class="flex items-center gap-2">
                <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>
                  Cancel
                </button>
                <button
                  type="submit"
                  class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
                  disabled={busy}
                >
                  {busy ? 'Saving…' : 'Save'}
                </button>
              </div>
            </div>
          </form>
        {/if}

        {#if removing}
          {@const others = projects.filter((p) => p.id !== project.id)}
          <div class="iris-hairline-t space-y-2.5 px-4 py-4 text-xs">
            <p class="leading-relaxed iris-text">
              Remove <span class="font-medium iris-ink">{project.name}</span> from Iris? The folder and its
              sessions are kept, but the sidebar's project list no longer shows them. Restore it from
              Hidden projects below.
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
              <button
                type="button"
                class="iris-control px-3 py-1.5 text-xs"
                onclick={() => openEditProject(project)}
              >
                Cancel
              </button>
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
  {/if}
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
            <div class="truncate text-scaled-[13px] font-medium iris-ink">{entry.name}</div>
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
