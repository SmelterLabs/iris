<script lang="ts">
  import ChatArea from '../lib/components/ChatArea.svelte';
  import ChatWorkspace from '../lib/components/ChatWorkspace.svelte';
  import ConfirmDialogHost from '../lib/components/ConfirmDialogHost.svelte';
  import NewSessionModal from '../lib/components/NewSessionModal.svelte';
  import SessionSidebar from '../lib/components/SessionSidebar.svelte';
  import TextZoomIndicator from '../lib/components/TextZoomIndicator.svelte';
  import { confirmDialog } from '../lib/confirmDialog.svelte';
  import {
    DEFAULT_MENU_TRANSPARENCY,
    MENU_TRANSPARENCY_OPTIONS,
    applyMenuTransparency,
    type MenuTransparency,
  } from '../lib/menuGlass';
  import type { SessionDensity } from '../lib/types';
  import {
    GLASS_AGENTS,
    GLASS_HOSTS,
    GLASS_SESSION,
    GLASS_SESSIONS,
    GLASS_SKILLS,
  } from './glassSurfacesFixtures';
  import { CHECK_MODEL_OPTIONS } from './settingsSectionsFixtures';

  /**
   * Floating surfaces check. The real sidebar and chat workspace over a text-heavy
   * transcript. Open each popup over it: the model picker and the slash palette (type `/`)
   * from the message box, the session actions menu (right-click a session), the view menu
   * (the filter button of the sidebar), and the dialogs and the text size note from the
   * buttons above. "Bright backdrop" lays a white sheet with dark text under the popups,
   * the hardest background for the text on them. The three levels are the Menu
   * transparency setting. To check the opaque fallback, switch the system to reduced
   * transparency or increased contrast (or emulate either in the browser's dev tools).
   */
  let density = $state<SessionDensity>('comfortable');
  let draft = $state('');
  let newSessionOpen = $state(false);
  let brightBackdrop = $state(false);
  let zoomNote = $state(0);
  let menuTransparency = $state<MenuTransparency>(DEFAULT_MENU_TRANSPARENCY);
  $effect(() => applyMenuTransparency(menuTransparency));

  const noop = () => {};
  const noopAsync = async () => {};

  function askConfirm() {
    void confirmDialog({
      title: 'Delete session?',
      message: '"Review the release checklist" will be deleted.',
      detail: 'This cannot be undone.',
      confirmLabel: 'Delete',
      destructive: true,
    });
  }
</script>

<div class="flex h-screen w-screen flex-col bg-transparent iris-text">
  <header class="iris-topbar flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-[11px]">
    <span class="text-xs font-semibold iris-ink">Floating surfaces check</span>
    <button type="button" class="iris-control px-2 py-0.5" data-check="confirm" onclick={askConfirm}>
      Confirmation dialog
    </button>
    <button type="button" class="iris-control px-2 py-0.5" data-check="new-session" onclick={() => (newSessionOpen = true)}>
      New session dialog
    </button>
    <button type="button" class="iris-control px-2 py-0.5" data-check="zoom-note" onclick={() => (zoomNote += 1)}>
      Text size note
    </button>
    <button
      type="button"
      class="px-2 py-0.5 {brightBackdrop ? 'iris-control-active' : 'iris-control'}"
      aria-pressed={brightBackdrop}
      data-check="bright"
      onclick={() => (brightBackdrop = !brightBackdrop)}
    >
      Bright backdrop
    </button>
    <div class="flex items-center gap-1" role="group" aria-label="Menu transparency">
      {#each MENU_TRANSPARENCY_OPTIONS as option (option.id)}
        <button
          type="button"
          class="px-2 py-0.5 {menuTransparency === option.id ? 'iris-control-active' : 'iris-control'}"
          title={option.description}
          aria-pressed={menuTransparency === option.id}
          data-check="level-{option.id}"
          onclick={() => (menuTransparency = option.id)}
        >
          {option.label}
        </button>
      {/each}
    </div>
    <button
      type="button"
      class="iris-control px-2 py-0.5"
      data-check="density"
      onclick={() => (density = density === 'comfortable' ? 'compact' : 'comfortable')}
    >
      Density: {density}
    </button>
  </header>

  <div class="relative flex min-h-0 flex-1">
    <div class="flex min-h-0 w-[300px] shrink-0">
      <SessionSidebar
        hosts={GLASS_HOSTS}
        agents={GLASS_AGENTS}
        projects={[]}
        sessions={GLASS_SESSIONS}
        errors={[]}
        loading={false}
        selectedSessionKey="{GLASS_SESSION.agentId}:{GLASS_SESSION.id}"
        hostFilter={null}
        groupBy="none"
        orderBy="updated"
        orderDirection="desc"
        {density}
        projectOrder={[]}
        collapsedGroups={[]}
        onCollapsedGroupsChange={noop}
        onSelectSession={noop}
        onNewSession={() => (newSessionOpen = true)}
        onAddProject={noop}
        onRefresh={noop}
        onHostFilterChange={noop}
        onDialsChange={(next) => (density = next.density)}
        onProjectOrderChange={noop}
        onPinToggle={noopAsync}
        onRename={noopAsync}
        onFork={noopAsync}
        onArchiveToggle={noopAsync}
        onDelete={noopAsync}
      />
    </div>

    <main class="flex min-h-0 min-w-0 flex-1 flex-col bg-transparent">
      <ChatArea chatWidth="wide">
        <ChatWorkspace
          session={GLASS_SESSION}
          hostName="host-local"
          activeRun={null}
          historyVersion={0}
          lastUsage={null}
          {draft}
          attachments={[]}
          skills={GLASS_SKILLS}
          loadingSkills={false}
          modelOptions={CHECK_MODEL_OPTIONS['agent-alpha']}
          loadingModelOptions={false}
          onDraftChange={(text) => (draft = text)}
          onAttachmentsChange={noop}
          onSend={noopAsync}
          onSteer={noopAsync}
          onStop={noopAsync}
          onApprove={noopAsync}
          onDismissRun={noop}
          onSelectModel={noopAsync}
          onRefreshModels={noop}
          favoriteModels={[{ provider: 'provider-alpha', model: 'alpha-large' }]}
          onToggleFavoriteModel={noopAsync}
          onNewSession={noop}
          onForkSession={noopAsync}
          onRenameSession={noopAsync}
        />
      </ChatArea>
    </main>

    {#if brightBackdrop}
      <!-- The hardest background: white with dark text, under every popup. -->
      <div
        class="pointer-events-none absolute inset-0 z-20 overflow-hidden p-6 font-mono text-sm leading-6"
        style="background: white; color: black;"
        data-check-bright
      >
        {#each Array(40) as _, line (line)}
          <div>const line{line} = "bright text directly behind the open surface, the worst case for contrast";</div>
        {/each}
      </div>
    {/if}
  </div>
</div>

<NewSessionModal
  open={newSessionOpen}
  hosts={GLASS_HOSTS}
  agents={GLASS_AGENTS}
  projects={[]}
  defaultAgentId="agent-alpha"
  defaultProjectPath={null}
  favoriteModels={[]}
  onToggleFavoriteModel={noopAsync}
  onClose={() => (newSessionOpen = false)}
  onCreate={async () => {
    newSessionOpen = false;
  }}
/>

{#if zoomNote > 0}
  <TextZoomIndicator region="chat" percent={110} serial={zoomNote} />
{/if}

<ConfirmDialogHost />
