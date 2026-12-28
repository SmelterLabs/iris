import { describe, expect, it } from 'vitest';
import { findSearchHit, markedPhrase, placeOfMessage, snippetParts, squash, type MessagePlace, type MessageTarget } from './messageSearch';
import { buildHistoryTurns, extractMessageParts } from './transcript';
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

  it('handles out-of-bounds indices, missing ids, steer messages, and empty/hidden rows', () => {
    expect(placeOfMessage([], 0, { snippet: '>>>x<<<', role: null })).toBeNull();
    expect(placeOfMessage(messages, -1, { snippet: '>>>x<<<', role: null })).toBeNull();
    expect(placeOfMessage(messages, messages.length, { snippet: '>>>x<<<', role: null })).toBeNull();

    // Missing ids at turnStart > 0 preserve i${originalIndex} keys without corrupting literal tool call ids.
    const noIds: PersistedMessage[] = [
      { role: 'user', content: 'first turn' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'second turn' },
      {
        role: 'assistant',
        content: '',
        reasoning: 'thinking about alpha',
        tool_calls: [
          { id: 'i0', function: { name: 'lookup', arguments: '{"q":"literal-i0"}' } },
          { function: { name: 'inspect', arguments: '{"q":"generated-id"}' } },
        ],
      },
      { role: 'assistant', content: 'final answer beta' },
    ];
    expect(placeOfMessage(noIds, 4, { snippet: '>>>beta<<<', role: 'assistant' })).toEqual({
      blockId: 'i4',
      itemId: null,
    });
    expect(placeOfMessage(noIds, 3, { snippet: '>>>literal-i0<<<', role: 'assistant' })).toEqual({
      blockId: 'i2/a0',
      itemId: 'i0',
    });
    expect(placeOfMessage(noIds, 3, { snippet: '>>>generated-id<<<', role: 'assistant' })).toEqual({
      blockId: 'i2/a0',
      itemId: 'i3/c1',
    });
    expect(placeOfMessage(noIds, 3, { snippet: '>>>alpha<<<', role: 'assistant' })).toEqual({
      blockId: 'i2/a0',
      itemId: 'i3/r',
    });

    // Steer and empty/hidden user rows stay inside the preceding turn.
    const withSteer: PersistedMessage[] = [
      { id: 10, role: 'user', content: 'start' },
      { id: 11, role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'run', arguments: '{"k":"v"}' } }] },
      { id: 12, role: 'user', display_kind: 'steer', content: 'change course' },
      { id: 13, role: 'user', content: '   ' },
      { id: 14, role: 'user', display_kind: 'hidden', content: 'hidden prompt' },
      { id: 15, role: 'tool', tool_call_id: 'c1', tool_name: 'run', content: 'tool result gamma' },
    ];
    expect(placeOfMessage(withSteer, 5, { snippet: '>>>gamma<<<', role: 'tool' })).toEqual({
      blockId: 'm10/a0',
      itemId: 'c1',
    });
  });

  it('matches the full buildHistoryTurns oracle across 300 randomized message sequences', () => {
    /** Exact original algorithm as equivalence oracle. */
    function oraclePlace(
      list: readonly PersistedMessage[],
      index: number,
      target: MessageTarget,
    ): MessagePlace | null {
      const msg = list[index];
      const turn = buildHistoryTurns(list.slice(0, index + 1)).at(-1);
      if (!msg || !turn) return null;
      const words = [...target.snippet.matchAll(/>>>([\s\S]*?)<<</g)]
        .map((m) => squash(m[1]))
        .filter(Boolean);
      const holds = (text: string) => words.every((word) => text.includes(word));
      const key = msg.id != null ? `m${msg.id}` : `i${index}`;
      const bubble = turn.blocks.find((block) => block.id === key && block.kind !== 'activity');
      const shown = msg.display_content == null ? '' : extractMessageParts(msg.display_content).text;
      const written = squash(`${extractMessageParts(msg.content).text}\n${shown}`);
      if (bubble && holds(written)) return { blockId: bubble.id, itemId: null };
      for (const block of [...turn.blocks].reverse()) {
        if (block.kind !== 'activity') continue;
        const item = [...block.items].reverse().find((entry) =>
          holds(
            squash(
              entry.kind === 'tool'
                ? `${entry.name}\n${entry.args ?? ''}\n${entry.result ?? ''}`
                : `${entry.text}\n${entry.kind === 'status' ? (entry.detail ?? '') : ''}`,
            ),
          ),
        );
        if (item) return { blockId: block.id, itemId: item.id };
      }
      const last = bubble ?? turn.blocks.at(-1);
      return last ? { blockId: last.id, itemId: null } : null;
    }

    // Deterministic PRNG (mulberry32) so failures are 100% reproducible.
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];

    const tokens = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
    let checked = 0;

    for (let seq = 0; seq < 300; seq += 1) {
      const len = 1 + Math.floor(rand() * 20);
      const list: PersistedMessage[] = [];
      const openCallIds: string[] = [];

      for (let i = 0; i < len; i += 1) {
        const role = pick(['user', 'user', 'assistant', 'assistant', 'tool', 'system', 'session_meta', 'custom']);
        const idMode = rand();
        const id = idMode < 0.55 ? i + 1 : idMode < 0.7 ? (i === 0 ? 0 : `str-${i}`) : undefined;
        const tok = pick(tokens);
        const msg: PersistedMessage = { role, content: '' };
        if (id !== undefined) msg.id = id;

        if (role === 'user') {
          const dk = pick([undefined, undefined, undefined, 'steer', 'hidden', 'subagent_complete', 'process_complete']);
          if (dk) msg.display_kind = dk;
          const contentMode = rand();
          if (contentMode < 0.18) {
            msg.content = pick(['', '   \n  ']);
          } else if (contentMode < 0.28) {
            msg.content = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }];
          } else {
            msg.content = `user ${tok} ${i}`;
          }
          if (rand() < 0.25) {
            msg.display_content = pick(['', '   ', `shown ${tok}`]);
          }
        } else if (role === 'tool') {
          msg.tool_name = pick(['read_file', 'edit_file', undefined]);
          if (openCallIds.length > 0 && rand() < 0.7) {
            msg.tool_call_id = openCallIds.shift();
          } else if (rand() < 0.4) {
            msg.tool_call_id = `orphan-tc-${i}`;
          }
          msg.content = `result ${tok} ${i}`;
        } else if (role === 'assistant' || role === 'custom') {
          if (rand() < 0.15) msg.display_kind = pick(['hidden', 'failed_turn']);
          if (rand() < 0.25) msg.reasoning = `reason ${tok}`;
          if (rand() < 0.15) msg.finish_reason = 'interrupted';
          msg.content = rand() < 0.25 ? '' : `reply ${tok} ${i}`;
          if (rand() < 0.4) {
            const callId = rand() < 0.65 ? `tc-${seq}-${i}` : undefined;
            if (callId) openCallIds.push(callId);
            msg.tool_calls = [
              {
                ...(callId ? { id: callId } : {}),
                function: { name: pick(['read_file', 'edit_file']), arguments: `{"tok":"${tok}"}` },
              },
            ];
          }
        } else {
          msg.content = `meta ${tok}`;
        }
        list.push(msg);
      }

      const snippets = [`>>>${pick(tokens)}<<<`, '>>>nomatch<<<', 'plain'];
      for (let idx = 0; idx < list.length; idx += 1) {
        const target: MessageTarget = { snippet: pick(snippets), role: null };
        expect(placeOfMessage(list, idx, target)).toEqual(oraclePlace(list, idx, target));
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(2500);
  });

  it('does not scan earlier turns when locating a message in a long chat', () => {
    const longChat: PersistedMessage[] = [];
    let earlierContentReads = 0;
    const turns = 100;
    for (let t = 0; t < turns; t += 1) {
      const base = t * 4;
      const userMsg: PersistedMessage = { id: base + 1, role: 'user', content: `Turn ${t}` };
      const callMsg: PersistedMessage = {
        id: base + 2,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `tc-${t}`, function: { name: 'read_file', arguments: `{"t":${t}}` } }],
      };
      const toolMsg: PersistedMessage = {
        id: base + 3,
        role: 'tool',
        tool_call_id: `tc-${t}`,
        tool_name: 'read_file',
        content: `tool output ${t}`,
      };
      const replyMsg: PersistedMessage = { id: base + 4, role: 'assistant', content: `Final reply ${t}` };
      if (t < turns - 1) {
        for (const entry of [userMsg, callMsg, toolMsg, replyMsg]) {
          const original = entry.content;
          Object.defineProperty(entry, 'content', {
            get() {
              earlierContentReads += 1;
              return original;
            },
            enumerable: true,
          });
        }
      }
      longChat.push(userMsg, callMsg, toolMsg, replyMsg);
    }

    const replyPlace = placeOfMessage(longChat, longChat.length - 1, {
      snippet: 'Final >>>reply<<< 99',
      role: 'assistant',
    });
    const toolPlace = placeOfMessage(longChat, longChat.length - 2, {
      snippet: 'tool >>>output<<< 99',
      role: 'tool',
    });
    expect(replyPlace).toEqual({ blockId: 'm400', itemId: null });
    expect(toolPlace).toEqual({ blockId: 'm397/a0', itemId: 'tc-99' });
    expect(earlierContentReads).toBe(0);
  });
});
