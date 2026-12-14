<script lang="ts">
  import { isSubagentActive, subagentSessionKey, type SessionSubagentRoster } from '../subagents';
  import type { AnchoredSubagentBatches } from '../subagentView';
  import type { BackgroundTaskApi } from '../backgroundTasks';
  import BackgroundTasksWorkingPane from './BackgroundTasksWorkingPane.svelte';
  import AgentWorkingPane from './AgentWorkingPane.svelte';

  // The floating lists stay on the chat edge. Worker detail lives in Agents.
  interface Props {
    roster: SessionSubagentRoster | null;
    /** The roster's batches anchored to the chat's turns: the agent pane's runs follow them. */
    anchored?: AnchoredSubagentBatches | null;
    agentId: string;
    sessionId: string;
    /** Open the 2-up compare view for two of these workers. */
    onCompare?: (leftId?: string, rightId?: string) => void;
    taskApi?: BackgroundTaskApi;
    turnActive?: boolean;
    updatedAt?: number;
  }

  let {
    roster,
    anchored = null,
    agentId,
    sessionId,
    onCompare,
    taskApi,
    turnActive = false,
    updatedAt,
  }: Props = $props();
</script>

<div class="iris-working-stack">
  <AgentWorkingPane
    {roster}
    {anchored}
    {onCompare}
    sessionKey={subagentSessionKey(agentId, sessionId)}
  />
  <BackgroundTasksWorkingPane
    {agentId}
    {sessionId}
    turnActive={turnActive || !!roster?.items.some((worker) => isSubagentActive(worker.status))}
    {updatedAt}
    api={taskApi}
  />
</div>
