// @vitest-environment jsdom
/** The GPU panel's "Loaded models" list and its Unload, mounted for real over a scripted runtime. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpuDevice } from '../gpuStatus';
import type { LocalModelEntry, LocalModelProgress } from '../localModels';
import GpuStatusPanel from './GpuStatusPanel.svelte';

const runtime = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => ({ progress: null as ((event: { payload: unknown }) => void) | null }));
vi.mock('../transport', async (importOriginal) => ({
  ...await importOriginal<typeof import('../transport')>(),
  invokeCommand: vi.fn((name: string, args: { agentId: string; request: unknown }) => {
    if (name !== 'local_model_runtime') throw new Error(`Unexpected command ${name}`);
    return runtime(args.agentId, args.request);
  }),
  listenEvent: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    events.progress = handler;
    return () => { events.progress = null; };
  }),
}));

const gb = 1024 ** 3;
const device: GpuDevice = { index: 0, name: 'Demo GPU', utilization: 13, memoryUsedBytes: 20 * gb, memoryTotalBytes: 32 * gb, temperature: 50 };
const hosts = [{ hostId: 'host-local', name: 'Local' }, { hostId: 'host-remote', name: 'Remote' }];
const agents = [
  { id: 'agent-alpha', hostId: 'host-local' },
  { id: 'agent-beta', hostId: 'host-local' },
  { id: 'agent-far', hostId: 'host-remote' },
];
const stop = { executable: '/example/stop', args: [] };
function entry(agentId: string, model: string, overrides: Partial<LocalModelEntry> = {}): LocalModelEntry {
  return {
    agentId,
    binding: { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model },
    settings: { start: null, stop, group: 'demo-gpu', conflictPort: null },
    status: 'Ready',
    ...overrides,
  };
}

let component: ReturnType<typeof mount> | undefined;
const onRefresh = vi.fn();
const onClose = vi.fn();

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

async function open(props: Record<string, unknown> = {}) {
  const anchor = document.createElement('button');
  document.body.appendChild(anchor);
  component = mount(GpuStatusPanel, {
    target: document.body,
    props: {
      id: 'gpu-panel', anchor, hosts, agents, preferredAgentId: 'agent-alpha',
      readings: { 'host-local': [device], 'host-remote': [{ ...device, name: 'Far GPU' }] },
      onRefresh, onClose, ...props,
    },
  });
  await settle();
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

/** What each profile's runtime reports as saved; `plan` and `apply` are scripted per test. */
function serve(saved: Record<string, LocalModelEntry[] | Error>, act: (agentId: string, request: { action: string }) => unknown = () => { throw new Error('Unexpected action'); }) {
  runtime.mockImplementation(async (agentId: string, request: { action: string; probe?: boolean }) => {
    if (request.action !== 'list') return act(agentId, request);
    const rows = saved[agentId];
    if (rows instanceof Error) throw rows;
    if (!rows) return { available: false, entries: [] };
    return { available: true, entries: request.probe ? rows : rows.map(({ status: _status, ...row }) => row) };
  });
}

const section = (panel: HTMLElement, host = 'Local') => panel.querySelector<HTMLElement>(`[aria-label="Loaded models on ${host}"]`);
const unloadButtons = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.trim() === 'Unload');
const confirmStep = (panel: HTMLElement) => panel.querySelector<HTMLElement>('[aria-label="Confirm local model action"]');
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  runtime.mockReset();
  onRefresh.mockReset();
  onClose.mockReset();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  if (component) await unmount(component);
  component = undefined;
  document.body.innerHTML = '';
});

describe('loaded models in the GPU panel', () => {
  it('adds nothing when no managed model is loaded', async () => {
    serve({ 'agent-alpha': [entry('agent-alpha', 'demo/stopped', { status: 'Stopped' })], 'agent-beta': [] });
    const panel = await open();
    expect(panel.querySelectorAll('[role="meter"]')).toHaveLength(2);
    expect(panel.textContent).not.toContain('Loaded models');
    expect(panel.querySelectorAll('button')).toHaveLength(1); // Close
    // A profile with nothing saved is never probed.
    expect(runtime).not.toHaveBeenCalledWith('agent-beta', { action: 'list', probe: true });
  });

  it('shows no controls for a source without local model support', async () => {
    serve({ 'agent-alpha': new Error('Local model commands are available only in the desktop app.') });
    const panel = await open();
    expect(panel.textContent).not.toContain('Loaded models');
    expect(unloadButtons(panel)).toHaveLength(0);
    expect(panel.querySelector('[role="alert"]')).toBeNull();
    expect(panel.querySelectorAll('[role="meter"]')).toHaveLength(2);
  });

  it('lists a loaded model once under its own host, with Unload only where it can be stopped', async () => {
    serve({
      // Two profiles save the same server and model: one running model, listed once.
      'agent-alpha': [entry('agent-alpha', 'demo/loaded')],
      'agent-beta': [entry('agent-beta', 'demo/loaded'), entry('agent-beta', 'demo/unmanaged', {
        binding: { endpointId: 'custom:other', apiUrl: 'http://127.0.0.1:8081/v1', model: 'demo/unmanaged' },
        settings: { start: { executable: '/example/start', args: [] }, stop: null, group: 'other', conflictPort: null },
      })],
    });
    const panel = await open();
    const local = section(panel)!;
    expect(local.querySelector('h4')?.textContent).toBe('Loaded models');
    expect([...local.querySelectorAll('[data-loaded-model]')].map((row) => row.getAttribute('data-loaded-model'))).toEqual(['demo/loaded', 'demo/unmanaged']);
    expect(unloadButtons(local)).toHaveLength(1);
    expect(local.querySelector('[data-loaded-model="demo/unmanaged"]')?.textContent).toContain('No stop command');
    // Listed under the host, after its cards, never inside a card.
    expect(panel.querySelector('.gpu-device [data-loaded-model]')).toBeNull();
    // The remote host is asked through its own profile only, and has nothing to offer.
    expect(section(panel, 'Remote')).toBeNull();
    expect(runtime.mock.calls.filter(([agent]) => agent === 'agent-far')).toEqual([['agent-far', { action: 'list' }]]);
  });

  it('confirms with the picker wording, shows progress, then refreshes the list and the readings', async () => {
    const loaded = entry('agent-alpha', 'demo/loaded');
    const saved: Record<string, LocalModelEntry[]> = { 'agent-alpha': [loaded] };
    let finish: (result: { ready: boolean }) => void = () => {};
    serve(saved, (_agent, request) => request.action === 'plan'
      ? { token: 'unload-plan', currentModel: 'demo/loaded', requestedModel: 'demo/loaded', unload: true, ready: true, conflictPort: null, activeTurns: 0 }
      : new Promise((resolve) => { finish = resolve; }));
    const panel = await open();
    unloadButtons(panel)[0].click();
    await settle();
    const confirm = confirmStep(panel)!;
    expect(confirm.textContent).toContain('Unload model?');
    expect(confirm.textContent).toContain('Running in GPU group:');
    expect(confirm.textContent).not.toContain('Current chat model');
    expect(confirm.textContent).not.toContain('right now');
    expect(document.activeElement).toBe(button(confirm, 'Cancel'));
    expect(runtime).toHaveBeenCalledWith('agent-alpha', { action: 'plan', binding: loaded.binding, unload: true });

    button(confirm, 'Cancel').click();
    await settle();
    expect(confirmStep(panel)).toBeNull();
    expect(runtime.mock.calls.some(([, request]) => request.action === 'apply')).toBe(false);

    unloadButtons(panel)[0].click();
    await settle();
    button(confirmStep(panel)!, 'Unload').click();
    await settle();
    expect(runtime).toHaveBeenCalledWith('agent-alpha', { action: 'apply', binding: loaded.binding, unload: true, token: 'unload-plan', allowConflict: false });
    const status = () => panel.querySelector('[data-testid="gpu-model-status"]');
    expect(status()?.textContent).toBe('Checking model and conflicts…');
    expect(unloadButtons(panel)[0].disabled).toBe(true);
    events.progress?.({ payload: { agentId: 'agent-far', endpointId: 'custom:demo', phase: 'Starting' } satisfies LocalModelProgress });
    events.progress?.({ payload: { agentId: 'agent-alpha', endpointId: 'custom:demo', phase: 'Unloading' } satisfies LocalModelProgress });
    flushSync();
    expect(status()?.textContent).toBe('Unloading…');
    // A press outside does not dismiss a panel that is mid-unload.
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();

    saved['agent-alpha'] = [{ ...loaded, status: 'Stopped' }];
    finish({ ready: false });
    await settle();
    expect(onRefresh).toHaveBeenCalledWith('host-local');
    expect(status()).toBeNull();
    expect(panel.textContent).not.toContain('Loaded models');
    expect(unloadButtons(panel)).toHaveLength(0);
  });

  it('says how many chats an unload would interrupt and still unloads on confirm', async () => {
    const loaded = entry('agent-alpha', 'demo/loaded');
    let turns = 1;
    serve({ 'agent-alpha': [loaded] }, (_agent, request) => request.action === 'plan'
      ? { token: 'unload-plan', currentModel: 'demo/loaded', requestedModel: 'demo/loaded', unload: true, ready: true, conflictPort: null, activeTurns: turns }
      : { ready: false });
    const panel = await open();
    unloadButtons(panel)[0].click();
    await settle();
    expect(confirmStep(panel)!.querySelector('[data-testid="local-model-active-turns"]')?.textContent)
      .toBe('1 chat is using this model right now. Unloading will interrupt its turn.');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    flushSync();
    // Escape answers the question first; the panel stays.
    expect(confirmStep(panel)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    turns = 3;
    unloadButtons(panel)[0].click();
    await settle();
    expect(confirmStep(panel)!.textContent).toContain('3 chats are using this model right now. Unloading will interrupt their turns.');
    button(confirmStep(panel)!, 'Unload').click();
    await settle();
    expect(runtime).toHaveBeenCalledWith('agent-alpha', { action: 'apply', binding: loaded.binding, unload: true, token: 'unload-plan', allowConflict: false, allowActiveTurns: true });
  });

  it('reports a failed unload in place and keeps the model listed', async () => {
    serve({ 'agent-alpha': [entry('agent-alpha', 'demo/loaded')] }, (_agent, request) => {
      if (request.action === 'plan') return { token: 'unload-plan', currentModel: 'demo/loaded', requestedModel: 'demo/loaded', unload: true, ready: true, conflictPort: null, activeTurns: 0 };
      throw new Error('The configured command failed.');
    });
    const panel = await open();
    unloadButtons(panel)[0].click();
    await settle();
    button(confirmStep(panel)!, 'Unload').click();
    await settle();
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain('The configured command failed.');
    expect(unloadButtons(panel)).toHaveLength(1);
    expect(unloadButtons(panel)[0].disabled).toBe(false);
    expect(onRefresh).toHaveBeenCalledWith('host-local');
  });
});
