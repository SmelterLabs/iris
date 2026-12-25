import { describe, expect, it } from 'vitest';
import { parseSentMessage } from './attachments';
import { fullFallbackReason, shortFallbackReason } from './modelNotices';
import { describeCommand } from './plainActivity';
import { extractTargetsFromToolCall } from './sessionChanges';
import { cleanSubagentText } from './subagentView';
import { unwrapSteer } from './transcript';

/**
 * Text a gateway sends is read while a chat is shown, so reading it must stay quick whatever it
 * looks like. Every text here once took seconds or far longer.
 */
describe('reading long repetitive text from a gateway', () => {
  const LONG = 100_000;
  const fill = (unit: string, length = LONG) => unit.repeat(Math.ceil(length / unit.length));
  const cases: [string, (text: string) => unknown, string][] = [
    ['picture paths in one line', parseSentMessage, `Look\n\n${fill('[Image attached: a]', 2000)}x`],
    ['blanks before a picture placeholder', parseSentMessage, `Look${fill(' ')}x`],
    ['picture notes without an end', parseSentMessage, `[The user sent an image ${fill('image_url: ', 4 * LONG)}`],
    ['sections without an end', parseSentMessage, fill('\n\n--- Attached file: a ---\nb', 5 * LONG)],
    ['sections with other ends', parseSentMessage, fill('\n\n--- Attached file: a ---\nb\n--- End of c ---', 5 * LONG)],
    ['blanks inside a steer', unwrapSteer, `[OUT-OF-BAND USER MESSAGE]${fill(' ')}x`],
    ['blanks in a model notice', fullFallbackReason, `Model fallback:${fill(' ')}x`],
    ['full stops in a model notice', shortFallbackReason, `${fill('.')}x`],
    ['blanks in a loop', describeCommand, `for f in a; do ls${fill(' ')}x; done`],
    ['slashes in a command', describeCommand, `${fill('/')}x`],
    ['blanks in the preview of a move', (text) => extractTargetsFromToolCall('move_file', text), `a${fill(' ')}x`],
    ['brackets in a worker goal', cleanSubagentText, fill('[')],
  ];

  it.each(cases)('is quick for %s', (_name, read, text) => {
    const started = performance.now();
    read(text);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('still reads what the gateway writes', () => {
    const section = (name: string, content: string) => `--- Attached file: ${name} ---\n${content}\n--- End of ${name} ---`;
    const sent = parseSentMessage(
      `Compare\n\n${section('a.txt', section('b.txt', 'inner'))}\n\n${section('c.txt', '')}\n\n--- Attached file: open ---\nx`,
    );
    expect(sent.files.map(({ name, content }) => [name, content])).toEqual([
      ['a.txt', section('b.txt', 'inner')],
      ['c.txt', ''],
    ]);
    expect(sent.text).toBe('Compare\n\n--- Attached file: open ---\nx');

    const notes = '[The user sent an image:\nA cat [grey]\nimage_url: /tmp/a.png ~]\n\n[The user attached an image. image_url: /tmp/b.png]';
    expect(parseSentMessage(notes).imagePaths).toEqual(['/tmp/a.png', '/tmp/b.png']);
    expect(unwrapSteer('\n[OUT-OF-BAND USER MESSAGE - now]\n Stop [here] \n[/OUT-OF-BAND USER MESSAGE]\n')).toBe('Stop [here]');
    expect(cleanSubagentText('Read [the guide](https://example.test/guide) first')).toBe('Read the guide first');
  });
});
