<script lang="ts">
  import { agentColorStyle } from '../../agentColor';
  import { onMount, tick, untrack } from 'svelte';
  import { settingsFocus } from '../settingsFocus.svelte';
  import FolderChooser from '../../components/FolderChooser.svelte';
  import {
    defaultFolderHostId,
    nextProjectName,
    suggestProjectName,
    type FolderVerdict,
  } from '../../projectFolder';
  import { hiddenProjectKey } from '../../hiddenProjects';
  import type { AgentConfig, HiddenProject, ProjectConfig } from '../../types';
  import WorkspaceField from '../WorkspaceField.svelte';
  import type { SettingsSectionProps } from '../types';
  import {
    AGENT_COLOR_PALETTE,
    agentFormFrom,
    agentsUsingProject,
    countLabel,
    effectiveProjectName,
    isPaletteColor,
    normalizeHexColor,
    parseCommandError,
    profileChoices,
    projectIdForPath,
    suggestAgentColor,
    toAgentInput,
    toProjectInput,
    validateAgentForm,
    validateProjectForm,
    type AgentForm,
    type FieldErrors,
    type ProjectForm,
    type WorkspaceSnapshot,
  } from '../workspace';
  import {
    createAgent,
    createProject,
    getWorkspace,
    listHostProfiles,
    removeAgent,
    removeProject,
    restoreProject,
    updateAgent,
    updateProject,
  } from '../workspaceIpc';

  /**
   * "Agents & projects": the agents Iris shows (a host plus an optional Hermes profile) and
   * the project folders sessions are grouped under. Of the shared section props it uses only the
   * hidden projects: it reads and writes through its own commands, and the rest of the app
   * follows through `iris://config-changed`.
   */
  let { ui }: SettingsSectionProps = $props();

  /** Value of the default-project picker that reveals the folder chooser. */
  const CUSTOM_FOLDER = '__custom__';

  type Mode =
    | { kind: 'idle' }
    | { kind: 'add-agent' }
    | { kind: 'edit-agent'; id: string }
    | { kind: 'remove-agent'; id: string }
    | { kind: 'add-project' }
    | { kind: 'edit-project'; id: string }
    | { kind: 'remove-project'; id: string };

  let workspace = $state<WorkspaceSnapshot | null>(null);
  let loadError = $state<string | null>(null);

  let mode = $state<Mode>({ kind: 'idle' });
  let errors = $state<FieldErrors>({});
  let formError = $state<string | null>(null);
  let busy = $state(false);

  let agentForm = $state<AgentForm>({ name: '', color: '', hostId: '', profile: '', defaultProject: '' });
  let customColor = $state(false);
  let projectChoice = $state('');
  /** The agent's default folder as saved, so a folder Iris cannot find is warned about, not refused. */
  let agentFolderBaseline = $state<string | null>(null);
  let agentFolderVerdict = $state<FolderVerdict | null>(null);
  let suggestedProfiles = $state<Record<string, string[]>>({});

  const hiddenProjects = $derived(ui.hiddenProjects ?? []);
  /** The hidden project being restored, and why the last restore failed. */
  let restoring = $state<string | null>(null);
  let restoreError = $state<string | null>(null);

  let projectForm = $state<ProjectForm>({ name: '', path: '', defaultAgentId: '' });
  let projectRemoveChoice = $state<'clear' | 'reassign'>('clear');
  let projectReassignTo = $state('');
  /** Host the project folder is looked for on. It is not saved: a project is only a folder path. */
  let projectHostId = $state<string | null>(null);
  let projectFolderBaseline = $state<string | null>(null);
  let projectVerdict = $state<FolderVerdict | null>(null);
  /** The name last offered for the chosen folder, to tell it from one the user typed. */
  let projectNameSuggestion = '';

  const hosts = $derived(workspace?.hosts ?? []);
  const agents = $derived(workspace?.agents ?? []);
  const projects = $derived(workspace?.projects ?? []);
  const profileOptions = $derived(
    profileChoices(suggestedProfiles[agentForm.hostId] ?? [], agents, agentForm.hostId),
  );
  const hostKnowsProfiles = $derived((suggestedProfiles[agentForm.hostId] ?? []).length > 0);
  const agentHost = $derived(hosts.find((h) => h.id === agentForm.hostId) ?? null);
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
    return hosts.find((h) => h.id === hostId)?.name ?? 'Unknown host';
  }

  function projectLabel(path: string | null): string {
    if (!path?.trim()) return 'No default project';
    const id = projectIdForPath(path, projects);
    return projects.find((p) => p.id === id)?.name ?? path;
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

  /** Ask the host which profiles it has. Offline or remote hosts simply give no suggestions. */
  async function loadProfiles(hostId: string) {
    if (!hostId || hostId in suggestedProfiles) return;
    try {
      const found = await listHostProfiles(hostId);
      suggestedProfiles = { ...suggestedProfiles, [hostId]: found.profiles };
    } catch {
      suggestedProfiles = { ...suggestedProfiles, [hostId]: [] };
    }
  }

  // --- Agents ---------------------------------------------------------------------------

  function startAgentForm(form: AgentForm, next: Mode) {
    errors = {};
    formError = null;
    agentForm = form;
    agentFolderBaseline = form.defaultProject.trim() || null;
    agentFolderVerdict = null;
    customColor = !isPaletteColor(form.color);
    projectChoice = form.defaultProject.trim()
      ? (projectIdForPath(form.defaultProject, projects) ?? CUSTOM_FOLDER)
      : '';
    mode = next;
    void loadProfiles(form.hostId);
  }

  function openAddAgent() {
    startAgentForm(
      {
        name: '',
        color: suggestAgentColor(agents),
        hostId: hosts[0]?.id ?? '',
        profile: '',
        defaultProject: '',
      },
      { kind: 'add-agent' },
    );
  }

  function openEditAgent(agent: AgentConfig) {
    startAgentForm(agentFormFrom(agent), { kind: 'edit-agent', id: agent.id });
  }

  function handleProjectChoice() {
    if (projectChoice === CUSTOM_FOLDER) return;
    agentForm.defaultProject = projects.find((p) => p.id === projectChoice)?.path ?? '';
  }

  async function saveAgent() {
    if (!workspace || busy) return;
    const editingId = mode.kind === 'edit-agent' ? mode.id : null;
    errors = validateAgentForm(agentForm, agents, hosts, editingId);
    formError = null;
    if (Object.keys(errors).length > 0) return;
    if (
      projectChoice === CUSTOM_FOLDER &&
      agentForm.defaultProject.trim() &&
      !agentFolderVerdict?.canUse
    ) {
      formError =
        agentFolderVerdict?.state === 'checking'
          ? 'The default folder is still being checked. Try again in a moment.'
          : 'Choose a default folder that exists, or set the default project to None.';
      return;
    }
    busy = true;
    try {
      const input = toAgentInput(agentForm);
      workspace = editingId ? await updateAgent(editingId, input) : await createAgent(input);
      closeMode();
    } catch (err) {
      const failure = parseCommandError(err);
      errors = failure.fields;
      formError = Object.keys(failure.fields).length > 0 ? null : failure.message;
    } finally {
      busy = false;
    }
  }

  async function confirmRemoveAgent(agent: AgentConfig) {
    if (busy) return;
    busy = true;
    formError = null;
    try {
      workspace = await removeAgent(agent.id);
      closeMode();
    } catch (err) {
      formError = parseCommandError(err).message;
    } finally {
      busy = false;
    }
  }

  // --- Projects -------------------------------------------------------------------------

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
    // Nothing records which host a project folder is on. An agent that starts there says so.
    projectHostId = defaultFolderHostId(hosts, agentsUsingProject(agents, project)[0]?.hostId ?? null);
    projectFolderBaseline = project.path;
    projectVerdict = null;
    mode = { kind: 'edit-project', id: project.id };
  }

  /** A new project is named after its folder until the user types a name of their own. */
  function handleProjectFolderChange(folder: string) {
    clearError('path');
    clearError('name');
    if (mode.kind !== 'add-project') return;
    projectForm.name = nextProjectName(projectForm.name, projectNameSuggestion, folder);
    projectNameSuggestion = suggestProjectName(folder);
  }

  /** The chosen folder already is a project: open that project instead. */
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
    // The folder chooser reports on the folder itself; only the name is checked here.
    const { path: _folder, ...nameErrors } = validateProjectForm(projectForm, projects, editingId);
    formError = null;
    if (!projectForm.path.trim()) {
      // The name comes from the folder, so there is nothing to say about it yet.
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

{#snippet agentFields(idPrefix: string)}
  <div class="grid gap-3 sm:grid-cols-2">
    <WorkspaceField label="Name" forId="{idPrefix}-name" error={errors.name}>
      <input
        id="{idPrefix}-name"
        type="text"
        class="iris-input w-full px-2.5 py-1.5 text-xs"
        placeholder="Research"
        aria-invalid={errors.name ? 'true' : undefined}
        bind:value={agentForm.name}
        oninput={() => clearError('name')}
      />
    </WorkspaceField>
    <WorkspaceField label="Host" forId="{idPrefix}-host" error={errors.hostId}>
      <select
        id="{idPrefix}-host"
        class="iris-input w-full px-2.5 py-1.5 text-xs"
        aria-invalid={errors.hostId ? 'true' : undefined}
        bind:value={agentForm.hostId}
        onchange={() => {
          clearError('hostId');
          clearError('profile');
          void loadProfiles(agentForm.hostId);
        }}
      >
        {#each hosts as host (host.id)}
          <option value={host.id}>{host.name}</option>
        {/each}
      </select>
    </WorkspaceField>
  </div>

  <WorkspaceField label="Color" forId="{idPrefix}-color-custom" error={errors.color}>
    <div class="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Agent color">
      {#each AGENT_COLOR_PALETTE as swatch (swatch.value)}
        {@const selected = !customColor && normalizeHexColor(agentForm.color) === swatch.value}
        <button
          type="button"
          role="radio"
          aria-checked={selected}
          aria-label={swatch.label}
          title={swatch.label}
          class="h-6 w-6 rounded-full p-0.5 {selected ? 'iris-control-active' : 'iris-control'}"
          onclick={() => {
            customColor = false;
            agentForm.color = swatch.value;
            clearError('color');
          }}
        >
          <span class="block h-full w-full rounded-full" style="background-color: {swatch.value};"></span>
        </button>
      {/each}
      <button
        type="button"
        role="radio"
        aria-checked={customColor}
        class="{customColor ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
        onclick={() => (customColor = true)}
      >
        Custom
      </button>
      {#if customColor}
        <input
          type="color"
          class="h-6 w-8 cursor-pointer rounded border-0 bg-transparent p-0"
          aria-label="Pick a custom color"
          value={normalizeHexColor(agentForm.color) ?? '#6366f1'}
          oninput={(e) => {
            agentForm.color = e.currentTarget.value;
            clearError('color');
          }}
        />
        <input
          id="{idPrefix}-color-custom"
          type="text"
          spellcheck="false"
          class="iris-input w-24 px-2 py-1 font-mono text-[11px]"
          placeholder="#6366f1"
          aria-invalid={errors.color ? 'true' : undefined}
          bind:value={agentForm.color}
          oninput={() => clearError('color')}
        />
      {/if}
    </div>
  </WorkspaceField>

  <div class="grid gap-3 sm:grid-cols-2">
    <WorkspaceField
      label="Hermes profile (optional)"
      forId="{idPrefix}-profile"
      error={errors.profile}
      hint={hostKnowsProfiles
        ? 'Leave empty for the main profile, pick one found on this host, or type a name.'
        : 'Leave empty for the main profile, or type the profile name as it is on the host.'}
    >
      <input
        id="{idPrefix}-profile"
        type="text"
        spellcheck="false"
        autocapitalize="off"
        list="{idPrefix}-profile-list"
        class="iris-input w-full px-2.5 py-1.5 font-mono text-[11px]"
        placeholder="Main profile"
        aria-invalid={errors.profile ? 'true' : undefined}
        bind:value={agentForm.profile}
        oninput={() => clearError('profile')}
      />
      <datalist id="{idPrefix}-profile-list">
        {#each profileOptions as name (name)}
          <option value={name}></option>
        {/each}
      </datalist>
    </WorkspaceField>

    <WorkspaceField
      label="Default project (optional)"
      forId="{idPrefix}-project"
      hint="Where this agent's new sessions start when no project is chosen."
    >
      <select
        id="{idPrefix}-project"
        class="iris-input w-full px-2.5 py-1.5 text-xs"
        bind:value={projectChoice}
        onchange={handleProjectChoice}
      >
        <option value="">None</option>
        {#each projects as project (project.id)}
          <option value={project.id}>{project.name}</option>
        {/each}
        <option value={CUSTOM_FOLDER}>Another folder…</option>
      </select>
      {#if projectChoice === CUSTOM_FOLDER}
        <div class="mt-1.5">
          <FolderChooser
            host={agentHost}
            bind:path={agentForm.defaultProject}
            idPrefix="{idPrefix}-folder"
            baseline={agentFolderBaseline}
            pickerTitle="Choose the agent's default folder"
            clearable
            onVerdict={(v) => (agentFolderVerdict = v)}
          />
        </div>
      {/if}
    </WorkspaceField>
  </div>
{/snippet}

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

<!-- Agents -->
<section class="space-y-3" aria-labelledby="settings-agents-heading">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="min-w-[14rem] flex-1">
      <h2 id="settings-agents-heading" class="text-[13px] font-semibold iris-ink">Agents</h2>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        An agent is one Hermes profile on one host. Its sessions appear in the sidebar under its
        name and color.
      </p>
    </div>
    <button
      type="button"
      class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={!workspace || hosts.length === 0 || mode.kind === 'add-agent'}
      title={hosts.length === 0 ? 'Add a host first, under Hosts & gateways' : undefined}
      onclick={openAddAgent}
    >
      Add agent
    </button>
  </div>

  {#if workspace && hosts.length === 0}
    <p class="iris-card-subtle px-4 py-3 text-xs iris-muted">
      Add a host under Hosts &amp; gateways before adding agents.
    </p>
  {/if}

  {#if mode.kind === 'add-agent'}
    <form
      class="iris-card space-y-3 px-4 py-3.5"
      onsubmit={(e) => {
        e.preventDefault();
        void saveAgent();
      }}
    >
      <div class="text-[13px] font-medium iris-ink">New agent</div>
      {@render agentFields('agent-new')}
      {@render formActions('Add agent', 'Adding…')}
    </form>
  {/if}

  {#if workspace && agents.length === 0 && hosts.length > 0 && mode.kind !== 'add-agent'}
    <p class="iris-card-subtle px-4 py-3 text-xs iris-muted">
      No agents yet. Add one to see its sessions.
    </p>
  {/if}

  {#each agents as agent (agent.id)}
    {@const editing = mode.kind === 'edit-agent' && mode.id === agent.id}
    {@const removing = mode.kind === 'remove-agent' && mode.id === agent.id}
    <div class="iris-card px-4 py-3.5">
      <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div class="min-w-0 flex-1 max-md:basis-full">
          <div class="flex items-center gap-2">
            <span
              class="iris-agent-dot h-2.5 w-2.5 shrink-0 rounded-full"
              style={agentColorStyle(agent.color)}
              aria-hidden="true"
            ></span>
            <span class="truncate text-[13px] font-medium iris-ink">{agent.name}</span>
          </div>
          <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] iris-muted">
            <span>{hostName(agent.hostId)}</span>
            <span class="font-mono iris-dim">
              {agent.profile?.trim() ? `profile ${agent.profile}` : 'main profile'}
            </span>
            <span class="min-w-0 truncate iris-dim" title={agent.defaultProject ?? undefined}>
              {projectLabel(agent.defaultProject)}
            </span>
          </div>
        </div>
        {@render rowButtons(
          editing,
          removing,
          () => openEditAgent(agent),
          () => {
            errors = {};
            formError = null;
            mode = { kind: 'remove-agent', id: agent.id };
          },
        )}
      </div>

      {#if editing}
        <form
          class="iris-hairline-t mt-3 space-y-3 pt-3"
          onsubmit={(e) => {
            e.preventDefault();
            void saveAgent();
          }}
        >
          {@render agentFields(`agent-${agent.id}`)}
          {@render formActions('Save agent', 'Saving…')}
        </form>
      {/if}

      {#if removing}
        <div class="iris-hairline-t mt-3 space-y-2.5 pt-3 text-xs">
          <p class="leading-relaxed iris-text">
            Remove <span class="font-medium iris-ink">{agent.name}</span> from Iris? Its sessions stay
            on the gateway, but Iris no longer shows them. Adding the agent again brings them back.
          </p>
          {#if formError}
            <p class="iris-tint-err rounded-lg px-3 py-2" role="alert">{formError}</p>
          {/if}
          <div class="flex items-center justify-end gap-2">
            <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>Cancel</button>
            <button
              type="button"
              class="iris-btn-danger px-3 py-1.5 text-xs disabled:opacity-50"
              disabled={busy}
              onclick={() => confirmRemoveAgent(agent)}
            >
              {busy ? 'Removing…' : 'Remove agent'}
            </button>
          </div>
        </div>
      {/if}
    </div>
  {/each}
</section>

<!-- Projects -->
<section class="space-y-3 pt-4" aria-labelledby="settings-projects-heading">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="min-w-[14rem] flex-1">
      <h2 id="settings-projects-heading" class="text-[13px] font-semibold iris-ink">Projects</h2>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        A project is a named folder. Sessions that work in that folder, or below it, are grouped
        under the project's name.
      </p>
    </div>
    <button
      type="button"
      class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={!workspace || mode.kind === 'add-project'}
      onclick={openAddProject}
    >
      Add project
    </button>
  </div>

  {#if mode.kind === 'add-project'}
    <form
      class="iris-card space-y-3 px-4 py-3.5"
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
    <p class="iris-card-subtle px-4 py-3 text-xs iris-muted">
      No projects yet. Without one, sessions are grouped by the name of their folder.
    </p>
  {/if}

  {#each projects as project (project.id)}
    {@const editing = mode.kind === 'edit-project' && mode.id === project.id}
    {@const removing = mode.kind === 'remove-project' && mode.id === project.id}
    {@const dependents = agentsUsingProject(agents, project)}
    {@const defaultAgent = agents.find((a) => a.id === project.defaultAgentId) ?? null}
    <div id="settings-project-{project.id}" class="iris-card px-4 py-3.5">
      <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div class="min-w-0 flex-1 max-md:basis-full">
          <div class="truncate text-[13px] font-medium iris-ink">{project.name}</div>
          <div class="mt-1 select-text break-all font-mono text-[11px] iris-muted">{project.path}</div>
          {#if dependents.length > 0}
            <div class="mt-1 text-[11px] iris-dim">
              Default project of {dependents.map((a) => a.name).join(', ')}
            </div>
          {/if}
          {#if defaultAgent}
            <div class="mt-1 text-[11px] iris-dim">New sessions start on {defaultAgent.name}</div>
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
            <p class="text-[11px] leading-relaxed iris-dim">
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
</section>

{#if hiddenProjects.length > 0}
  <section class="space-y-3 pt-4" aria-labelledby="settings-hidden-projects-heading">
    <div>
      <h2 id="settings-hidden-projects-heading" class="text-[13px] font-semibold iris-ink">Hidden projects</h2>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        Taken out of the sidebar's project list. Their folders and sessions are kept.
      </p>
    </div>
    {#if restoreError}
      <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{restoreError}</p>
    {/if}
    <ul class="iris-card px-4">
      {#each hiddenProjects as entry, index (hiddenProjectKey(entry))}
        <li
          class="flex items-center justify-between gap-4 py-2.5 {index > 0 ? 'iris-hairline-t' : ''}"
          data-hidden-project={entry.path}
        >
          <div class="min-w-0 flex-1">
            <div class="truncate text-[13px] font-medium iris-ink">{entry.name}</div>
            <div class="mt-0.5 select-text break-all font-mono text-[11px] iris-muted">{entry.path}</div>
            {#if entry.hostId && hosts.length > 1}
              <div class="mt-0.5 text-[11px] iris-dim">On {hostName(entry.hostId)}</div>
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
  </section>
{/if}
