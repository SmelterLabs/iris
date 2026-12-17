// @vitest-environment jsdom
/**
 * The composer's voice button: what it offers while no call runs, why it is disabled when the
 * host has no credential, and what replaces it during a call.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceCall, type VoiceCallHost } from '../voice/call.svelte';
import VoiceControl from './VoiceControl.svelte';

const host: VoiceCallHost = {
  agentId: 'agent-alpha',
  seedHistory: async () => [],
  submit: async () => {},
  steer: async () => {},
  stop: async () => {},
};

let mounted: ReturnType<typeof mount> | null = null;

function show(props: { call: VoiceCall; unavailable?: string | null; credential?: string | null; onStart?: () => void }) {
  mounted = mount(VoiceControl, { target: document.body, props: { onStart: () => {}, ...props } });
  flushSync();
}

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

const startButton = () => document.querySelector<HTMLButtonElement>('[data-voice-start]');

describe('VoiceControl', () => {
  it('offers a call and names the credential it would run on', () => {
    const onStart = vi.fn();
    show({ call: new VoiceCall(host), credential: 'ChatGPT subscription', onStart });
    expect(startButton()?.title).toBe('Talk to this chat with GPT-Live on your ChatGPT subscription');
    startButton()?.click();
    expect(onStart).toHaveBeenCalledOnce();
  });

  it('is disabled with the reason when the host has no credential', () => {
    show({ call: new VoiceCall(host), unavailable: 'GPT-Live is not set up on this host: no OpenAI credential.' });
    expect(startButton()?.disabled).toBe(true);
    expect(startButton()?.title).toBe('GPT-Live is not set up on this host: no OpenAI credential.');
  });

  it('shows the state of a call with mute and hang-up in place of the button', () => {
    const call = new VoiceCall(host);
    call.status = 'working';
    show({ call });
    expect(startButton()).toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Hermes is working');
    const labels = [...document.querySelectorAll('button')].map((button) => button.textContent?.trim());
    expect(labels).toEqual(['Mute', 'End call']);
  });

  it('says Muted while the microphone is off', () => {
    const call = new VoiceCall(host);
    call.status = 'listening';
    call.muted = true;
    show({ call });
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Muted');
    expect(document.querySelector('button[aria-pressed="true"]')?.textContent?.trim()).toBe('Unmute');
  });
});
