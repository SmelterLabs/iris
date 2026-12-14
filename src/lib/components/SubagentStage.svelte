<script lang="ts">
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive, subagentSessionKey, type SessionSubagentRoster, type SubagentApi } from '../subagents';
  import { layoutSubagentStage } from '../subagentStream';
  import type { AnchoredSubagentBatches } from '../subagentView';
  import type { BackgroundTaskApi } from '../backgroundTasks';
  import BackgroundTasksWorkingPane from './BackgroundTasksWorkingPane.svelte';
  import AgentWorkingPane from './AgentWorkingPane.svelte';
  import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
  import SubagentStreamPane from './SubagentStreamPane.svelte';

  /**
   * Mounted once per chat. The two lists stack against the right edge and
   * shift together beside an inspected worker's stream. On a narrow stage
   * each tucks independently until the stream closes.
   */
  interface Props {
    roster: SessionSubagentRoster | null;
    /** The roster's batches anchored to the chat's turns: the agent pane's runs follow them. */
    anchored?: AnchoredSubagentBatches | null;
    agentId: string;
    sessionId: string;
    /** The stage's width in pixels; 0 while it has not been measured. */
    stageWidth?: number;
    /** Open the 2-up compare view for two of these workers. */
    onCompare?: (leftId?: string, rightId?: string) => void;
    /** Ask the host to read the roster again. */
    onRefresh?: () => void;
    /** Open a picture of a worker's output in the host's preview. */
    onPreview?: (subject: PreviewSubject) => void;
    /** Injectable backend client for tests. */
    api?: SubagentApi;
    taskApi?: BackgroundTaskApi;
    turnActive?: boolean;
    updatedAt?: number;
  }

  let {
    roster,
    anchored = null,
    agentId,
    sessionId,
    stageWidth = 0,
    onCompare,
    onRefresh,
    onPreview,
    api,
    taskApi,
    turnActive = false,
    updatedAt,
  }: Props = $props();

  const streamOpen = $derived.by(() => {
    const id = subagentInspection.inspectedId;
    return Boolean(id && roster?.items.some((item) => item.subagentId === id));
  });
  const layout = $derived(layoutSubagentStage(stageWidth, streamOpen));
</script>

<div class="iris-working-stack">
  <AgentWorkingPane
    {roster}
    {anchored}
    {onCompare}
    sessionKey={subagentSessionKey(agentId, sessionId)}
    shift={layout.agentPaneShift}
    autoTuck={layout.autoTuck}
  />
  <BackgroundTasksWorkingPane
    {agentId}
    {sessionId}
    turnActive={turnActive || !!roster?.items.some((worker) => isSubagentActive(worker.status))}
    {updatedAt}
    api={taskApi}
    shift={layout.agentPaneShift}
    autoTuck={layout.autoTuck}
  />
</div>
<SubagentStreamPane
  {roster}
  {agentId}
  {sessionId}
  width={layout.streamWidth}
  {onRefresh}
  {onPreview}
  {api}
/>
