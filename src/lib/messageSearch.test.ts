import { describe, expect, it } from 'vitest';
import { findSearchHit, markedPhrase, placeOfMessage, snippetParts } from './messageSearch';
import type { PersistedMessage } from './types';

const messages: PersistedMessage[] = [
  { id: 1, role: 'user', content: 'Why does the page flash?' },
  {
    id: 2,
    role: 'assistant',
    content: 'I will look.',
    tool_calls: [{ id: 'call-1', function: { name: 'read_file', arguments: '{"path": "src/theme.ts"}' } }],
  },
  { id: 3, role: 'tool', tool_call_id: 'call-1', tool_name: 'read_file', content: 'export const flicker = true;' },
  { id: 4, role: 'assistant', content: '| Dark chosen, reload |\n**White**  flash | before\nthe first frame |' },
  { id: 5, role: 'user', content: 'Thanks, no white flash now' },
  { id: 6, role: 'system', content: 'white flash' },
];

describe('snippetParts', () => {
  it('reads as one line, with neighbouring matches joined and no Markdown signs', () => {
    expect(snippetParts('...reload |\n**>>>White<<<** >>>flash<<< | before...')).toEqual([
      { text: '…reload ', match: false },
      { text: 'White flash', match: true },
      { text: ' before…', match: false },
    ]);
  });

  it('shortens what stands before the match, so a narrow window shows the match', () => {
    const parts = snippetParts(`${'word '.repeat(30)}>>>flash<<< end`);
    expect(parts[0].text.startsWith('…')).toBe(true);
    expect(parts[0].text.length).toBeLessThan(40);
    expect(parts[1]).toEqual({ text: 'flash', match: true });
  });

  it('keeps a line without marks', () => {
    expect(snippetParts('plain line')).toEqual([{ text: 'plain line', match: false }]);
    expect(markedPhrase('plain line')).toBe('');
  });
});

describe('findSearchHit', () => {
  it('finds the message that holds the line, whatever its line breaks', () => {
    const target = { snippet: '...reload |\n**>>>White<<<**  >>>flash<<< | before\nthe...', role: 'assistant' };
    expect(findSearchHit(messages, target)).toBe(3);
  });

  it('takes the writer into account and never a row the chat does not show', () => {
    expect(findSearchHit(messages, { snippet: 'no >>>white<<< >>>flash<<< now', role: 'user' })).toBe(4);
    expect(findSearchHit(messages, { snippet: '>>>white<<< >>>flash<<<', role: 'system' })).toBe(-1);
  });

  it('accepts the words alone only when asked to', () => {
    const target = { snippet: 'stored otherwise: >>>white<<< and >>>frame<<<', role: 'assistant' };
    expect(findSearchHit(messages, target)).toBe(-1);
    expect(findSearchHit(messages, target, true)).toBe(3);
    expect(findSearchHit(messages, { snippet: 'no marks', role: null }, true)).toBe(-1);
  });
});

describe('placeOfMessage', () => {
  it('names the bubble of a message', () => {
    expect(placeOfMessage(messages, 3, { snippet: '>>>White<<<', role: 'assistant' })).toEqual({
      blockId: 'm4',
      itemId: null,
    });
  });

  it('names the activity line of a tool call and of its output', () => {
    const call = placeOfMessage(messages, 1, { snippet: '"src/>>>theme<<<.ts"', role: 'assistant' });
    const output = placeOfMessage(messages, 2, { snippet: 'const >>>flicker<<<', role: 'tool' });
    expect(call?.itemId).toBe('call-1');
    expect(output).toEqual(call);
  });
});
