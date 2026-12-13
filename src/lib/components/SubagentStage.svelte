<script lang="ts">
  import { subagentInspection } from '../subagentInspection.svelte';
  import type { SessionSubagentRoster, SubagentApi } from '../subagents';
  import { layoutSubagentStage } from '../subagentStream';
  import AgentWorkingPane from './AgentWorkingPane.svelte';
  import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
  import SubagentStreamPane from './SubagentStreamPane.svelte';

  /**
   * The two sub-agent panes of a chat, laid out against each other: the agent pane that
   * lists the workers, and the stream pane that shows the inspected one.
   *
   * While a worker is inspected the stream pane stands at the stage's right edge and the
   * agent pane glides left to stay beside it; on a stage too narrow for both, the agent pane
   * tucks to its tick for as long as the stream pane is open and comes back when it closes
   * (`layoutSubagentStage`).
   *
   * Mount it in the positioned element both panes float over (the chat stage), once per chat.
   */
  interface Props {
    roster: SessionSubagentRoster | null;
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
  }

  let { roster, agentId, sessionId, stageWidth = 0, onCompare, onRefresh, onPreview, api }: Props =
    $props();

  const streamOpen = $derived.by(() => {
    const id = subagentInspection.inspectedId;
    return Boolean(id && roster?.items.some((item) => item.subagentId === id));
  });
  const layout = $derived(layoutSubagentStage(stageWidth, streamOpen));
</script>

<AgentWorkingPane {roster} {onCompare} shift={layout.agentPaneShift} autoTuck={layout.autoTuck} />
<SubagentStreamPane
  {roster}
  {agentId}
  {sessionId}
  width={layout.streamWidth}
  {onRefresh}
  {onPreview}
  {api}
/>
