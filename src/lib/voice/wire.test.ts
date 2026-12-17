import { describe, expect, it } from 'vitest';
import { decodeServerEvent, encodeClientEvent } from './wire';

describe('the ChatGPT sign-in dialect', () => {
  it('reads a hand-off meant for the client', () => {
    expect(
      decodeServerEvent({
        type: 'delegation.created',
        item: {
          id: 'item_1',
          type: 'delegation',
          target: 'client',
          content: [{ type: 'input_text', text: 'Check the date' }],
        },
      }),
    ).toEqual({
      delegation: { id: 'item_1', target: 'client', type: 'delegation' },
      type: 'session.delegation.created',
    });
  });

  it('ignores a hand-off that is not for the client', () => {
    expect(decodeServerEvent({ type: 'delegation.created', item: { id: 'item_1', type: 'delegation', target: 'server' } })).toEqual({
      type: 'delegation.ignored',
    });
  });

  it('reads transcript events as deltas', () => {
    expect(
      decodeServerEvent({ type: 'input_transcript.added', start_ms: 1, end_ms: 2, item: { text: ' Hey' } }),
    ).toEqual({ delta: ' Hey', end_ms: 2, start_ms: 1, type: 'session.input_transcript.delta' });
  });

  it('sends a reply to read out on the speakable channel of its hand-off', () => {
    expect(
      encodeClientEvent('frameless_bidi', {
        content: 'It is Thursday.',
        delegation_id: 'item_1',
        event_id: 'say_1',
        type: 'session.commentary.append',
      }),
    ).toEqual([
      {
        channel: 'speakable',
        content: [{ text: 'It is Thursday.', type: 'input_text' }],
        delegation_item_id: 'item_1',
        event_id: 'say_1',
        type: 'delegation.context.append',
      },
    ]);
  });

  it('leaves events of the API key dialect as they are', () => {
    const event = { content: 'note', delegation_id: null, event_id: 'think_1', type: 'session.thinking.append' };
    expect(encodeClientEvent('live', event)).toEqual([event]);
  });
});
