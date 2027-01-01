/**
 * Entry of the phone check (`/dev-checks/phone.html` under `pnpm run dev`). Not imported by
 * the app, so it is not part of the production bundle.
 *
 * It starts the whole interface as `main.ts` does, as the web app: commands go out as
 * requests to `/api/cmd/…`, and this page answers them itself from the sample data of
 * Preview mode with the additions of `phoneFixtures.ts`. `check_phone.py` drives it.
 *
 *   ?text=150              chat and sidebar text size in percent
 *   ?theme=morning         the light theme
 *   ?scene=a,b             states the sample data does not have:
 *     offline      one host does not answer
 *     calm         nothing waits for an answer and no job has failed
 *     down         the gateway of this computer is offline and can be restarted
 *     update       an update of Iris is available
 *     resume       chats were continued after a restart
 *     sandbox      a sandbox is configured
 *     noagents     nothing is configured yet
 *     historyerror the messages of a chat cannot be read
 *     install      show the banner that offers to install the app
 *
 * A message with one of these words gets a turn that stays as it is, for as long as it is
 * looked at: `[work]` a tool that keeps running, `[approve]` a command to approve, `[write]` a protected file to
 * approve, `[silent]` a command asked for without a word,
 * `[question]` a question with choices, `[fail]` a turn that ends in an error.
 */
import { mount } from 'svelte';
import '../app.css';
import {
  GATEWAY_DOWN,
  LONG_SESSION_ID,
  SAMPLE_PICTURE,
  SAMPLE_SANDBOXES,
  UPDATE_READY,
  makeBusy,
  restartResume,
  sampleWorkers,
  sampleWorkerTranscript,
} from './phoneFixtures';
import type { AllSessionsResponse, AppBootstrap, HostHealthStatus, JobRecord, PersistedMessage, StagedAttachment } from '../lib/types';

const STUDIO_OFFLINE = { online: false, status: 'offline', error: 'Connection refused (studio.example.test:8642)' };

type Args = Record<string, unknown>;
type Answer = (args: Args, sample: () => Promise<unknown>) => unknown;

const query = new URLSearchParams(window.location.search);
const scenes = new Set((query.get('scene') ?? '').split(',').filter(Boolean));

// The sample data is read once, when the backend module loads: change it first.
if (!scenes.has('noagents')) makeBusy();
const backend = await import('../lib/preview/backend');

// --- Events ----------------------------------------------------------------------------------

const streams = new Set<EventTarget>();

/** The page's event stream: open at once, and fed by the sample backend. */
class SampleEventSource extends EventTarget {
  readyState = 1;
  constructor() {
    super();
    streams.add(this);
    setTimeout(() => this.dispatchEvent(new Event('open')), 0);
  }
  close() {
    this.readyState = 2;
    streams.delete(this);
  }
}
window.EventSource = SampleEventSource as unknown as typeof EventSource;

function emit(name: string, payload: unknown): void {
  const data = JSON.stringify(payload ?? null);
  for (const stream of [...streams]) stream.dispatchEvent(new MessageEvent(name, { data }));
}
backend.connectPreviewEvents(emit);
setInterval(() => emit('iris://heartbeat', null), 10_000);

// --- Turns that hold still -------------------------------------------------------------------

let turns = 0;

function heldTurn(agentId: unknown, text: string): string | null {
  const kind = /\[(work|approve|write|silent|question|fail)\]/.exec(text)?.[1];
  if (!kind) return null;
  turns += 1;
  const runId = `phone-run-${turns}`;
  const frames: Args[] = [{ event: 'run.started' }];
  if (kind === 'write') {
    frames.push({
      event: 'message.delta',
      delta:
        'The check command in the project notes is out of date: the old script was removed last week, and every new session trips over it. I will point the notes at the new command and add the one that runs a single test, so nobody has to look either of them up again. Nothing else in the file changes, and the build section keeps its order. After that I run the checks once with the new command to be sure.',
    });
  } else if (kind !== 'silent') {
    frames.push({ event: 'message.delta', delta: 'Reading the settings first. ' });
  }
  if (kind === 'write') {
    const path = '/workspace/customer-facing-analytics-dashboard/AGENTS.md';
    frames.push(
      { event: 'tool.started', tool: 'patch', tool_call_id: `${runId}-call`, preview: path },
      {
        event: 'approval.request',
        request_id: `${runId}-approval`,
        command: [
          `patch (replace) ${path}`,
          '@@ -12,7 +12,8 @@',
          ' ## Checks',
          ' ',
          ' Run these before you open a pull request:',
          '-- `pnpm run lint-and-test`',
          '+- `pnpm run check`',
          '+- `pnpm run test -- <file>` for a single test file',
          ' ',
          ' ## Build',
          ' ',
        ].join('\n'),
        description:
          'Write to protected agent-instruction file(s): AGENTS.md. These files steer future agent behavior; approval is always required (not bypassed by auto-approve).',
        choices: ['once', 'deny'],
        timeout_s: 3600,
      },
    );
  }
  if (kind === 'silent') {
    frames.push(
      { event: 'tool.started', tool: 'terminal', tool_call_id: `${runId}-call`, preview: 'rm -rf build/' },
      {
        event: 'approval.request',
        request_id: `${runId}-approval`,
        command: 'rm -rf build/',
        description: 'Recursive delete of a folder',
        choices: ['once', 'session', 'always', 'deny'],
        timeout_s: 3600,
      },
    );
  }
  if (kind === 'work' || kind === 'approve') {
    frames.push({
      event: 'tool.started',
      tool: 'terminal',
      tool_call_id: `${runId}-call`,
      preview: 'pnpm exec playwright test checkout --repeat-each 40 --reporter line --project chromium',
    });
  }
  if (kind === 'approve') {
    frames.push({
      event: 'approval.request',
      request_id: `${runId}-approval`,
      command:
        'rsync --archive --delete --exclude node_modules /workspace/customer-facing-analytics-dashboard/dist/ deploy@web-01.example.test:/srv/www/analytics/ && ssh deploy@web-01.example.test systemctl reload nginx',
      description: 'Deletes files on another computer and reloads its web server',
      choices: ['once', 'session', 'always', 'deny'],
      timeout_s: 3600,
    });
  }
  if (kind === 'question') {
    frames.push({
      event: 'clarify.request',
      request_id: `${runId}-question`,
      question: 'Which environment should the new alert threshold apply to? The staging replica is smaller and lags more often.',
      choices: ['Production only', 'Staging only', 'Both, with a higher threshold for staging', 'Neither yet'],
      timeout_s: 3600,
    });
  }
  if (kind === 'fail') {
    frames.push({ event: 'run.failed', error: 'The provider refused the request: 429, the account has reached its hourly limit.' });
  }
  frames.forEach((frame, seq) =>
    setTimeout(() => {
      const json = { ...frame, seq };
      emit('iris://run-event', {
        agentId,
        runId,
        kind: 'frame',
        frame: { event: null, id: String(seq), data: JSON.stringify(json), json },
        error: null,
      });
    }, 120 + seq * 60),
  );
  return runId;
}

// --- Commands --------------------------------------------------------------------------------

const answers: Record<string, Answer> = {
  get_app_bootstrap: async (_args, sample) => {
    const answer = (await sample()) as AppBootstrap;
    if (scenes.has('noagents')) {
      answer.config.agents = [];
      answer.config.projects = [];
    }
    if (scenes.has('sandbox')) answer.config.sandboxes = SAMPLE_SANDBOXES;
    return { ...answer, appVersion: '0.3.0', buildSha: 'abc1234', buildDate: '2026-03-01' };
  },
  get_hosts_health: async (_args, sample) => {
    const hosts = (await sample()) as HostHealthStatus[];
    if (!scenes.has('offline')) return hosts;
    return hosts.map((host) => (host.hostId === 'host-studio' ? { ...host, ...STUDIO_OFFLINE } : host));
  },
  list_all_sessions: async ({ hostId }, sample) => {
    const answer = (await sample()) as AllSessionsResponse;
    if (scenes.has('calm')) answer.approvals = [];
    if (!scenes.has('offline') || hostId !== 'host-studio') return answer;
    return {
      sessions: [],
      health: { ...answer.health, ...STUDIO_OFFLINE },
      approvals: answer.approvals,
      errors: [
        { agentId: 'agent-gamma', agentName: 'Orion', hostId: 'host-studio', error: 'Connection refused' },
        { agentId: 'agent-epsilon', agentName: 'Infrastructure & Release Operations', hostId: 'host-studio', error: 'Connection refused' },
      ],
    };
  },
  get_session_messages: async (args, sample) => {
    if (scenes.has('historyerror')) throw new Error('The gateway did not answer within 30 seconds.');
    const answer = (await sample()) as { data: PersistedMessage[] };
    if (args.sessionId === LONG_SESSION_ID && answer.data[0]) {
      const first = answer.data[0];
      first.content = [
        { type: 'text', text: String(first.content) },
        { type: 'image_url', image_url: { url: SAMPLE_PICTURE } },
      ];
    }
    return answer;
  },
  start_run: (args, sample) => {
    const body = (args.body ?? {}) as Args;
    const runId = heldTurn(args.agentId, String(body.input ?? ''));
    return runId ? { run_id: runId, status: 'started' } : sample();
  },
  send_turn: (args, sample) => {
    const text = String(((args.request ?? {}) as Args).text ?? '');
    const runId = heldTurn(args.agentId, text);
    return runId ? { runId, status: 'started', inputText: text, images: [] } : sample();
  },
  stop_run: ({ agentId, runId }, sample) => {
    if (!String(runId).startsWith('phone-run-')) return sample();
    const json = { event: 'run.cancelled', seq: 99 };
    emit('iris://run-event', {
      agentId,
      runId,
      kind: 'frame',
      frame: { event: null, id: '99', data: JSON.stringify(json), json },
      error: null,
    });
    return { ok: true };
  },
  list_session_subagents: ({ sessionId }) => ({ supported: true, sessionId, subagents: sampleWorkers(sessionId) }),
  get_subagent_transcript: ({ sessionId, subagentId }) => sampleWorkerTranscript(sessionId, subagentId),
  get_deploy_status: async (_args, sample) => ({
    ...((await sample()) as object),
    isDevMode: false,
    ...(scenes.has('down') ? GATEWAY_DOWN : {}),
  }),
  check_app_updates: async (_args, sample) => ({
    ...((await sample()) as object),
    ...(scenes.has('update') ? UPDATE_READY : {}),
  }),
  // The session connection of a gateway on this computer, which brings the voice button.
  get_session_links: async (_args, sample) =>
    ((await sample()) as Array<{ hostId: string }>).map((link) =>
      link.hostId === 'host-local' ? { ...link, mode: 'session', state: 'connected' } : link,
    ),
  // The chat on screen is followed live, which brings its sub-agents.
  watch_session: () => true,
  get_restart_resume_state: () => (scenes.has('resume') ? restartResume() : null),
  list_pending_approvals: async (_args, sample) => {
    const res = (await sample()) as { approvals: unknown[]; coverage: unknown[] };
    return scenes.has('calm') ? { approvals: [], coverage: res.coverage ?? [] } : res;
  },
  list_all_jobs: async (_args, sample) => {
    const answer = (await sample()) as { jobs: JobRecord[] };
    if (scenes.has('calm')) for (const job of answer.jobs) Object.assign(job, { lastStatus: 'ok', lastError: null });
    return answer;
  },
  list_agent_jobs: async (_args, sample) => {
    const jobs = (await sample()) as JobRecord[];
    if (scenes.has('calm')) for (const job of jobs) Object.assign(job, { lastStatus: 'ok', lastError: null });
    return jobs;
  },
  sandboxes_list: (_args, sample) => (scenes.has('sandbox') ? SAMPLE_SANDBOXES : sample()),
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body ?? null), { status, headers: { 'Content-Type': 'application/json' } });
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
  if (!url.pathname.startsWith('/api/')) return realFetch(input, init);
  if (url.pathname === '/api/health') return json({ status: 'ok', mode: 'web' });
  if (url.pathname === '/api/attachments/upload') {
    // Nothing is kept; the answer is the one the server gives for a file it took.
    const name = url.searchParams.get('name') ?? 'picture.png';
    const picture = /\.(png|jpe?g|webp|gif)$/i.test(name);
    const staged: StagedAttachment = {
      id: `upload-${name}`,
      name,
      mimeType: picture ? 'image/png' : 'text/plain',
      size: init?.body instanceof Blob ? init.body.size : 0,
      kind: picture ? 'image' : 'text',
      source: url.searchParams.get('source') ?? 'picker',
      path: `/workspace/.uploads/${name}`,
      owned: true,
      width: null,
      height: null,
      thumbnail: null,
      uploaded: null,
    };
    return json(staged);
  }
  const command = /^\/api\/cmd\/(.+)$/.exec(url.pathname)?.[1];
  if (!command) return json({ error: 'not found' }, 404);
  const args = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Args;
  const sample = () => backend.handlePreviewCommand(decodeURIComponent(command), args);
  try {
    const answer = answers[command];
    return json(await (answer ? answer(args, sample) : sample()));
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
};

// --- The app ---------------------------------------------------------------------------------

const text = Number(query.get('text')) || 100;
await backend.handlePreviewCommand('save_ui_preferences', {
  ui: {
    chatTextSize: text,
    sidebarTextSize: text,
    appTextSize: text,
    theme: query.get('theme') === 'morning' ? 'morning' : 'dusk',
    smartFolders: [
      { id: 'folder-nightly', name: 'Nightly runs', titlePrefix: 'Nightly', alsoShowInRegular: true, open: false },
    ],
  },
});
// Each load is a new device: nothing remembered from the state before it.
localStorage.clear();
if (!scenes.has('install')) localStorage.setItem('iris.installPromptDismissed', '1');

const { default: App } = await import('../App.svelte');
const { installContextMenu, registerMenuArea } = await import('../lib/contextMenu.svelte');
const { editableArea, selectionArea } = await import('../lib/contextMenus/editable');
installContextMenu();
registerMenuArea(editableArea);
registerMenuArea(selectionArea);

const target = document.getElementById('app');
if (!target) throw new Error('Root #app mount element not found');
mount(App, { target });
