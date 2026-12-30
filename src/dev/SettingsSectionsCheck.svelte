<script lang="ts">
  import { EMPTY_AGENT_SETTINGS, findAgentOverride } from '../lib/agentModels';
  import { saveNewSessionDefaults } from '../lib/ipc';
  import { EMPTY_NEW_SESSION_DEFAULTS, resolveNewSessionPrefill } from '../lib/sessionDefaults';
  import ModelNoticeLine from '../lib/components/ModelNoticeLine.svelte';
  import AgentsSection from '../lib/settings/sections/AgentsSection.svelte';
  import ChatSection from '../lib/settings/sections/ChatSection.svelte';
  import KeyboardShortcutsSection from '../lib/settings/sections/KeyboardShortcutsSection.svelte';
  import { startPendingSession } from '../lib/sessionSetup';
  import type { ActivityDetailMode, AgentSettings, FavoriteModel, NewSessionDefaults } from '../lib/types';
  import {
    CHECK_AGENTS,
    CHECK_AGENT_SETTINGS,
    CHECK_FAVORITES,
    CHECK_HOSTS,
    CHECK_MISSING_DEFAULTS,
    CHECK_MODEL_NOTICES,
    CHECK_PROJECTS,
  } from './settingsSectionsFixtures';

  const startMissing = new URLSearchParams(window.location.search).has('missing');
  const config = { hosts: CHECK_HOSTS, agents: CHECK_AGENTS, projects: CHECK_PROJECTS };

  let favoriteModels = $state<FavoriteModel[]>(CHECK_FAVORITES);
  let newSessionDefaults = $state<NewSessionDefaults>(
    startMissing ? CHECK_MISSING_DEFAULTS : { ...EMPTY_NEW_SESSION_DEFAULTS },
  );
  // `?agents` starts with saved model settings, among them ones a host no longer offers.
  let agentSettings = $state<AgentSettings>(
    new URLSearchParams(window.location.search).has('agents')
      ? CHECK_AGENT_SETTINGS
      : EMPTY_AGENT_SETTINGS,
  );
  let activityDetail = $state<ActivityDetailMode>('compact');
  let showMessageTimestamps = $state(true);
  let showMessageUsage = $state(true);
  let autoResumeAfterRestart = $state(true);
  let showNewChatIdeas = $state(true);
  let lastRequest = $state('');

  const prefill = $derived(
    resolveNewSessionPrefill({ preset: null, defaults: newSessionDefaults, roster: config, inView: null }),
  );

  async function handleUiChange(patch: {
    activityDetail?: ActivityDetailMode;
    showMessageTimestamps?: boolean;
    showMessageUsage?: boolean;
    autoResumeAfterRestart?: boolean;
    favoriteModels?: FavoriteModel[];
    newSessionDefaults?: NewSessionDefaults;
    showNewChatIdeas?: boolean;
    agentSettings?: AgentSettings;
  }) {
    if (patch.activityDetail !== undefined) activityDetail = patch.activityDetail;
    if (patch.showMessageTimestamps !== undefined) showMessageTimestamps = patch.showMessageTimestamps;
    if (patch.showMessageUsage !== undefined) showMessageUsage = patch.showMessageUsage;
    if (patch.autoResumeAfterRestart !== undefined) autoResumeAfterRestart = patch.autoResumeAfterRestart;
    if (patch.showNewChatIdeas !== undefined) showNewChatIdeas = patch.showNewChatIdeas;
    if (patch.favoriteModels) favoriteModels = patch.favoriteModels;
    if (patch.agentSettings) agentSettings = patch.agentSettings;
    if (patch.newSessionDefaults) {
      newSessionDefaults = await saveNewSessionDefaults(patch.newSessionDefaults);
    }
  }

  /** What a new session would start with under the defaults chosen above. */
  function showBlankSession() {
    const pending = startPendingSession(prefill, CHECK_AGENTS, { id: 'pending-check', createdAt: 0 });
    const agent = pending ? CHECK_AGENTS.find((a) => a.id === pending.agentId) : undefined;
    // The saved default that applies to the agent, before its host's model list is checked.
    const model =
      (agent ? findAgentOverride(agentSettings, agent)?.defaultModel : null) ??
      agentSettings.global.defaultModel;
    lastRequest = pending
      ? JSON.stringify({ agentId: pending.agentId, ...pending.request, model })
      : 'No agent is configured.';
  }
</script>

<div class="flex h-screen w-screen min-h-0 iris-text">
  <div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
    <div class="mx-auto w-full max-w-2xl space-y-3">
      <h1 class="text-sm font-semibold iris-ink">Chat</h1>
      <ChatSection
        ui={{
          activityDetail,
          showMessageTimestamps,
          showMessageUsage,
          favoriteModels,
          newSessionDefaults,
          showNewChatIdeas,
          autoResumeAfterRestart,
        }}
        {config}
        onUiChange={handleUiChange}
      />
      <div class="iris-card flex items-center justify-between gap-3 px-4 py-3 text-xs">
        <button type="button" class="iris-btn-primary px-3 py-1.5" onclick={showBlankSession}>
          Show what a new session starts with
        </button>
        <code class="min-w-0 break-all font-mono text-[11px] iris-dim" data-check="last-request">
          {lastRequest || 'No session requested yet.'}
        </code>
      </div>
      <h1 class="pt-4 text-sm font-semibold iris-ink">Agents</h1>
      <AgentsSection
        ui={{ agentSettings, favoriteModels }}
        config={{ hosts: CHECK_HOSTS, agents: CHECK_AGENTS }}
        onUiChange={handleUiChange}
      />
      <h1 class="pt-4 text-sm font-semibold iris-ink">Chat model notices</h1>
      <div class="iris-card space-y-2 px-4 py-3" data-check="model-notices">
        {#each CHECK_MODEL_NOTICES as notice (notice.runId)}
          <ModelNoticeLine {notice} />
        {/each}
      </div>
      <h1 class="pt-4 text-sm font-semibold iris-ink">Keyboard shortcuts</h1>
      <KeyboardShortcutsSection />
    </div>
  </div>
</div>
