// @vitest-environment jsdom
/**
 * The line above the composer bar: a notice about a refused microphone offers to ask for it
 * again, and any other notice does not.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceCall } from '../voice/call.svelte';
import type { CallEngine } from '../voice/engines';
import VoiceCallLine from './VoiceCallLine.svelte';

const commands = vi.hoisted(() => [] as string[]);

vi.mock('../transport', async (original) => ({
  ...(await original<typeof import('../transport')>()),
  invokeCommand: async (command: string) => {
    commands.push(command);
    return null;
  },
}));

describe('VoiceCallLine', () => {
  let view: ReturnType<typeof mount> | null = null;

  afterEach(() => {
    if (view) unmount(view);
    view = null;
    document.body.innerHTML = '';
  });

  function show(notice: VoiceCall['notice']) {
    const call = new VoiceCall({
      agentId: 'agent-alpha',
      chat: () => 'agent-alpha:session-1',
      seedHistory: async () => [],
      submit: async () => {},
      steer: async () => {},
      stop: async () => {},
    });
    call.notice = notice;
    const started: CallEngine[] = [];
    view = mount(VoiceCallLine, { target: document.body, props: { call, onRetry: (engine) => started.push(engine) } });
    flushSync();
    return started;
  }

  it('asks for a refused microphone again from the notice', async () => {
    const started = show({ kind: 'error', microphone: true, text: 'Iris is not allowed to use the microphone.' });
    const retry = document.querySelector<HTMLButtonElement>('[data-voice-retry]');
    expect(retry?.textContent?.trim()).toBe('Try again');
    retry!.click();
    await vi.waitFor(() => expect(started).toEqual(['gpt-live']));
    expect(commands).toEqual(['reset_microphone_permission']);
  });

  it('offers no retry with any other notice', () => {
    show({ kind: 'error', text: 'No microphone was found.' });
    expect(document.querySelector('[data-voice-notice]')).not.toBeNull();
    expect(document.querySelector('[data-voice-retry]')).toBeNull();
  });
});
