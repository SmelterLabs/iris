// @vitest-environment jsdom
/**
 * Settings → Voice, mounted over an invented roster and a scripted gateway: the agent pills, the
 * active default, one engine tab at a time, a choice that is written and read again, a host
 * without live voice, and the voice preview's states and teardown.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, HostConfig } from '../../types';

const transport = vi.hoisted(() => ({ invokeCommand: vi.fn() }));
vi.mock('../../transport', () => transport);

/** Each preview the section starts: its arguments, and the hooks the test drives it with. */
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

import VoiceSection from './VoiceSection.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const ALPHA: AgentConfig = { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null };
const BETA: AgentConfig = { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null };

/** The gateway's status answer, as it is on the wire. */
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
let section: Record<string, unknown> | null = null;
const onOpenSection = vi.fn();

async function show(agents: AgentConfig[] = [ALPHA]) {
  section = mount(VoiceSection, { target, props: { config: { hosts: HOSTS, agents }, onOpenSection } });
  await settle();
}

async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  flushSync();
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
  // GPT-Live is offered only where the webview has WebRTC.
  vi.stubGlobal('RTCPeerConnection', class {});
});

afterEach(() => {
  if (section) void unmount(section);
  section = null;
  target.remove();
  vi.unstubAllGlobals();
});

describe('Settings → Voice', () => {
  it('shows the agent as a pill, the active default and the default engine\'s tab', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    await show();

    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', { action: 'status', agentId: 'agent-alpha', body: null });
    const pill = target.querySelector<HTMLButtonElement>('[data-voice-agent-pill="agent-alpha"]')!;
    expect(pill.getAttribute('aria-checked')).toBe('true');
    expect(pill.textContent).toContain('Alpha');
    expect(target.querySelector('select#voice-agent')).toBeNull();

    expect(defaults().textContent).toContain('The next call in Iris runs on GPT-Live, on ChatGPT subscription.');
    expect(defaults().querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('Automatic');
    expect(defaults().querySelector<HTMLSelectElement>('#voice-default-name')?.value).toBe('cedar');
    expect(defaults().textContent).toContain('GPT-Live (chosen by Automatic)');

    // Tabs: one per engine; the default's is open and marked.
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
    // The model is shown at a glance beside the engine's state, not only in the helper text.
    expect(gpt.querySelector('[data-voice-model="gpt-live"]')?.textContent?.trim()).toBe('Live Model One');
    expect(rowOf('Voice').querySelector('select')?.value).toBe('cedar');
    // Only the open tab's panel is drawn.
    expect(() => rowOf('Grok Voice')).toThrow();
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
    // Looking at a tab writes nothing.
    expect(transport.invokeCommand.mock.calls.every(([, args]) => args.action === 'status')).toBe(true);
    expect(defaults().querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('Automatic');

    await openTab('gemini-live');
    const gemini = rowOf('Gemini Live');
    expect(gemini.textContent).toContain('Not ready: no Gemini API key.');
    expect(gemini.textContent).toContain('Needs a Gemini API key');
    expect(gemini.textContent).not.toContain('Iris cannot place a call on this engine yet');
    expect([...gemini.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Add Google API key']);
    // No sign-in runs Gemini Live, so there is no credential to prefer.
    expect(() => rowOf('Credential')).toThrow();

    // Arrow keys move between the tabs.
    target.querySelector('[role="tablist"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await settle();
    expect(panel().dataset.voicePanel).toBe('gpt-live');
    // A held sign-in is not offered again.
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

  it('writes a choice to the profile, reads the status again and tells the chat', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    await show();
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
    expect(defaults().textContent).not.toContain('chosen by Automatic');
    expect(heard).toHaveBeenCalledTimes(1);
    expect((heard.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
      agentId: 'agent-alpha',
      key: 'voice.gpt_live.auth',
      status: { selected: 'gpt-live' },
    });

    await openTab('grok-live');
    pickVoice(rowOf('Voice').querySelector('select')!, 'eve');
    await settle();
    pickVoice(defaults().querySelector<HTMLSelectElement>('#voice-default-name')!, 'marin');
    await settle();
    button(defaults(), 'Grok Voice').click();
    await settle();
    const writes = transport.invokeCommand.mock.calls.map(([, args]) => args).filter((args) => args.action === 'configure');
    expect(writes.slice(1).map((args) => args.body)).toEqual([
      { key: 'voice.grok_live.voice', value: 'eve' },
      { key: 'voice.gpt_live.voice', value: 'marin' },
      { key: 'voice.voice_chat_mode', value: 'grok-live' },
    ]);
    // A write never moves the open tab.
    expect(panel().dataset.voicePanel).toBe('grok-live');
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

  it('says so when the agent\'s host has no live voice, and asks each chosen agent\'s gateway', async () => {
    transport.invokeCommand.mockImplementation(async (_command: string, args: { agentId: string }) => {
      if (args.agentId === 'agent-alpha') throw 'This gateway has no live voice. Update Hermes on the host.';
      return wireStatus();
    });
    await show([ALPHA, BETA]);

    expect(target.querySelector('[data-voice-empty]')?.textContent).toContain('The gateway of Alpha offers no live voice.');
    expect(target.querySelector('[data-voice-default]')).toBeNull();

    const pills = [...target.querySelectorAll<HTMLButtonElement>('[data-voice-agent-pill]')];
    expect(pills.map((p) => p.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['Alpha · Local Host', 'Beta · Local Host']);
    pills[1].click();
    await settle();
    expect(pills[1].getAttribute('aria-checked')).toBe('true');
    expect(target.querySelector('[data-voice-agent="agent-beta"]')).not.toBeNull();
    expect(rowOf('GPT-Live').textContent).toContain('Ready on ChatGPT subscription.');
  });

  describe('voice preview', () => {
    it('plays the shown voice, says when it is connecting and playing, and the same button stops it', async () => {
      transport.invokeCommand.mockResolvedValue(wireStatus());
      await show();

      const play = previewButton(rowOf('Voice'));
      expect(play.disabled).toBe(false);
      expect(play.textContent?.trim()).toBe('Preview');
      play.click();
      await settle();
      expect(previews.started.map(({ agentId, engine, voice }) => ({ agentId, engine, voice }))).toEqual([
        { agentId: 'agent-alpha', engine: 'gpt-live', voice: 'cedar' },
      ]);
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
      expect(previews.started).toHaveLength(1);
    });

    it('returns to idle when the sample ends, and shows why one could not play', async () => {
      transport.invokeCommand.mockResolvedValue(wireStatus());
      await show();

      previewButton(defaults()).click();
      await settle();
      previews.started[0].play();
      previews.started[0].end();
      await settle();
      expect(previewButton(defaults()).dataset.phase).toBe('idle');

      previewButton(rowOf('Voice')).click();
      await settle();
      previews.started[1].end(new Error('The key was rejected.'));
      await settle();
      expect(target.querySelector('[data-voice-preview-error]')?.textContent?.trim()).toBe('Preview failed: The key was rejected.');
      expect(previewButton(rowOf('Voice')).dataset.phase).toBe('idle');
    });

    it('cannot preview an engine that is not ready, and says why', async () => {
      transport.invokeCommand.mockResolvedValue(wireStatus());
      await show();
      await openTab('grok-live');

      const play = previewButton(rowOf('Voice'));
      expect(play.disabled).toBe(true);
      expect(play.title).toBe('Not ready: no xAI sign-in or API key.');
    });

    it('stops a sample when the voice, the tab or the agent changes, and when Settings closes', async () => {
      const ready = wireStatus();
      Object.assign(ready.engines['grok-live'], { available: true, reason: null, source: 'xAI API key' });
      transport.invokeCommand.mockImplementation(async (_command: string, args: { action: string }) =>
        args.action === 'configure' ? { ok: true } : ready,
      );
      await show([ALPHA, BETA]);

      // A new voice.
      previewButton(rowOf('Voice')).click();
      await settle();
      pickVoice(rowOf('Voice').querySelector('select')!, 'marin');
      await settle();
      expect(previews.started[0].stop).toHaveBeenCalled();

      // Another engine's tab.
      previewButton(rowOf('Voice')).click();
      await settle();
      await openTab('grok-live');
      expect(previews.started[1].stop).toHaveBeenCalled();

      // Another engine's preview replaces the one playing.
      previewButton(defaults()).click();
      await settle();
      previewButton(rowOf('Voice')).click();
      await settle();
      expect(previews.started[2]).toMatchObject({ engine: 'gpt-live' });
      expect(previews.started[2].stop).toHaveBeenCalled();
      expect(previews.started[3]).toMatchObject({ engine: 'grok-live', voice: 'ara' });

      // Another agent.
      target.querySelector<HTMLButtonElement>('[data-voice-agent-pill="agent-beta"]')!.click();
      await settle();
      expect(previews.started[3].stop).toHaveBeenCalled();

      // Settings closes.
      previewButton(rowOf('Voice')).click();
      await settle();
      void unmount(section!);
      section = null;
      expect(previews.started[4].stop).toHaveBeenCalled();
    });
  });
});
