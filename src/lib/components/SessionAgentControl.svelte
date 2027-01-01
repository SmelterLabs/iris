<script lang="ts">
  import { agentColorStyle } from '../agentColor';
  import {
    AGENT_FIXED_NOTE,
    agentProfileLabel,
    groupAgentsByHost,
  } from '../sessionSetup';
  import type { AgentConfig, HostConfig } from '../types';
  import SetupPopover from './SetupPopover.svelte';

  /**
   * The session's agent, beside the composer. Until the first message is sent it opens a
   * chooser listing every agent under its host. Once the session exists on a gateway it
   * cannot move to another agent, so the control then only names the agent.
   */
  interface Props {
    hosts: HostConfig[];
    agents: AgentConfig[];
    agentId: string;
    /** Shown when the agent is not in `agents` (a session of an agent that was removed). */
    agentName: string;
    agentColor: string;
    /** False once the session exists: the agent is shown as fixed. */
    editable: boolean;
    triggerClass: string;
    triggerOpenClass: string;
    fixedClass: string;
    /** Element that takes focus when the chooser closes; the trigger when not given. */
    focusOnClose?: (() => HTMLElement | null) | null;
    onSelect: (agentId: string) => void;
  }

  let {
    hosts,
    agents,
    agentId,
    agentName,
    agentColor,
    editable,
    triggerClass,
    triggerOpenClass,
    fixedClass,
    focusOnClose = null,
    onSelect,
  }: Props = $props();

  let open = $state(false);
  let triggerEl = $state<HTMLButtonElement | null>(null);

  const groups = $derived(groupAgentsByHost(hosts, agents));
  const current = $derived(agents.find((a) => a.id === agentId) ?? null);
  const name = $derived(current?.name ?? agentName);
  const color = $derived(current?.color ?? agentColor);
  const chevron = $derived(open ? '▾' : '▴');

  // A session that came into existence while the chooser was open can no longer change.
  $effect(() => {
    if (!editable) open = false;
  });

  function close(restoreFocus: boolean) {
    open = false;
    if (restoreFocus) (focusOnClose ? focusOnClose() : triggerEl)?.focus();
  }

  function pick(agent: AgentConfig) {
    if (agent.id !== agentId) onSelect(agent.id);
    close(true);
  }
</script>

{#snippet label()}
  <span
    class="iris-agent-dot h-1.5 w-1.5 shrink-0 rounded-full"
    style={agentColorStyle(color)}
    aria-hidden="true"
  ></span>
  <span class="min-w-0 truncate">{name}</span>
{/snippet}

{#if editable}
  <button
    bind:this={triggerEl}
    type="button"
    class={open ? triggerOpenClass : triggerClass}
    aria-haspopup="dialog"
    aria-expanded={open}
    aria-label="Agent: {name}. Change agent"
    title="Choose the agent for this session"
    data-session-agent
    onclick={() => (open ? close(false) : (open = true))}
  >
    {@render label()}
    <span class="shrink-0 text-scaled-[9px] iris-dim" aria-hidden="true">{chevron}</span>
  </button>

  <SetupPopover
    {open}
    anchor={triggerEl}
    title="Session agent"
    note="The agent can be changed until the first message is sent."
    maxWidth={340}
    onClose={close}
  >
    {#each groups as group (group.host.id)}
      <section aria-label={group.host.name} class="mb-1 last:mb-0">
        <div class="px-1.5 py-1 text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
          {group.host.name}
        </div>
        <div class="space-y-0.5">
          {#each group.agents as agent (agent.id)}
            {@const selected = agent.id === agentId}
            <div class={selected ? 'iris-row-selected' : 'iris-row'}>
              <button
                type="button"
                data-nav
                data-current={selected}
                data-agent-id={agent.id}
                aria-pressed={selected}
                class="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left iris-focus-ring focus:outline-none"
                onclick={() => pick(agent)}
              >
                <span class="flex min-w-0 items-center gap-1.5">
                  <span
                    class="iris-agent-dot h-2 w-2 shrink-0 rounded-full"
                    style={agentColorStyle(agent.color)}
                    aria-hidden="true"
                  ></span>
                  <span class="min-w-0 truncate text-scaled-[11.5px] {selected ? 'iris-ink' : 'iris-text'}">
                    {agent.name}
                  </span>
                  <span class="shrink-0 font-mono text-scaled-[10px] iris-dim">{agentProfileLabel(agent)}</span>
                </span>
                {#if selected}
                  <span class="shrink-0 text-scaled-[10px] iris-accent-ink">selected</span>
                {/if}
              </button>
            </div>
          {/each}
        </div>
      </section>
    {/each}
  </SetupPopover>
{:else}
  <span class={fixedClass} title={AGENT_FIXED_NOTE} data-session-agent data-fixed>
    {@render label()}
    <span class="sr-only">Agent of this session. {AGENT_FIXED_NOTE}</span>
  </span>
{/if}
