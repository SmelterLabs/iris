// @vitest-environment jsdom
/**
 * Agent Voice tab (moved from the standalone Voice page): single voice picker, lazy status
 * load only when the Voice tab opens, per-agent saves, engine tabs, preview states and
 * teardown when leaving the tab or closing Settings.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_AGENT_SETTINGS } from '../../agentModels';
import type { AgentConfig, HostConfig } from '../../types';

const transport = vi.hoisted(() => ({ invokeCommand: vi.fn() }));
vi.mock('../../transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../transport')>()),
  ...transport,
}));

const ipc = vi.hoisted(() => ({
  getAgentModelsBundle: vi.fn().mockResolvedValue([]),
  getHostsHealth: vi.fn().mockResolvedValue([]),
  getModelOptions: vi.fn().mockResolvedValue(null),
  checkAppUpdates: vi.fn().mockResolvedValue(null),
  getDeployStatus: vi.fn().mockResolvedValue({ buildingApp: false, lastError: null }),
  getBrowserLeftovers: vi.fn().mockResolvedValue(null),
}));
vi.mock('../../ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ipc')>()),
  ...ipc,
}));

const workspaceIpc = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  listHostProfiles: vi.fn().mockResolvedValue({ profiles: [] }),
}));
vi.mock('../workspaceIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspaceIpc')>()),
  ...workspaceIpc,
}));

const previews = vi.hoisted(() => {
  const started: Array<{
    agentId: string;
    engine: string;
    voice: string;
    play: () => void;
    end: (error?: Error) => void;
    stop: ReturnType<typeof vi.fn>;
  }> = [];
  return {
    started,
    playVoicePreview: vi.fn((agentId: string, engine: string, voice: string, onPlaying: () => void) => {
      let settle: (error?: Error) => void = () => undefined;
      const done = new Promise<void>((resolve, reject) => {
        settle = (error) => (error ? reject(error) : resolve());
      });
      const stop = vi.fn(() => settle());
      started.push({ agentId, engine, voice, play: onPlaying, end: settle, stop });
      return { done, stop };
    }),
  };
});
vi.mock('../../voice/preview', () => ({ playVoicePreview: previews.playVoicePreview }));

import SettingsView from '../SettingsView.svelte';
import { settingsFocus } from '../settingsFocus.svelte';
import AgentVoiceTab from './AgentVoiceTab.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const ALPHA: AgentConfig = { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null };
const BETA: AgentConfig = { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null };

function wireStatus(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    selected: 'auto',
    mode: 'gpt-live',
    available: true,
    reason: null,
    model: 'live-model-one',
    voice: 'cedar',
    greeting: true,
    engines: {
      'gpt-live': {
        available: true,
        reason: null,
        source: 'ChatGPT subscription',
        model: 'live-model-one',
        voice: 'cedar',
        auth: 'auto',
        credentials: { subscription: true, api_key: false },
      },
      'grok-live': {
        available: false,
        reason: 'no xAI sign-in or API key',
        source: null,
        model: 'voice-model-two',
        voice: 'ara',
        auth: 'auto',
        credentials: { subscription: false, api_key: false },
      },
      'gemini-live': {
        available: false,
        reason: 'no Gemini API key',
        source: null,
        model: 'live-model-three',
        voice: 'Kore',
        auth: 'api_key',
        credentials: { subscription: false, api_key: false },
      },
    },
    ...overrides,
  };
}

let target: HTMLElement;
let mounted: Array<Record<string, unknown>> = [];
const onOpenSection = vi.fn();

async function settle() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await tick();
  }
  flushSync();
}

async function show(agent: AgentConfig = ALPHA) {
  const props = $state({ agent, onOpenSection });
  mounted.push(mount(AgentVoiceTab, { target, props }));
  await settle();
  return props;
}

function rowOf(label: string): HTMLElement {
  const row = [...target.querySelectorAll<HTMLElement>('[data-setting-row]')].find(
    (card) => card.querySelector('.font-medium')?.textContent?.trim() === label,
  );
  if (!row) throw new Error(`no row labelled ${label}`);
  return row;
}

function button(scope: HTMLElement, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

function defaults(): HTMLElement {
  return target.querySelector<HTMLElement>('[data-voice-default]')!;
}

function panel(): HTMLElement {
  return target.querySelector<HTMLElement>('[role="tabpanel"]')!;
}

async function openTab(engine: string) {
  target.querySelector<HTMLButtonElement>(`[data-voice-tab="${engine}"]`)!.click();
  await settle();
}

function previewButton(scope: HTMLElement): HTMLButtonElement {
  return scope.querySelector<HTMLButtonElement>('[data-voice-preview]')!;
}

function pickVoice(select: HTMLSelectElement, voice: string) {
  select.value = voice;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
  transport.invokeCommand.mockReset();
  onOpenSection.mockReset();
  previews.started.length = 0;
  previews.playVoicePreview.mockClear();
  workspaceIpc.getWorkspace.mockResolvedValue({
    hosts: [{ id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', isLocal: true }],
    agents: [ALPHA, BETA],
    projects: [],
  });
  vi.stubGlobal('RTCPeerConnection', class {});
});

afterEach(async () => {
  settingsFocus.takeAgent();
  while (mounted.length > 0) await unmount(mounted.pop()!);
  target.remove();
  vi.unstubAllGlobals();
});

describe('AgentVoiceTab', () => {
  it('shows the active default engine and renders the voice picker once (not duplicated)', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    await show();

    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
      action: 'status',
      agentId: 'agent-alpha',
      body: null,
    });
    expect(defaults().textContent).toContain('The next call in Iris runs on GPT-Live, on ChatGPT subscription.');
    expect(defaults().querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('Automatic');
    // Voice picker is rendered ONLY once (inside the engine panel, not duplicated in the default card).
    expect(defaults().querySelector('select')).toBeNull();
    expect(target.querySelectorAll('select')).toHaveLength(1);

    const tabs = [...target.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs.map((t) => t.dataset.voiceTab)).toEqual(['gpt-live', 'grok-live', 'gemini-live']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].querySelector('[data-voice-default-mark]')).not.toBeNull();
    expect(panel().dataset.voicePanel).toBe('gpt-live');

    const gpt = rowOf('GPT-Live');
    expect(gpt.textContent).toContain('Ready on ChatGPT subscription.');
    expect(gpt.textContent).toContain('ChatGPT sign-in held, API key not held.');
    expect(gpt.textContent).toContain('is not documented by OpenAI and may change');
    expect(rowOf('Voice').textContent).toContain('Model: Live Model One.');
    expect(gpt.querySelector('[data-voice-model="gpt-live"]')?.textContent?.trim()).toBe('Live Model One');
    expect(rowOf('Voice').querySelector('select')?.value).toBe('cedar');
    expect(() => rowOf('Grok Voice')).toThrow();
  });

  it('offers the Live models Google lists for Gemini, with the Hermes default stored as no choice', async () => {
    const gemini = (model: string) => {
      const status = wireStatus();
      Object.assign(status.engines['gemini-live'], { available: true, source: 'Gemini API key', model });
      return status;
    };
    let model = 'gemini-3.8-live';
    transport.invokeCommand.mockImplementation(async (_cmd: string, args: { action: string; body: { value: string } }) => {
      if (args.action === 'gemini-models') {
        return {
          ok: true,
          default: 'gemini-3.8-live',
          models: [{ id: 'gemini-3.8-live', label: 'Gemini 3.8 Live' }, { id: 'gemini-3.9-live', label: 'Gemini 3.9 Live' }],
        };
      }
      if (args.action === 'configure') model = args.body.value || 'gemini-3.8-live';
      return gemini(model);
    });
    await show({ ...ALPHA, id: 'agent-gemini', hostId: 'host-gemini' });
    expect(transport.invokeCommand).not.toHaveBeenCalledWith('voice_live', expect.objectContaining({ action: 'gemini-models' }));
    await openTab('gemini-live');

    const select = () => rowOf('Model').querySelector('select')!;
    expect([...select().options].map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Hermes default (Gemini 3.8 Live)'],
      ['gemini-3.9-live', 'Gemini 3.9 Live'],
    ]);
    expect(select().value).toBe('');
    for (const value of ['gemini-3.9-live', '']) {
      pickVoice(select(), value);
      await settle();
      expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
        action: 'configure', agentId: 'agent-gemini', body: { key: 'voice.gemini_live.model', value },
      });
      expect(select().value).toBe(value);
    }
    // The user's own choice is no news.
    expect(panel().querySelector('[data-voice-model-note]')).toBeNull();
  });

  it('offers no model choice when the gateway cannot list them, and uses the sign-in voices for any GPT-Live version', async () => {
    const status = wireStatus();
    Object.assign(status.engines['gemini-live'], { available: true });
    status.engines['gpt-live'].model = 'gpt-live-1.2-codex';
    transport.invokeCommand.mockImplementation(async (_cmd: string, args: { action: string }) => {
      if (args.action === 'gemini-models') throw new Error('HTTP 404');
      return status;
    });
    await show();
    expect([...panel().querySelector('select')!.options].map((o) => o.value)).toContain('juniper');
    await openTab('gemini-live');
    expect(() => rowOf('Model')).toThrow();
  });

  it('says once that an engine has a new voice model', async () => {
    localStorage.clear();
    const status = wireStatus();
    const answer = (model: string) => {
      status.engines['gpt-live'].model = model;
      transport.invokeCommand.mockResolvedValue(structuredClone(status));
    };
    const agent = { ...ALPHA, id: 'agent-news', hostId: 'host-news' };
    answer('gpt-live-1.1');
    await show(agent);
    expect(target.querySelector('[data-voice-model-note]')).toBeNull();
    answer('gpt-live-1.2');
    await unmount(mounted.pop()!);
    await show(agent);
    const note = panel().querySelector<HTMLElement>('[data-voice-model-note="gpt-live"]')!;
    expect(note.textContent).toContain('GPT Live now uses 1.2');
    button(note, 'Dismiss').click();
    await settle();
    expect(target.querySelector('[data-voice-model-note]')).toBeNull();
  });

  it('opens one engine at a time without changing the default, with its reason and setup links', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    await show();

    await openTab('grok-live');
    expect(panel().dataset.voicePanel).toBe('grok-live');
    expect(() => rowOf('GPT-Live')).toThrow();
    const grok = rowOf('Grok Voice');
    expect(grok.querySelector('[data-voice-engine="grok-live"]')?.textContent?.trim()).toBe('Not ready');
    expect(grok.textContent).toContain('Not ready: no xAI sign-in or API key.');
    expect(grok.textContent).toContain("uses the plan's allowance");
    button(grok, 'Sign in to xAI').click();
    button(grok, 'Add xAI API key').click();
    expect(onOpenSection.mock.calls).toEqual([['models-providers'], ['models-providers']]);
    expect(transport.invokeCommand.mock.calls.every(([, args]) => args.action === 'status')).toBe(true);
    expect(defaults().querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('Automatic');

    await openTab('gemini-live');
    const gemini = rowOf('Gemini Live');
    expect(gemini.textContent).toContain('Not ready: no Gemini API key.');
    expect(gemini.textContent).toContain('Needs a Gemini API key');
    expect(gemini.textContent).not.toContain('Iris cannot place a call on this engine yet');
    expect([...gemini.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Add Google API key']);
    expect(() => rowOf('Credential')).toThrow();

    target.querySelector('[role="tablist"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await settle();
    expect(panel().dataset.voicePanel).toBe('gpt-live');
    expect([...rowOf('GPT-Live').querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Add OpenAI API key']);
  });

  it('shows the model and voice of an engine whose voice cannot be chosen here', async () => {
    const status = wireStatus();
    Object.assign(status.engines, {
      'elevenlabs-live': {
        available: true,
        reason: null,
        source: 'ElevenLabs API key',
        model: 'realtime-model-four',
        voice: 'brian',
        auth: 'api_key',
        credentials: { subscription: false, api_key: true },
      },
    });
    transport.invokeCommand.mockResolvedValue(status);
    await show();

    expect(rowOf('GPT-Live').textContent).not.toContain('voice: cedar');
    await openTab('elevenlabs-live');
    const row = rowOf('ElevenLabs');
    expect(row.textContent).toContain('Ready on ElevenLabs API key. API key held. Model: Realtime Model Four, voice: brian.');
    expect(row.textContent).toContain('Iris cannot place a call on this engine yet');
    expect(() => rowOf('Voice')).toThrow();
  });

  it('shows no model and no placeholder when the gateway reports none', async () => {
    const status = wireStatus();
    status.engines['gpt-live'].model = '';
    transport.invokeCommand.mockResolvedValue(status);
    await show();

    const gpt = rowOf('GPT-Live');
    expect(gpt.querySelector('[data-voice-model]')).toBeNull();
    expect(rowOf('Voice').textContent).not.toContain('Model:');
    expect(target.textContent).not.toContain('not reported');
  });

  it('writes choices per agent, reads the status again and tells the chat', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    const props = await show(ALPHA);
    const heard = vi.fn();
    window.addEventListener('iris-voice-settings-changed', heard);

    const stored = wireStatus({ selected: 'gpt-live' });
    Object.assign(stored.engines['gpt-live'], { auth: 'api_key', source: null, available: false, reason: 'no OpenAI API key' });
    transport.invokeCommand.mockReset();
    transport.invokeCommand.mockImplementation(async (_command: string, args: { action: string }) =>
      args.action === 'configure' ? { ok: true } : stored,
    );
    button(rowOf('Credential'), 'API key').click();
    await settle();

    expect(transport.invokeCommand.mock.calls.map(([, args]) => args)).toEqual([
      { action: 'configure', agentId: 'agent-alpha', body: { key: 'voice.gpt_live.auth', value: 'api_key' } },
      { action: 'status', agentId: 'agent-alpha', body: null },
    ]);
    expect(rowOf('Credential').querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('API key');
    expect(rowOf('GPT-Live').textContent).toContain('Not ready: no OpenAI API key.');
    expect(defaults().textContent).toContain('No engine Iris can call is ready');
    expect(heard).toHaveBeenCalledTimes(1);
    expect((heard.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
      agentId: 'agent-alpha',
      key: 'voice.gpt_live.auth',
      status: { selected: 'gpt-live' },
    });

    await openTab('grok-live');
    pickVoice(rowOf('Voice').querySelector('select')!, 'eve');
    await settle();
    // A configure write leaves the open engine tab where the user put it.
    expect(target.querySelector('[data-voice-tab="grok-live"]')?.getAttribute('aria-selected')).toBe('true');
    button(defaults(), 'Grok Voice').click();
    await settle();
    expect(target.querySelector('[data-voice-tab="grok-live"]')?.getAttribute('aria-selected')).toBe('true');
    const alphaWrites = transport.invokeCommand.mock.calls.map(([, args]) => args).filter((args) => args.action === 'configure');
    expect(alphaWrites.slice(1)).toEqual([
      { action: 'configure', agentId: 'agent-alpha', body: { key: 'voice.grok_live.voice', value: 'eve' } },
      { action: 'configure', agentId: 'agent-alpha', body: { key: 'voice.voice_chat_mode', value: 'grok-live' } },
    ]);

    // Switching to Beta writes to agent-beta.
    props.agent = BETA;
    await settle();
    pickVoice(rowOf('Voice').querySelector('select')!, 'marin');
    await settle();
    const betaWrites = transport.invokeCommand.mock.calls
      .map(([, args]) => args)
      .filter((args) => args.action === 'configure' && args.agentId === 'agent-beta');
    expect(betaWrites).toEqual([
      { action: 'configure', agentId: 'agent-beta', body: { key: 'voice.gpt_live.voice', value: 'marin' } },
    ]);

    window.removeEventListener('iris-voice-settings-changed', heard);
  });

  it('shows a refused write and what the gateway still holds', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    await show();
    transport.invokeCommand.mockImplementation(async (_command: string, args: { action: string }) => {
      if (args.action === 'configure') throw 'This configuration is managed and cannot be changed.';
      return wireStatus();
    });
    button(defaults(), 'Chained').click();
    await settle();

    expect(target.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not save: This configuration is managed and cannot be changed.',
    );
    expect(defaults().querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('Automatic');
  });

  it('says so when the agent gateway has no live voice', async () => {
    transport.invokeCommand.mockRejectedValue('This gateway has no live voice.');
    await show(ALPHA);

    expect(target.querySelector('[data-voice-empty]')?.textContent).toContain('The gateway of Alpha offers no live voice.');
    expect(target.querySelector('[data-voice-default]')).toBeNull();
  });

  describe('voice preview', () => {
    it('plays the shown voice, updates phases, stops on second click, and reports failures', async () => {
      transport.invokeCommand.mockResolvedValue(wireStatus());
      await show();

      const play = previewButton(rowOf('Voice'));
      expect(play.disabled).toBe(false);
      play.click();
      await settle();
      expect(previews.started[0]).toMatchObject({ agentId: 'agent-alpha', engine: 'gpt-live', voice: 'cedar' });
      expect(play.dataset.phase).toBe('loading');
      expect(play.textContent).toContain('Connecting…');

      previews.started[0].play();
      await settle();
      expect(play.dataset.phase).toBe('playing');
      expect(play.getAttribute('aria-pressed')).toBe('true');

      play.click();
      await settle();
      expect(previews.started[0].stop).toHaveBeenCalled();
      expect(play.dataset.phase).toBe('idle');

      // A preview that finishes normally returns the button to idle without an error.
      play.click();
      await settle();
      previews.started[1].play();
      await settle();
      expect(play.dataset.phase).toBe('playing');
      previews.started[1].end();
      await settle();
      expect(play.dataset.phase).toBe('idle');
      expect(target.querySelector('[data-voice-preview-error]')).toBeNull();

      // Error handling
      play.click();
      await settle();
      previews.started[2].end(new Error('The key was rejected.'));
      await settle();
      expect(target.querySelector('[data-voice-preview-error]')?.textContent?.trim()).toBe(
        'Preview failed: The key was rejected.',
      );
      expect(play.dataset.phase).toBe('idle');
    });

    it('cannot preview an engine that is not ready, and says why', async () => {
      transport.invokeCommand.mockResolvedValue(wireStatus());
      await show();
      await openTab('grok-live');

      const play = previewButton(rowOf('Voice'));
      expect(play.disabled).toBe(true);
      expect(play.title).toBe('Not ready: no xAI sign-in or API key.');
    });

    it('stops a sample when the voice, the engine tab or the agent changes', async () => {
      const ready = wireStatus();
      Object.assign(ready.engines['grok-live'], { available: true, reason: null, source: 'xAI API key' });
      transport.invokeCommand.mockImplementation(async (_command: string, args: { action: string }) =>
        args.action === 'configure' ? { ok: true } : ready,
      );
      const props = await show(ALPHA);

      previewButton(rowOf('Voice')).click();
      await settle();
      pickVoice(rowOf('Voice').querySelector('select')!, 'marin');
      await settle();
      expect(previews.started[0].stop).toHaveBeenCalled();

      previewButton(rowOf('Voice')).click();
      await settle();
      await openTab('grok-live');
      expect(previews.started[1].stop).toHaveBeenCalled();

      previewButton(rowOf('Voice')).click();
      await settle();
      props.agent = BETA;
      await settle();
      expect(previews.started[2].stop).toHaveBeenCalled();

      // Unmounting the Voice tab (e.g. closing Settings) stops a playing preview.
      previewButton(rowOf('Voice')).click();
      await settle();
      expect(previews.started[3].stop).not.toHaveBeenCalled();
      while (mounted.length > 0) await unmount(mounted.pop()!);
      flushSync();
      expect(previews.started[3].stop).toHaveBeenCalled();
    });
  });
});

describe('Voice inside the agent page', () => {
  function openAgentsSettings() {
    const props = $state({
      sectionId: 'agents',
      ui: {
        theme: 'dusk' as const,
        chatWidth: 'comfortable' as const,
        chatTextSize: 100,
        sidebarTextSize: 100,
        appTextSize: 100,
        activityDetail: 'compact' as const,
        showMessageTimestamps: true,
        showMessageUsage: true,
        density: 'comfortable' as const,
        groupBy: 'updated' as const,
        orderBy: 'updated' as const,
        orderDirection: 'desc' as const,
        projectOrder: [] as string[],
        projectOrderMode: 'recent' as const,
        smartFolders: [],
        favoriteModels: [],
        newSessionDefaults: { hostId: null, agentId: null, projectId: null, autoName: true, namingModel: null },
        showNewChatIdeas: true,
        startupAgentId: null,
        agentSettings: EMPTY_AGENT_SETTINGS,
        statusBarVisible: true,
        statusBarHiddenItems: [],
        menuTransparency: 'glass' as const,
        updateChannel: 'stable' as const,
        autoResumeAfterRestart: true,
        mutedAlerts: [],
      },
      app: { appVersion: '1.0.0', buildSha: '', buildDate: '', configPath: '/workspace/config.json' },
      config: { hosts: HOSTS, agents: [ALPHA, BETA], projects: [] },
      shortcutLabel: 'Ctrl+,',
      onSectionChange: (id: string) => (props.sectionId = id),
      onUiChange: vi.fn(),
      onClose: vi.fn(),
    });
    mounted.push(mount(SettingsView, { target, props }));
    flushSync();
    return props;
  }

  it('loads voice status only when the Voice tab opens, and stops preview when leaving the tab', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    openAgentsSettings();
    await settle();

    // Opening Agents list and opening Alpha on Models tab makes zero voice_live requests.
    expect(transport.invokeCommand).not.toHaveBeenCalledWith('voice_live', expect.anything());
    target.querySelector<HTMLButtonElement>('[data-agent-row="agent-alpha"]')!.click();
    await settle();
    expect(transport.invokeCommand).not.toHaveBeenCalledWith('voice_live', expect.anything());

    // Clicking the Voice tab loads voice status for Alpha.
    const voiceTab = [...target.querySelectorAll<HTMLButtonElement>('[data-agent-page] [role="radio"]')].find(
      (b) => b.textContent?.trim() === 'Voice',
    )!;
    voiceTab.click();
    await settle();
    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
      action: 'status',
      agentId: 'agent-alpha',
      body: null,
    });

    // Start a preview, then switch to Details -> preview stops immediately.
    previewButton(rowOf('Voice')).click();
    await settle();
    expect(previews.started).toHaveLength(1);
    const detailsTab = [...target.querySelectorAll<HTMLButtonElement>('[data-agent-page] [role="radio"]')].find(
      (b) => b.textContent?.trim() === 'Details',
    )!;
    detailsTab.click();
    await settle();
    expect(previews.started[0].stop).toHaveBeenCalledTimes(1);
  });

  it('opens a specific agent directly on its Voice tab via settingsFocus', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    settingsFocus.openAgent('agent-beta', 'voice');
    openAgentsSettings();
    await settle();

    expect(target.querySelector('h1')?.textContent?.trim()).toBe('Beta');
    expect(target.querySelector('[data-voice-agent="agent-beta"]')).not.toBeNull();
    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
      action: 'status',
      agentId: 'agent-beta',
      body: null,
    });
  });
});
