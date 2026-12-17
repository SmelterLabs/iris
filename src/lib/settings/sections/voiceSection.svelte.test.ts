// @vitest-environment jsdom
/**
 * Settings → Voice, mounted over an invented roster and a scripted gateway: the rows of a
 * status, an engine that is not ready, a choice that is written and read again, and a host
 * without live voice.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, HostConfig } from '../../types';

const transport = vi.hoisted(() => ({ invokeCommand: vi.fn() }));
vi.mock('../../transport', () => transport);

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
  const row = [...target.querySelectorAll<HTMLElement>('.iris-card')].find(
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

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
  transport.invokeCommand.mockReset();
  onOpenSection.mockReset();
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
  it('lists each engine of the status with its readiness, credential, model and voice', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    await show();

    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', { action: 'status', agentId: 'agent-alpha', body: null });
    const gpt = rowOf('GPT-Live');
    expect(gpt.textContent).toContain('Ready on ChatGPT subscription.');
    expect(gpt.textContent).toContain('ChatGPT sign-in held, API key not held.');
    expect(gpt.textContent).toContain('is not documented by OpenAI and may change');
    expect(rowOf('GPT-Live voice').textContent).toContain('Model: live-model-one.');
    expect(rowOf('GPT-Live voice').querySelector('select')?.value).toBe('cedar');
    expect(rowOf('Grok Voice').textContent).toContain("uses the plan's allowance");
    expect(rowOf('Engine').textContent).toContain('The next call in Iris runs on GPT-Live, on ChatGPT subscription.');
    expect(rowOf('Engine').querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('Automatic');
    // One agent: nothing to choose between.
    expect(target.querySelector('#voice-agent')).toBeNull();
  });

  it('gives the gateway\'s reason for an engine that is not ready and links to where it is set up', async () => {
    transport.invokeCommand.mockResolvedValue(wireStatus());
    await show();

    const grok = rowOf('Grok Voice');
    expect(grok.querySelector('[data-voice-engine="grok-live"]')?.textContent?.trim()).toBe('Not ready');
    expect(grok.textContent).toContain('Not ready: no xAI sign-in or API key.');
    button(grok, 'Sign in to xAI').click();
    button(grok, 'Add xAI API key').click();
    expect(onOpenSection.mock.calls).toEqual([['models-providers'], ['models-providers']]);

    const gemini = rowOf('Gemini Live');
    expect(gemini.textContent).toContain('Not ready: no Gemini API key.');
    expect(gemini.textContent).toContain('Needs a Gemini API key');
    expect(gemini.textContent).not.toContain('Iris cannot place a call on this engine yet');
    expect([...gemini.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Add Google API key']);
    // No sign-in runs Gemini Live, so there is no credential to prefer.
    expect(() => rowOf('Gemini Live credential')).toThrow();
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

    const row = rowOf('ElevenLabs');
    expect(row.textContent).toContain('Ready on ElevenLabs API key. API key held. Model: realtime-model-four, voice: brian.');
    expect(row.textContent).toContain('Iris cannot place a call on this engine yet');
    expect(() => rowOf('ElevenLabs voice')).toThrow();
    expect(rowOf('GPT-Live').textContent).not.toContain('voice: cedar');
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
    button(rowOf('GPT-Live credential'), 'API key').click();
    await settle();

    expect(transport.invokeCommand.mock.calls.map(([, args]) => args)).toEqual([
      { action: 'configure', agentId: 'agent-alpha', body: { key: 'voice.gpt_live.auth', value: 'api_key' } },
      { action: 'status', agentId: 'agent-alpha', body: null },
    ]);
    expect(rowOf('GPT-Live credential').querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('API key');
    expect(rowOf('GPT-Live').textContent).toContain('Not ready: no OpenAI API key.');
    expect(rowOf('Engine').textContent).toContain('No engine Iris can call is ready');
    expect(heard).toHaveBeenCalledTimes(1);
    expect((heard.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
      agentId: 'agent-alpha',
      key: 'voice.gpt_live.auth',
      status: { selected: 'gpt-live' },
    });

    const voice = rowOf('Grok Voice voice').querySelector('select')!;
    voice.value = 'eve';
    voice.dispatchEvent(new Event('change', { bubbles: true }));
    button(rowOf('Engine'), 'Grok Voice').click();
    await settle();
    const writes = transport.invokeCommand.mock.calls.map(([, args]) => args).filter((args) => args.action === 'configure');
    expect(writes.slice(1).map((args) => args.body)).toEqual([
      { key: 'voice.grok_live.voice', value: 'eve' },
      { key: 'voice.voice_chat_mode', value: 'grok-live' },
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
    button(rowOf('Engine'), 'Chained').click();
    await settle();

    expect(target.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not save: This configuration is managed and cannot be changed.',
    );
    expect(rowOf('Engine').querySelector('[aria-checked="true"]')?.textContent?.trim()).toBe('Automatic');
  });

  it('says so when the agent\'s host has no live voice, and asks each chosen agent\'s gateway', async () => {
    transport.invokeCommand.mockImplementation(async (_command: string, args: { agentId: string }) => {
      if (args.agentId === 'agent-alpha') throw 'This gateway has no live voice. Update Hermes on the host.';
      return wireStatus();
    });
    await show([ALPHA, BETA]);

    expect(target.querySelector('[data-voice-empty]')?.textContent).toContain('The gateway of Alpha offers no live voice.');
    expect(target.querySelector('[role="radiogroup"]')).toBeNull();

    const picker = target.querySelector<HTMLSelectElement>('#voice-agent')!;
    expect([...picker.options].map((o) => o.textContent?.trim())).toEqual(['Alpha · Local Host', 'Beta · Local Host']);
    picker.value = 'agent-beta';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(target.querySelector('[data-voice-agent="agent-beta"]')).not.toBeNull();
    expect(rowOf('GPT-Live').textContent).toContain('Ready on ChatGPT subscription.');
  });
});
