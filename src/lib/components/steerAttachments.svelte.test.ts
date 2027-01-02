// @vitest-environment jsdom
/**
 * Attachments in the composer while a turn runs. A steer carries them only when the host is
 * known to take them (`steerAttachments` in its capabilities); otherwise the composer says so and
 * offers to stop the run and send the message as a normal one. Rust is replaced by scripted answers.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chipFromStaged, parseSentSteer, PICTURES_BLOCK_FOOTER, PICTURES_BLOCK_HEADER } from '../attachments';
import { appendRunSteer, createInitialRunState } from '../runs';
import { buildHistoryTurns, buildLiveTurn } from '../transcript';
import type { ActiveRunState, ChatAttachment, HostCapabilities, SessionSummary, StagedAttachment } from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';

const LOCAL: HostCapabilities = {
  local: true,
  reachable: true,
  bridge: false,
  uploads: false,
  maxUploadBytes: null,
  projectFiles: true,
  visionLookup: false,
  steerAttachments: false,
};

const rust = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => true),
  attachesFromBrowser: vi.fn(() => false),
  uploadDeviceFiles: vi.fn(),
  pickFiles: vi.fn(),
  stagePaths: vi.fn(),
  stageText: vi.fn(),
  readClipboard: vi.fn(),
  listCaptureTargets: vi.fn(),
  captureTarget: vi.fn(),
  previewAttachment: vi.fn(),
  lookupStaged: vi.fn(),
  discardAttachment: vi.fn(),
  pruneAttachments: vi.fn(),
  uploadAttachment: vi.fn(),
  cancelUpload: vi.fn(),
  listenUploadProgress: vi.fn(),
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  searchProjectFiles: vi.fn(),
  sendTurn: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  getSentImagePreview: vi.fn(),
}));
vi.mock('../attachmentsIpc', () => rust);
const ipc = vi.hoisted(() => ({ getSessionMessages: vi.fn() }));
vi.mock('../ipc', () => ipc);

const PNG = 'data:image/png;base64,AAAA';

function staged(id: string, over: Partial<StagedAttachment> = {}): StagedAttachment {
  return {
    id,
    name: `${id}.txt`,
    mimeType: 'text/plain',
    size: 1536,
    kind: 'text',
    source: 'upload',
    path: `/workspace/demo-app/${id}.txt`,
    owned: false,
    width: null,
    height: null,
    thumbnail: null,
    uploaded: null,
    ...over,
  };
}

const picture = chipFromStaged(
  staged('shot', { kind: 'image', name: 'shot.png', mimeType: 'image/png', source: 'clipboard', owned: true, thumbnail: PNG }),
);
const notes = chipFromStaged(staged('notes'));

const session: SessionSummary = {
  id: 'session-1',
  title: 'Demo session',
  preview: '',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  agentColor: '#6366f1',
  projectName: 'demo-app',
  projectInferred: false,
  cwd: '/workspace/demo-app',
  gitBranch: null,
  model: 'alpha-text',
  provider: 'provider-alpha',
  status: 'running',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  messageCount: 1,
  source: 'api_server',
};
const KEY = 'agent-alpha:session-1';

function runningRun(): ActiveRunState {
  return {
    ...createInitialRunState({
      runId: 'run-1',
      agentId: 'agent-alpha',
      sessionId: 'session-1',
      userText: 'Build the page',
      attachments: [],
      nowMs: 1_000_000,
    }),
    status: 'running',
  };
}

let target: HTMLElement;
let mounted: Array<Record<string, unknown>> = [];

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

function click(el: Element | null | undefined) {
  (el as HTMLElement | null)?.click();
  flushSync();
}

function enter() {
  q('textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  flushSync();
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const NOTE = '[data-steer-attachments-note]';

/** Mount the workspace on a running turn, over a chip store that behaves like the app shell's. */
function renderComposer(over: { attachments?: ChatAttachment[]; draft?: string; steerAttachments?: boolean } = {}) {
  const state = $state({ chips: over.attachments ?? [], draft: over.draft ?? '' });
  const onSend = vi.fn().mockResolvedValue(undefined);
  const onSteer = vi.fn().mockResolvedValue(undefined);
  const onStop = vi.fn().mockResolvedValue(undefined);
  const noop = vi.fn();
  rust.getHostCapabilities.mockResolvedValue({ ...LOCAL, steerAttachments: over.steerAttachments ?? false });
  const props = $state({
    session,
    hostName: 'Local Host',
    activeRun: runningRun() as ActiveRunState | null,
    historyVersion: 0,
    skills: [],
    loadingSkills: false,
    modelOptions: null,
    loadingModelOptions: false,
    favoriteModels: [],
    hosts: [],
    agents: [],
    projects: [],
    onSelectAgent: noop,
    onSelectFolder: noop,
    dropActive: false,
    droppedFiles: null,
    get draft() {
      return state.draft;
    },
    get attachments() {
      return state.chips;
    },
    onDraftChange: (text: string) => (state.draft = text),
    onAttachmentsPatch: (key: string, patch: (items: ChatAttachment[]) => ChatAttachment[]) => {
      if (key === KEY) state.chips = patch(state.chips);
    },
    onSend,
    onSteer,
    onStop,
    onApprove: noop,
    onDismissRun: noop,
    onSelectModel: noop,
    onRefreshModels: noop,
    onToggleFavoriteModel: noop,
    onNewSession: noop,
    onForkSession: noop,
    onRenameSession: noop,
  });
  const instance = mount(ChatWorkspace as never, { target, props: props as never });
  mounted.push(instance as Record<string, unknown>);
  flushSync();
  /** The turn ends, as the gateway reports it after a stop or on its own. */
  const endRun = (status: ActiveRunState['status']) => {
    props.activeRun = { ...runningRun(), status };
    flushSync();
  };
  return { state, props, onSend, onSteer, onStop, endRun };
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  target = document.createElement('div');
  document.body.appendChild(target);
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  for (const fn of Object.values(rust)) fn.mockReset();
  rust.isTauriRuntime.mockReturnValue(true);
  rust.getHostCapabilities.mockResolvedValue(LOCAL);
  rust.listenUploadProgress.mockResolvedValue(() => {});
  rust.getModelVision.mockResolvedValue(null);
  rust.getSentImageThumbnails.mockResolvedValue([]);
  rust.discardAttachment.mockResolvedValue(undefined);
  ipc.getSessionMessages.mockReset();
  ipc.getSessionMessages.mockResolvedValue({ data: [] });
});

afterEach(() => {
  for (const instance of mounted) unmount(instance);
  mounted = [];
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('Enter with attachments only, when an approval appeared after they were attached', () => {
  const approval = {
    runId: 'run-1', requestId: 'req-1', executionGeneration: 1, tool: 'terminal', command: 'rm -rf build',
    description: null, reason: null, choices: ['once', 'deny'],
  } as unknown as NonNullable<ActiveRunState['pendingApproval']>;

  async function askWhileAttached(steerAttachments: boolean) {
    const view = renderComposer({ attachments: [picture], steerAttachments });
    const onDenyAndSend = vi.fn();
    Object.assign(view.props, { onDenyAndSend });
    await settle();
    view.props.activeRun = { ...runningRun(), status: 'waiting_for_approval', pendingApproval: approval };
    await settle();
    return { ...view, onDenyAndSend };
  }

  it('sends nothing and keeps saying why until the box is empty', async () => {
    const { state, onSteer, onDenyAndSend } = await askWhileAttached(true);
    enter();
    await settle();
    expect(q('[data-approval-note]')?.textContent).toContain('Nothing was sent');
    expect(onSteer).not.toHaveBeenCalled();
    expect(onDenyAndSend).not.toHaveBeenCalled();
    state.chips = [];
    await settle();
    expect(q('[data-approval-note]')).toBeNull();
  });

  it('points to the attachments note where the host cannot take them', async () => {
    const { onSteer, onDenyAndSend } = await askWhileAttached(false);
    click(q('[data-steer-keep]'));
    expect(q(NOTE)).toBeNull();
    enter();
    await settle();
    expect(q(NOTE)).not.toBeNull();
    expect(q('[data-approval-note]')).toBeNull();
    expect(onSteer).not.toHaveBeenCalled();
    expect(onDenyAndSend).not.toHaveBeenCalled();
  });
});

describe('steering on a gateway that takes attachments', () => {
  it('steers with a picture alone, and clears the chip once the steer is accepted', async () => {
    const { state, onSteer, onSend } = renderComposer({ attachments: [picture], steerAttachments: true });
    await settle();
    expect(q(NOTE)).toBeNull();
    expect(q<HTMLButtonElement>('[data-steer-button]')!.disabled).toBe(false);
    enter();
    await settle();
    expect(onSteer).toHaveBeenCalledTimes(1);
    expect(onSteer).toHaveBeenCalledWith('', [picture]);
    expect(onSend).not.toHaveBeenCalled();
    expect(state.chips).toEqual([]);
  });

  it('steers with text and every chip, pictures and files alike', async () => {
    const { state, onSteer } = renderComposer({ attachments: [picture, notes], draft: 'Match this layout', steerAttachments: true });
    await settle();
    click(q('[data-steer-button]'));
    await settle();
    expect(onSteer).toHaveBeenCalledWith('Match this layout', [picture, notes]);
    expect(state.chips).toEqual([]);
    expect(state.draft).toBe('');
  });

  it('does not steer while a chip is still uploading or failed, and says why', async () => {
    for (const blocked of [
      { ...notes, status: 'uploading' as const, progress: 0.4 },
      { ...notes, status: 'error' as const, error: 'The upload failed' },
    ]) {
      const { state, onSteer } = renderComposer({ attachments: [blocked], draft: 'Use this', steerAttachments: true });
      await settle();
      enter();
      await settle();
      expect(onSteer).not.toHaveBeenCalled();
      expect(document.body.textContent).toMatch(/still uploading|could not be attached/);
      expect(state.chips).toEqual([blocked]);
      expect(state.draft).toBe('Use this');
      for (const instance of mounted) unmount(instance);
      mounted = [];
    }
  });

  it('keeps the text and the chips when the steer fails, and offers Stop & send', async () => {
    const { state, onSteer, onStop, onSend, endRun } = renderComposer({
      attachments: [picture],
      draft: 'Match this layout',
      steerAttachments: true,
    });
    onSteer.mockRejectedValue(new Error('This gateway cannot add attachments to a running turn.'));
    await settle();
    enter();
    await settle();
    expect(state.chips).toEqual([picture]);
    expect(state.draft).toBe('Match this layout');
    expect(document.body.textContent).toContain('This gateway cannot add attachments to a running turn.');
    expect(q(NOTE)!.textContent).toContain('did not take the attachments');
    expect(rust.discardAttachment).not.toHaveBeenCalled();

    // The chips are not tried with a steer again here: the text goes alone and they stay.
    onSteer.mockReset();
    onSteer.mockResolvedValue(undefined);
    enter();
    await settle();
    expect(onSteer).toHaveBeenCalledWith('Match this layout');
    expect(state.chips).toEqual([picture]);

    state.draft = 'Match this layout';
    flushSync();
    click(q('[data-steer-stop-send]'));
    await settle();
    expect(onStop).toHaveBeenCalledTimes(1);
    endRun('cancelled');
    await settle();
    expect(onSend).toHaveBeenCalledWith('Match this layout', [picture]);
  });
});

describe('a refused steer with attachments', () => {
  it('counts for that turn only: the next turn tries the attachments again', async () => {
    const { props, state, onSteer } = renderComposer({ attachments: [picture], draft: 'Too long', steerAttachments: true });
    onSteer.mockRejectedValueOnce(new Error('This is too long to add to a running turn.'));
    await settle();
    enter();
    await settle();
    expect(q(NOTE)!.textContent).toContain('did not take the attachments');

    // The turn ends, and a new one starts in the same chat.
    props.activeRun = { ...runningRun(), status: 'completed' };
    flushSync();
    await settle();
    props.activeRun = { ...runningRun(), runId: 'run-2' };
    flushSync();
    await settle();
    expect(q(NOTE)).toBeNull();
    state.draft = 'Shorter';
    flushSync();
    enter();
    await settle();
    expect(onSteer).toHaveBeenLastCalledWith('Shorter', [picture]);
    expect(state.chips).toEqual([]);
  });
});

describe('attachments while a turn runs on a gateway that steers with text only', () => {
  it('says so as soon as something is attached, and steers with the text alone', async () => {
    const { state, onSteer } = renderComposer({ draft: 'Use the other file' });
    await settle();
    expect(q(NOTE)).toBeNull();
    state.chips = [picture];
    flushSync();
    const note = q(NOTE)!;
    expect(note.textContent).toContain('Attachments cannot be added to a running turn.');
    expect(q('[data-steer-stop-send]')!.textContent?.trim()).toBe('Stop & send');
    expect(q('[data-steer-keep]')!.textContent?.trim()).toBe('Keep for next message');

    enter();
    await settle();
    expect(onSteer).toHaveBeenCalledTimes(1);
    expect(onSteer).toHaveBeenCalledWith('Use the other file');
    expect(state.chips).toEqual([picture]);
    expect(state.draft).toBe('');
    expect(q(NOTE)).not.toBeNull();
  });

  it('treats a file like a picture, and never steers with chips alone', async () => {
    const { state, onSteer, onSend } = renderComposer({ attachments: [notes] });
    await settle();
    expect(q(NOTE)).not.toBeNull();
    expect(q<HTMLButtonElement>('[data-steer-button]')!.disabled).toBe(true);
    enter();
    await settle();
    expect(onSteer).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(state.chips).toEqual([notes]);
  });

  it('keeps the chips for the next message on request, and shows the notice again when asked to send them', async () => {
    const { state, onSteer } = renderComposer({ attachments: [picture] });
    await settle();
    click(q('[data-steer-keep]'));
    expect(q(NOTE)).toBeNull();
    expect(state.chips).toEqual([picture]);
    // Enter with nothing but the chips: not sent, and not silently ignored either.
    enter();
    await settle();
    expect(onSteer).not.toHaveBeenCalled();
    expect(q(NOTE)).not.toBeNull();
  });

  it('stops the run and then sends the message with its chips as a normal message', async () => {
    const { state, onStop, onSend, onSteer, endRun } = renderComposer({ attachments: [picture, notes], draft: 'Match this layout' });
    await settle();
    click(q('[data-steer-stop-send]'));
    await settle();
    expect(onStop).toHaveBeenCalledTimes(1);
    // Nothing goes out while the turn is still stopping, and Enter does not steer meanwhile.
    expect(onSend).not.toHaveBeenCalled();
    expect(q(NOTE)!.textContent).toContain('Stopping the run.');
    enter();
    await settle();
    expect(onSteer).not.toHaveBeenCalled();

    endRun('cancelled');
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Match this layout', [picture, notes]);
    expect(state.chips).toEqual([]);
    expect(state.draft).toBe('');
    expect(q(NOTE)).toBeNull();
  });

  it('does not stop the run while an attachment cannot be sent yet', async () => {
    for (const blocked of [
      { ...picture, status: 'uploading' as const, progress: 0.4 },
      { ...picture, status: 'error' as const, error: 'The upload failed' },
    ]) {
      const { state, onStop, onSend } = renderComposer({ attachments: [blocked], draft: 'Match this layout' });
      await settle();
      click(q('[data-steer-stop-send]'));
      await settle();
      // The turn keeps running, nothing is sent, and the composer says what is in the way.
      expect(onStop).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(q('[data-steer-stop-send]')!.textContent).toContain('Stop & send');
      expect(document.body.textContent).toMatch(/still uploading|could not be attached/);
      expect(state.chips).toEqual([blocked]);
      expect(state.draft).toBe('Match this layout');
      for (const instance of mounted) unmount(instance);
      mounted = [];
    }
  });

  it('sends normally when the run ends on its own before the stop completes', async () => {
    const { onStop, onSend, endRun } = renderComposer({ attachments: [picture] });
    let failStop: (reason: Error) => void = () => {};
    onStop.mockReturnValue(new Promise<void>((_, reject) => (failStop = reject)));
    await settle();
    click(q('[data-steer-stop-send]'));
    await settle();
    endRun('completed');
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('', [picture]);
    // The stop then reports that there was nothing left to stop; that is not an error here.
    failStop(new Error('This run is not known any more.'));
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('could not be stopped');
  });

  it('sends nothing and keeps everything when the run cannot be stopped', async () => {
    const { state, onStop, onSend, endRun } = renderComposer({ attachments: [picture], draft: 'Match this layout' });
    onStop.mockRejectedValue(new Error('The gateway did not answer.'));
    await settle();
    click(q('[data-steer-stop-send]'));
    await settle();
    expect(onSend).not.toHaveBeenCalled();
    expect(state.chips).toEqual([picture]);
    expect(state.draft).toBe('Match this layout');
    expect(document.body.textContent).toContain('The run could not be stopped, so nothing was sent. The gateway did not answer.');
    expect(q('[data-steer-stop-send]')!.textContent?.trim()).toBe('Stop & send');
    // A turn that ends later does not send what was given up on.
    endRun('completed');
    await settle();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('can be cancelled while the run is stopping', async () => {
    const { state, onSend, endRun } = renderComposer({ attachments: [picture] });
    await settle();
    click(q('[data-steer-stop-send]'));
    await settle();
    click(q('[data-steer-stop-send-cancel]'));
    endRun('cancelled');
    await settle();
    expect(onSend).not.toHaveBeenCalled();
    expect(state.chips).toEqual([picture]);
  });
});

describe('a steer in the transcript', () => {
  it('shows the pictures and files it carried, like a sent message', () => {
    const run = appendRunSteer(runningRun(), 'Match this layout', 1_002_000, [picture, notes]);
    const steer = buildLiveTurn(run).blocks.find((block) => block.kind === 'user' && block.steer);
    expect(steer).toMatchObject({ kind: 'user', text: 'Match this layout', steer: true });
    if (steer?.kind !== 'user') throw new Error('no steer block');
    expect(steer.pictures.map((p) => [p.name, p.thumbnail])).toEqual([['shot.png', PNG]]);
    expect(steer.files.map((f) => f.name)).toEqual(['notes.txt']);
    // A steer with text only is unchanged.
    const plain = buildLiveTurn(appendRunSteer(runningRun(), 'Use the other file', 1_002_000)).blocks.at(-1);
    expect(plain).toMatchObject({ steer: true, pictures: [], files: [] });
  });
});

describe('a stored steer', () => {
  const stored = [
    'Match this layout',
    '',
    '--- Attached file: notes.txt ---\nalpha\n--- End of notes.txt ---',
    '',
    PICTURES_BLOCK_HEADER,
    '- picture "shot.png" (image/png): /srv/hermes/cache/images/upload_1.png',
    PICTURES_BLOCK_FOOTER,
  ].join('\n');

  it('reads the typed text, the files and the pictures back out of the text', () => {
    const steer = parseSentSteer(stored);
    expect(steer.text).toBe('Match this layout');
    expect(steer.files.map((f) => [f.kind, f.name, f.content])).toEqual([['text', 'notes.txt', 'alpha']]);
    expect(steer.pictures.map((p) => [p.name, p.path])).toEqual([['shot.png', '/srv/hermes/cache/images/upload_1.png']]);
    // A picture alone: the question Iris adds is not shown as typed text.
    const alone = parseSentSteer(`What do you see in this image?\n\n${PICTURES_BLOCK_HEADER}\n- picture "a.png" (image/png): /h/a.png\n${PICTURES_BLOCK_FOOTER}`);
    expect(alone.text).toBe('');
    // Text that only looks like the block is left alone.
    expect(parseSentSteer('Look at [End of attached pictures]').text).toBe('Look at [End of attached pictures]');
  });

  it('shows its chips in the transcript after a reload', () => {
    const turns = buildHistoryTurns([
      { role: 'user', content: 'Build the page', timestamp: 1 },
      { role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 't1', function: { name: 'terminal', arguments: '{}' } }] },
      { role: 'user', content: stored, display_kind: 'steer', timestamp: 3 },
    ] as never);
    const steer = turns[0].blocks.find((block) => block.kind === 'user' && block.steer);
    if (steer?.kind !== 'user') throw new Error('no steer block');
    expect(steer.text).toBe('Match this layout');
    expect(steer.files.map((f) => f.name)).toEqual(['notes.txt']);
    expect(steer.pictures.map((p) => p.name)).toEqual(['shot.png']);
  });
});
