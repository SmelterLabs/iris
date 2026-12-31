// @vitest-environment jsdom
/**
 * The composer's voice button: what it offers while no call runs, the engines it lets the user
 * choose from, why it is disabled when the host has no credential, and what replaces it during
 * a call.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeContextMenu } from '../contextMenu.svelte';
import { VoiceCall, type VoiceCallHost } from '../voice/call.svelte';
import { engineChoices, type CallEngine } from '../voice/engines';
import { parseVoiceLiveStatus } from '../voice/types';
import VoiceControl from './VoiceControl.svelte';

const host: VoiceCallHost = {
  agentId: 'agent-alpha',
  chat: () => 'agent-alpha:session-1',
  seedHistory: async () => [],
  submit: async () => {},
  steer: async () => {},
  stop: async () => {},
};

const GPT = {
  available: true,
  reason: null,
  source: 'ChatGPT subscription',
  auth: 'auto',
  credentials: { subscription: true, api_key: false },
};
const GROK = {
  available: true,
  reason: null,
  source: 'SuperGrok sign-in',
  auth: 'auto',
  credentials: { subscription: true, api_key: false },
};
const NO_GROK = {
  available: false,
  reason: 'Sign in with your xAI account or add an xAI API key',
  source: null,
  auth: 'auto',
  credentials: { subscription: false, api_key: false },
};

const GEMINI = {
  available: true,
  reason: null,
  source: 'Gemini API key',
  auth: 'api_key',
  credentials: { subscription: false, api_key: true },
};
const NO_GEMINI = {
  available: false,
  reason: 'no Gemini API key (set GEMINI_API_KEY, GOOGLE_API_KEY, or voice.gemini_live.api_key)',
  source: null,
  auth: 'api_key',
  credentials: { subscription: false, api_key: false },
};

/** What the button is given for a gateway reporting `engines`, set to call on `mode`. */
function engines(reported: Record<string, unknown>, mode = 'gpt-live') {
  return engineChoices(parseVoiceLiveStatus({ ok: true, mode, engines: reported }));
}

let mounted: ReturnType<typeof mount> | null = null;

function show(props: {
  call: VoiceCall;
  engines?: ReturnType<typeof engines>;
  onStart?: (engine: CallEngine) => void;
}) {
  mounted = mount(VoiceControl, {
    target: document.body,
    props: { engines: engines({ 'gpt-live': GPT }), onStart: () => {}, ...props },
  });
  flushSync();
}

// The test page has no WebRTC of its own; these tests stand for a webview that has it.
beforeEach(() => vi.stubGlobal('RTCPeerConnection', class {}));

afterEach(() => {
  vi.unstubAllGlobals();
  closeContextMenu();
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

const startButton = () => document.querySelector<HTMLButtonElement>('[data-voice-start]');
const menuRows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-context-menu] [role="menuitem"]')];

function rightClick() {
  startButton()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  flushSync();
}

function press(row: HTMLButtonElement | undefined) {
  row?.click();
  flushSync();
}

describe('VoiceControl', () => {
  it('starts a call at once when one engine is ready, and names its credential', () => {
    const onStart = vi.fn();
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': GPT, 'grok-live': NO_GROK }), onStart });
    expect(startButton()?.title).toBe('Talk to this chat with GPT-Live on your ChatGPT subscription');
    press(startButton() ?? undefined);
    expect(onStart).toHaveBeenCalledExactlyOnceWith('gpt-live');
    expect(menuRows()).toEqual([]);
  });

  it('is disabled with the reason when the host has no credential', () => {
    show({
      call: new VoiceCall(host),
      engines: engines({ 'gpt-live': { ...NO_GROK, reason: 'no OpenAI credential' } }),
    });
    expect(startButton()?.disabled).toBe(true);
    expect(startButton()?.title).toBe('GPT-Live is not set up on this host: no OpenAI credential.');
  });

  it('starts on the engine set in Settings when several are ready, without asking', () => {
    const onStart = vi.fn();
    const both = { 'gpt-live': GPT, 'grok-live': GROK };
    show({ call: new VoiceCall(host), engines: engines(both, 'grok-live'), onStart });
    expect(startButton()?.title).toBe(
      "Talk to this chat with Grok Voice on your SuperGrok sign-in, using your plan's allowance. Right-click for other engines",
    );
    press(startButton() ?? undefined);
    expect(onStart).toHaveBeenCalledExactlyOnceWith('grok-live');
    expect(menuRows()).toEqual([]);
  });

  it('lists the ready engines on a right-click, and starts the call on the one chosen', () => {
    const onStart = vi.fn();
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': GPT, 'grok-live': GROK }), onStart });
    rightClick();
    expect(onStart).not.toHaveBeenCalled();
    expect(menuRows().map((row) => row.textContent?.trim())).toEqual([
      'GPT-Live · ChatGPT subscription',
      'Grok Voice · SuperGrok sign-in',
    ]);
    press(menuRows()[1]);
    expect(onStart).toHaveBeenCalledExactlyOnceWith('grok-live');
  });

  it('shows an engine that is not set up greyed out, with the reason of the host', () => {
    const onStart = vi.fn();
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': GPT, 'grok-live': NO_GROK }), onStart });
    startButton()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSync();
    const [gpt, grok] = menuRows();
    expect(gpt.getAttribute('aria-disabled')).toBeNull();
    expect(grok.getAttribute('aria-disabled')).toBe('true');
    expect(grok.textContent).toContain('Grok Voice · Sign in with your xAI account or add an xAI API key');
    press(grok);
    expect(onStart).not.toHaveBeenCalled();
  });

  it('shows Gemini Live without a key greyed out with the reason, and starts the ready engine at once', () => {
    const onStart = vi.fn();
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': GPT, 'gemini-live': NO_GEMINI }), onStart });
    startButton()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSync();
    const [gpt, gemini] = menuRows();
    expect(gpt.getAttribute('aria-disabled')).toBeNull();
    expect(gemini.getAttribute('aria-disabled')).toBe('true');
    expect(gemini.textContent).toContain(`Gemini Live · ${NO_GEMINI.reason}`);
    press(gemini);
    expect(onStart).not.toHaveBeenCalled();
    closeContextMenu();
    flushSync();
    press(startButton() ?? undefined);
    expect(onStart).toHaveBeenCalledExactlyOnceWith('gpt-live');
  });

  it('offers Gemini Live on its API key beside the other engines', () => {
    const onStart = vi.fn();
    show({
      call: new VoiceCall(host),
      engines: engines({ 'gpt-live': GPT, 'grok-live': GROK, 'gemini-live': GEMINI }),
      onStart,
    });
    rightClick();
    expect(menuRows().map((row) => row.textContent?.trim())).toEqual([
      'GPT-Live · ChatGPT subscription',
      'Grok Voice · SuperGrok sign-in',
      'Gemini Live · Gemini API key',
    ]);
    press(menuRows()[2]);
    expect(onStart).toHaveBeenCalledExactlyOnceWith('gemini-live');
  });

  it('lists the engines with their reasons on a right-click when none is set up', () => {
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': NO_GROK, 'grok-live': NO_GROK }) });
    expect(startButton()?.disabled).toBe(true);
    startButton()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSync();
    expect(menuRows().map((row) => row.getAttribute('aria-disabled'))).toEqual(['true', 'true']);
  });

  it('says what the webview lacks when it has no WebRTC, and still calls on Grok Voice', () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    const reason = "GPT-Live needs WebRTC, which this system's webview does not have";
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': GPT }) });
    expect(startButton()?.disabled).toBe(true);
    expect(startButton()?.title).toBe(`${reason}.`);
    if (mounted) unmount(mounted);

    const onStart = vi.fn();
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': GPT, 'grok-live': GROK }), onStart });
    startButton()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSync();
    const [gpt, grok] = menuRows();
    expect(gpt.getAttribute('aria-disabled')).toBe('true');
    expect(gpt.textContent).toContain('GPT-Live · needs WebRTC');
    expect(gpt.title).toBe(reason);
    expect(grok.getAttribute('aria-disabled')).toBeNull();
    closeContextMenu();
    press(startButton() ?? undefined);
    expect(onStart).toHaveBeenCalledExactlyOnceWith('grok-live');
  });

  it('names an engine that is ready without a named credential by its name alone', () => {
    const ready = { ...GPT, source: null };
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': ready, 'grok-live': { ...GROK, source: null } }) });
    rightClick();
    expect(menuRows().map((row) => row.textContent?.trim())).toEqual(['GPT-Live', 'Grok Voice']);
  });

  it('names the engine and the credential of the call under way', () => {
    const call = new VoiceCall(host);
    call.engine = 'grok-live';
    call.status = 'listening';
    show({ call, engines: engines({ 'gpt-live': GPT, 'grok-live': GROK }) });
    expect(document.querySelector('[data-voice-call]')?.getAttribute('title')).toBe(
      "Grok Voice on your SuperGrok sign-in, using your plan's allowance",
    );
  });

  it('names the model in the engine rows and the start button when the gateway reports one', () => {
    const gpt = { ...GPT, model: 'live-model-one', source: 'OpenAI API key' };
    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': gpt, 'grok-live': NO_GROK }) });
    expect(startButton()?.title).toBe('Talk to this chat with GPT-Live (Live Model One) on your OpenAI API key');
    if (mounted) unmount(mounted);

    show({ call: new VoiceCall(host), engines: engines({ 'gpt-live': gpt, 'grok-live': { ...NO_GROK, model: 'voice-two' } }) });
    startButton()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSync();
    const [gptRow, grokRow] = menuRows();
    expect(gptRow.textContent?.trim()).toBe('GPT-Live · Live Model One · OpenAI API key');
    // An engine that cannot run names its reason, not a model it would not use.
    expect(grokRow.textContent).not.toContain('voice-two');
  });

  it('shows the model of the call under way as text beside its state', () => {
    const call = new VoiceCall(host);
    call.engine = 'gpt-live';
    call.status = 'listening';
    show({ call, engines: engines({ 'gpt-live': { ...GPT, model: 'live-model-one' } }) });
    const status = document.querySelector('[role="status"]');
    expect(status?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Listening · Live Model One');
    expect(document.querySelector('[data-voice-model]')?.getAttribute('title')).toBe('live-model-one');
    expect(document.querySelector('[data-voice-call]')?.getAttribute('title')).toBe(
      'GPT-Live (Live Model One) on your ChatGPT subscription',
    );
  });

  it('adds nothing beside the state when the gateway reports no model', () => {
    const call = new VoiceCall(host);
    call.engine = 'gpt-live';
    call.status = 'speaking';
    show({ call, engines: engines({ 'gpt-live': { ...GPT, model: '' } }) });
    expect(document.querySelector('[data-voice-model]')).toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent?.trim()).toBe('Speaking');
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
