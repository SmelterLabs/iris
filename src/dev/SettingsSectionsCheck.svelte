<script lang="ts">
  import NewSessionModal from '../lib/components/NewSessionModal.svelte';
  import { EMPTY_AGENT_SETTINGS } from '../lib/agentSettings';
  import { saveAgentSettings, saveNewSessionDefaults } from '../lib/ipc';
  import { toggleFavorite } from '../lib/modelPicker';
  import { EMPTY_NEW_SESSION_DEFAULTS, resolveNewSessionPrefill } from '../lib/sessionDefaults';
  import AgentSettingsSection from '../lib/settings/sections/AgentSettingsSection.svelte';
  import KeyboardShortcutsSection from '../lib/settings/sections/KeyboardShortcutsSection.svelte';
  import NewSessionDefaultsSection from '../lib/settings/sections/NewSessionDefaultsSection.svelte';
  import type {
    AgentSettings,
    CreateSessionRequest,
    FavoriteModel,
    NewSessionDefaults,
  } from '../lib/types';
  import {
    CHECK_AGENT_SETTINGS,
    CHECK_AGENTS,
    CHECK_FAVORITES,
    CHECK_HOSTS,
    CHECK_MISSING_DEFAULTS,
    CHECK_PROJECTS,
  } from './settingsSectionsFixtures';

  const startMissing = new URLSearchParams(window.location.search).has('missing');
  const config = { hosts: CHECK_HOSTS, agents: CHECK_AGENTS, projects: CHECK_PROJECTS };

  let favoriteModels = $state<FavoriteModel[]>(CHECK_FAVORITES);
  let newSessionDefaults = $state<NewSessionDefaults>(
    startMissing ? CHECK_MISSING_DEFAULTS : { ...EMPTY_NEW_SESSION_DEFAULTS },
  );
  // `?missing=1` also starts the agent settings with stale and orphaned choices.
  let agentSettings = $state<AgentSettings>(
    startMissing ? CHECK_AGENT_SETTINGS : EMPTY_AGENT_SETTINGS,
  );
  let dialogOpen = $state(false);
  let lastRequest = $state('');

  const prefill = $derived(
    resolveNewSessionPrefill({ preset: null, defaults: newSessionDefaults, roster: config, inView: null }),
  );

  async function handleUiChange(patch: {
    favoriteModels?: FavoriteModel[];
    newSessionDefaults?: NewSessionDefaults;
    agentSettings?: AgentSettings;
  }) {
    if (patch.favoriteModels) favoriteModels = patch.favoriteModels;
    if (patch.agentSettings) agentSettings = await saveAgentSettings(patch.agentSettings);
    if (patch.newSessionDefaults) {
      newSessionDefaults = await saveNewSessionDefaults(patch.newSessionDefaults);
    }
  }

  async function handleCreate(agentId: string, req: CreateSessionRequest) {
    lastRequest = JSON.stringify({ agentId, ...req });
  }
</script>

<div class="flex h-screen w-screen min-h-0 iris-text">
  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
    <div class="mx-auto w-full max-w-2xl space-y-3">
      <h1 class="text-sm font-semibold iris-ink">Agent settings</h1>
      <AgentSettingsSection
        ui={{ favoriteModels, agentSettings }}
        config={{ hosts: CHECK_HOSTS, agents: CHECK_AGENTS }}
        onUiChange={handleUiChange}
      />
      <h1 class="pt-4 text-sm font-semibold iris-ink">New session defaults</h1>
      <NewSessionDefaultsSection
        ui={{ favoriteModels, newSessionDefaults }}
        {config}
        onUiChange={handleUiChange}
      />
      <div class="iris-card flex items-center justify-between gap-3 px-4 py-3 text-xs">
        <button type="button" class="iris-btn-primary px-3 py-1.5" onclick={() => (dialogOpen = true)}>
          Open the new session dialog
        </button>
        <code class="min-w-0 break-all font-mono text-[11px] iris-dim" data-check="last-request">
          {lastRequest || 'No session requested yet.'}
        </code>
      </div>
      <h1 class="pt-4 text-sm font-semibold iris-ink">Keyboard shortcuts</h1>
      <KeyboardShortcutsSection />
    </div>
  </div>
</div>

<NewSessionModal
  open={dialogOpen}
  hosts={CHECK_HOSTS}
  agents={CHECK_AGENTS}
  projects={CHECK_PROJECTS}
  defaultAgentId={prefill.agentId}
  defaultProjectPath={prefill.projectPath}
  {agentSettings}
  {favoriteModels}
  onToggleFavoriteModel={async (fav) => {
    favoriteModels = toggleFavorite(favoriteModels, fav);
  }}
  onClose={() => (dialogOpen = false)}
  onCreate={handleCreate}
/>
