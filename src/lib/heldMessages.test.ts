// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { chipFromUrl } from './attachments';
import { askReason, holdMessage, joinTexts, loadHeldMessages, storeHeldMessage, type HeldMessage } from './heldMessages';

const page = chipFromUrl('https://example.com/guide');
const waiting: HeldMessage = { text: 'Write the note.', attachments: [], state: 'waiting' };

describe('holdMessage', () => {
  it('holds a message, and adds a second one to it', () => {
    const first = holdMessage(undefined, 'Write the note.', []);
    expect(first).toEqual(waiting);
    expect(holdMessage(first, 'Then list the risks.', [page])).toEqual({
      text: 'Write the note.\n\nThen list the risks.', attachments: [page], state: 'waiting',
    });
  });

  it('refuses what cannot go out as one message', () => {
    expect(() => holdMessage(waiting, '/compress', [])).toThrow(/on its own/);
    expect(() => holdMessage({ ...waiting, text: '/compress' }, 'Then go on.', [])).toThrow(/on its own/);
    expect(() => holdMessage({ ...waiting, attachments: [page] }, 'Again', [page])).toThrow(/already attached/);
    expect(() => holdMessage({ ...waiting, state: 'sending' }, 'More', [])).toThrow(/being sent/);
  });
});

it('joins texts without empty parts', () => {
  expect(joinTexts('a', ' ')).toBe('a');
  expect(joinTexts('', 'b')).toBe('b');
});

it('asks after anything but finished work', () => {
  const ended = (status: 'completed' | 'failed' | 'cancelled' | 'interrupted', pendingSteer: string | null = null) => ({ status, pendingSteer });
  expect(askReason(ended('completed'), false)).toBeNull();
  expect(askReason(ended('completed'), true)).toMatch(/stopped/);
  expect(askReason(ended('completed', 'Use the other file'), false)).toMatch(/steer/);
  expect(askReason(ended('cancelled'), false)).toMatch(/stopped/);
  expect(askReason(ended('failed'), false)).toMatch(/failed/);
  expect(askReason(ended('interrupted'), false)).toMatch(/interrupted/);
});

describe('across a restart', () => {
  const agents = new Set(['agent-alpha']);
  beforeEach(() => localStorage.clear());

  it('brings a message back with its attachments, and asks', () => {
    storeHeldMessage('agent-alpha:one', { ...waiting, attachments: [page] });
    storeHeldMessage('agent-alpha:two', { ...waiting, state: 'sending' });
    storeHeldMessage('agent-alpha:three', { ...waiting, state: 'asking', reason: 'The work failed.' });
    storeHeldMessage('agent-gone:one', waiting);
    const back = loadHeldMessages(agents);
    expect(Object.keys(back).sort()).toEqual(['agent-alpha:one', 'agent-alpha:three', 'agent-alpha:two']);
    expect(back['agent-alpha:one']).toMatchObject({ text: waiting.text, state: 'asking', reason: 'Iris was closed while this waited.' });
    expect(back['agent-alpha:one'].attachments.map((c) => c.hostPath)).toEqual([page.hostPath]);
    expect(back['agent-alpha:two'].reason).toMatch(/Check the chat/);
    expect(back['agent-alpha:three'].reason).toBe('The work failed.');
  });

  it('forgets a message that is gone, and ignores a damaged entry', () => {
    storeHeldMessage('agent-alpha:one', waiting);
    storeHeldMessage('agent-alpha:one', null);
    localStorage.setItem('iris.heldMessage:agent-alpha:two', '{broken');
    localStorage.setItem('iris.heldMessage:agent-alpha:three', '{"text":" "}');
    expect(loadHeldMessages(agents)).toEqual({});
  });
});
