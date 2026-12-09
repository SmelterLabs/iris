import { describe, expect, it } from 'vitest';
import {
  PROVISIONAL_TITLE_MAX,
  UNTITLED_SESSION_TITLE,
  deriveProvisionalTitle,
  gatewayTitle,
  gatewayTitleSource,
  isEchoOfMessage,
  isUntitledOnGateway,
  mergeSessionSummary,
  reconcileLocalTitle,
  resolveSessionTitle,
  shouldPersistProvisionalTitle,
  stripMarkdown,
  titleFromStoredMessages,
  truncateTitle,
  withSentMessage,
  type LocalTitle,
} from './sessionTitle';
import type { ChatAttachment, PersistedMessage, SessionSummary } from './types';

function visibleLength(text: string): number {
  return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)).length;
}

function file(name: string, kind: ChatAttachment['kind'] = 'text'): ChatAttachment {
  return {
    id: `att-${name}`,
    kind,
    name,
    mimeType: 'text/plain',
    size: 1,
    source: 'upload',
    thumbnail: null,
    localPath: null,
    hostPath: null,
    isDir: false,
    status: 'ready',
    progress: null,
    error: null,
    uploadedFor: null,
  };
}

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: UNTITLED_SESSION_TITLE,
    titleSource: 'none',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 0,
    source: 'api_server',
    ...over,
  };
}

const provisional = (title: string, basis = title): LocalTitle => ({
  title,
  source: 'provisional',
  basis,
});
const typed = (title: string): LocalTitle => ({ title, source: 'user' });

describe('deriveProvisionalTitle', () => {
  it('uses a short message as it is', () => {
    expect(deriveProvisionalTitle('Fix the login redirect')).toBe('Fix the login redirect');
  });

  it('cuts long text at a word boundary and adds an ellipsis', () => {
    const text =
      'Please look into why the nightly export job keeps failing on the staging database since the upgrade';
    const title = deriveProvisionalTitle(text)!;
    expect(title).toBe('Please look into why the nightly export job keeps failing on…');
    expect(visibleLength(title)).toBeLessThanOrEqual(PROVISIONAL_TITLE_MAX + 1);
    // Never ends in the middle of a word.
    expect(text.startsWith(title.slice(0, -1) + ' ')).toBe(true);
  });

  it('keeps a title that is exactly at the limit, and a cut that already ends a word', () => {
    const exact = 'a'.repeat(PROVISIONAL_TITLE_MAX);
    expect(deriveProvisionalTitle(exact)).toBe(exact);
    const sixty = `${'word '.repeat(11)}words`; // 60 characters, then more text
    expect(sixty).toHaveLength(PROVISIONAL_TITLE_MAX);
    expect(deriveProvisionalTitle(`${sixty} and then some more`)).toBe(`${sixty}…`);
  });

  it('does not leave punctuation in front of the ellipsis', () => {
    const title = deriveProvisionalTitle(
      'Compare the two release candidates, then summarise the risk, cost and effort of each one',
    )!;
    expect(title).toBe('Compare the two release candidates, then summarise the risk…');
  });

  it('cuts a single very long word between characters', () => {
    const title = deriveProvisionalTitle('x'.repeat(200))!;
    expect(title).toBe(`${'x'.repeat(PROVISIONAL_TITLE_MAX)}…`);
  });

  it('takes the first line that says something and collapses whitespace', () => {
    expect(deriveProvisionalTitle('\n\n   Review   the\tmigration   plan  \nSecond line\nThird')).toBe(
      'Review the migration plan',
    );
  });

  it('skips code fences and rules in front of the text', () => {
    expect(deriveProvisionalTitle('```ts\n---\nwhy does this throw?\n```')).toBe('why does this throw?');
  });

  it('removes markdown markers and keeps the words', () => {
    expect(deriveProvisionalTitle('## Plan the **release** for `v2.1`')).toBe('Plan the release for v2.1');
    expect(deriveProvisionalTitle('- [ ] check the [status page](https://example.test/status)')).toBe(
      'check the status page',
    );
    expect(deriveProvisionalTitle('> *quoted* and ~~struck~~ text')).toBe('quoted and struck text');
    expect(deriveProvisionalTitle('1. first __step__ of _many_')).toBe('first step of many');
    expect(deriveProvisionalTitle('![diagram](https://example.test/a.png) explain this')).toBe(
      'diagram explain this',
    );
  });

  it('leaves identifiers, arithmetic and file globs alone', () => {
    expect(stripMarkdown('rename user_id to account_id in snake_case')).toBe(
      'rename user_id to account_id in snake_case',
    );
    expect(stripMarkdown('what is 2 * 3 * 4')).toBe('what is 2 * 3 * 4');
    expect(stripMarkdown('delete *.tmp files')).toBe('delete *.tmp files');
  });

  it('drops a leading slash command and keeps what follows', () => {
    expect(deriveProvisionalTitle('/research compare the two vendors')).toBe('compare the two vendors');
    expect(deriveProvisionalTitle('/plan:deep   ## Rework the importer')).toBe('Rework the importer');
  });

  it('names the session after the command when nothing follows it', () => {
    expect(deriveProvisionalTitle('/standup')).toBe('standup');
    expect(deriveProvisionalTitle('/daily-review\nwith details below')).toBe('daily-review');
  });

  it('does not mistake a path for a slash command', () => {
    expect(deriveProvisionalTitle('/workspace/demo-app fails to build')).toBe(
      '/workspace/demo-app fails to build',
    );
  });

  it('uses the attachment name for a message without text', () => {
    expect(deriveProvisionalTitle('', [file('quarterly-report.csv')])).toBe('quarterly-report.csv');
    expect(deriveProvisionalTitle('   \n ', [file('diagram.png', 'image')])).toBe('diagram.png');
    expect(deriveProvisionalTitle(null, [file('a.txt'), file('b.txt'), file('c.txt')])).toBe(
      'a.txt +2 more',
    );
  });

  it('does not count attachments without a name', () => {
    expect(deriveProvisionalTitle('', [file('  '), file('a.txt'), file('')])).toBe('a.txt');
    expect(deriveProvisionalTitle('', [file(''), file('a.txt'), file('b.txt')])).toBe(
      'a.txt +1 more',
    );
  });

  it('prefers the typed text over the attachment name', () => {
    expect(deriveProvisionalTitle('Summarise this', [file('notes.md')])).toBe('Summarise this');
  });

  it('returns null when there is nothing to name the session after', () => {
    expect(deriveProvisionalTitle('')).toBeNull();
    expect(deriveProvisionalTitle('  \n```\n```\n')).toBeNull();
    expect(deriveProvisionalTitle(undefined, [])).toBeNull();
  });

  it('handles non-Latin text, with and without spaces', () => {
    expect(deriveProvisionalTitle('Проверь, почему падает ночная сборка')).toBe(
      'Проверь, почему падает ночная сборка',
    );
    const russian =
      'Пожалуйста, проверь, почему ночная сборка падает на тестовом сервере после вчерашнего обновления';
    const cut = deriveProvisionalTitle(russian)!;
    expect(cut.endsWith('…')).toBe(true);
    expect(visibleLength(cut)).toBeLessThanOrEqual(PROVISIONAL_TITLE_MAX + 1);
    expect(russian.startsWith(`${cut.slice(0, -1)} `) || russian.startsWith(`${cut.slice(0, -1)},`)).toBe(true);

    // No spaces to break at: cut between characters.
    const japanese = '会議の議事録を要約して次のステップを一覧にしてください'.repeat(4);
    const cutJa = deriveProvisionalTitle(japanese)!;
    expect(cutJa).toBe(`${Array.from(japanese).slice(0, PROVISIONAL_TITLE_MAX).join('')}…`);

    expect(deriveProvisionalTitle('اكتب ملخصا قصيرا للتقرير')).toBe('اكتب ملخصا قصيرا للتقرير');
  });

  it('never cuts an emoji or a combined character in half', () => {
    const family = '👨‍👩‍👧‍👦';
    const flag = '🇯🇵';
    const text = `${family.repeat(40)}${flag.repeat(40)}`;
    const title = deriveProvisionalTitle(text)!;
    expect(title).toBe(`${family.repeat(40)}${flag.repeat(20)}…`);
    expect(visibleLength(title)).toBe(PROVISIONAL_TITLE_MAX + 1);

    // An emoji sitting right at the cut stays whole or is left out, never split.
    const mixed = `${'word '.repeat(11)}ab ${family} trailing words here`;
    const cut = deriveProvisionalTitle(mixed)!;
    expect(cut.includes('‍') ? cut.includes(family) : true).toBe(true);
    expect(/[\ud800-\udbff]$/.test(cut.slice(0, -1))).toBe(false);

    // A base letter and its combining accent are one character.
    const accented = 'é'.repeat(80);
    expect(deriveProvisionalTitle(accented)).toBe(`${'é'.repeat(PROVISIONAL_TITLE_MAX)}…`);
  });
});

describe('truncateTitle', () => {
  it('returns text that fits unchanged', () => {
    expect(truncateTitle('short', 10)).toBe('short');
  });

  it('falls back to a hard cut when the only space is early', () => {
    expect(truncateTitle(`ab ${'c'.repeat(40)}`, 20)).toBe(`ab ${'c'.repeat(17)}…`);
  });
});

describe('titleFromStoredMessages', () => {
  const row = (over: Partial<PersistedMessage>): PersistedMessage => ({
    role: 'user',
    content: '',
    ...over,
  });

  it('uses the first message the user typed', () => {
    const found = titleFromStoredMessages([
      row({ role: 'session_meta', content: 'meta' }),
      row({ content: 'Model changed', display_kind: 'model_switch' }),
      row({ content: '## Draft the *launch* note\nmore' }),
      row({ role: 'assistant', content: 'Sure.' }),
      row({ content: 'A later message' }),
    ]);
    expect(found).toEqual({ title: 'Draft the launch note', basis: '## Draft the *launch* note\nmore' });
  });

  it('reads multi-part content and names an attached text file', () => {
    expect(
      titleFromStoredMessages([
        row({ content: [{ type: 'text', text: 'What is in this picture?' }, { type: 'image_url' }] }),
      ])?.title,
    ).toBe('What is in this picture?');
    expect(
      titleFromStoredMessages([
        row({ content: '--- Attached file: notes.md ---\nbody\n--- End of notes.md ---' }),
      ])?.title,
    ).toBe('notes.md');
    expect(titleFromStoredMessages([row({ content: [{ type: 'image_url' }] })])?.title).toBe(
      'Image attachment',
    );
  });

  it('falls back to the first reply when nobody typed anything', () => {
    expect(
      titleFromStoredMessages([row({ role: 'assistant', content: 'Nightly report is ready.' })])?.title,
    ).toBe('Nightly report is ready.');
    expect(titleFromStoredMessages([])).toBeNull();
  });
});

describe('where a summary title comes from', () => {
  it('reads the source the backend reports', () => {
    expect(gatewayTitle(summary({ title: 'Plan', titleSource: 'gateway' }))).toBe('Plan');
    expect(gatewayTitle(summary({ title: 'Hello there', titleSource: 'preview' }))).toBeNull();
    expect(isUntitledOnGateway(summary())).toBe(true);
  });

  it('judges a summary without the field by the placeholder', () => {
    expect(gatewayTitleSource({ title: UNTITLED_SESSION_TITLE, preview: '' })).toBe('none');
    expect(gatewayTitleSource({ title: 'Quarterly plan', preview: '' })).toBe('gateway');
  });
});

describe('resolveSessionTitle: user rename over gateway over provisional', () => {
  const gatewayTitled = summary({ title: 'Nightly export failure', titleSource: 'gateway', messageCount: 4 });

  it('shows the provisional title while the gateway has none', () => {
    expect(resolveSessionTitle(summary(), provisional('Why does the export fail'))).toBe(
      'Why does the export fail',
    );
  });

  it('lets a gateway title replace the provisional one', () => {
    expect(resolveSessionTitle(gatewayTitled, provisional('Why does the export fail'))).toBe(
      'Nightly export failure',
    );
  });

  it('lets a user rename win over the gateway title and over a provisional one', () => {
    expect(resolveSessionTitle(gatewayTitled, typed('Export bug'))).toBe('Export bug');
    expect(resolveSessionTitle(summary(), typed('Export bug'))).toBe('Export bug');
  });

  it('shows the gateway title when Iris holds none', () => {
    expect(resolveSessionTitle(gatewayTitled)).toBe('Nightly export failure');
  });

  it('keeps the provisional title while the gateway only repeats the start of the message', () => {
    const basis = 'Why does the nightly export job keep failing on the staging database?';
    const local = provisional(deriveProvisionalTitle(basis)!, basis);
    const placeholder = summary({ title: 'Why does the nightly export job keep failing…', titleSource: 'gateway' });
    expect(resolveSessionTitle(placeholder, local)).toBe(local.title);
    // The generated title that follows is a different text and is shown.
    expect(resolveSessionTitle(gatewayTitled, local)).toBe('Nightly export failure');
  });

  it('names a session from the preview of its first message when it has no title', () => {
    expect(
      resolveSessionTitle(
        summary({ title: '## Plan the **release**', titleSource: 'preview', preview: '## Plan the **release**', messageCount: 2 }),
      ),
    ).toBe('Plan the release');
    // A preview the gateway shortened keeps saying so.
    expect(
      resolveSessionTitle(
        summary({
          title: 'Use the terminal to run `echo one`, ...',
          titleSource: 'preview',
          preview: 'Use the terminal to run `echo one`, ...',
          messageCount: 2,
        }),
      ),
    ).toBe('Use the terminal to run echo one…');
  });

  it('shows the placeholder only for a session with nothing to name it after', () => {
    expect(resolveSessionTitle(summary())).toBe(UNTITLED_SESSION_TITLE);
  });
});

describe('isEchoOfMessage', () => {
  const basis = '/research Compare the **two** vendors on price and support\nDetails follow';

  it('recognises a cut of the first line, with or without the command and the markdown', () => {
    expect(isEchoOfMessage('Compare the two vendors on…', basis)).toBe(true);
    expect(isEchoOfMessage('/research Compare the **two**...', basis)).toBe(true);
    expect(isEchoOfMessage('compare the two vendors on price and support', basis)).toBe(true);
  });

  it('does not take a different text for an echo', () => {
    expect(isEchoOfMessage('Vendor comparison', basis)).toBe(false);
    expect(isEchoOfMessage('Compare', undefined)).toBe(false);
    expect(isEchoOfMessage('…', basis)).toBe(false);
  });
});

describe('reconcileLocalTitle', () => {
  const none = summary();
  const generated = summary({ title: 'Nightly export failure', titleSource: 'gateway' });

  it('keeps a provisional title until the gateway stores one', () => {
    const local = provisional('Why does the export fail');
    expect(reconcileLocalTitle(local, none, true)).toBe(local);
    expect(reconcileLocalTitle(local, generated, false)).toBeNull();
  });

  it('keeps a provisional title over a gateway placeholder that repeats the message', () => {
    const basis = 'Why does the nightly export job keep failing on the staging database?';
    const local = provisional(deriveProvisionalTitle(basis)!, basis);
    const placeholder = summary({ title: 'Why does the nightly export job keep…', titleSource: 'gateway' });
    expect(reconcileLocalTitle(local, placeholder, true)).toBe(local);
  });

  it('keeps a provisional title while the gateway shows the very same words', () => {
    // A short message fits the gateway's placeholder whole; the generated title may follow.
    const local = provisional('Why does the export fail');
    const same = summary({ title: 'Why does the export fail', titleSource: 'gateway' });
    expect(reconcileLocalTitle(local, same, false)).toBe(local);
  });

  it('never gives up a user rename for a gateway title', () => {
    const local = typed('Export bug');
    expect(reconcileLocalTitle(local, generated, false)).toBe(local);
    expect(reconcileLocalTitle(local, generated, true)).toBe(local);
    expect(reconcileLocalTitle(local, none, true)).toBe(local);
  });

  it('hands a confirmed user rename over to the gateway only when nothing can replace it', () => {
    const local = typed('Export bug');
    const confirmed = summary({ title: 'Export bug', titleSource: 'gateway' });
    expect(reconcileLocalTitle(local, confirmed, false)).toBe(local);
    expect(reconcileLocalTitle(local, confirmed, true)).toBeNull();
  });

  it('has nothing to do without a local title', () => {
    expect(reconcileLocalTitle(undefined, generated, true)).toBeNull();
  });
});

describe('shouldPersistProvisionalTitle', () => {
  const local = provisional('Why does the export fail');

  it('saves a provisional title the gateway never replaced', () => {
    expect(shouldPersistProvisionalTitle(local, summary({ messageCount: 2 }))).toBe(true);
    expect(
      shouldPersistProvisionalTitle(
        local,
        summary({ messageCount: 2, title: 'Why does the export', titleSource: 'preview', preview: 'Why does the export fail' }),
      ),
    ).toBe(true);
  });

  it('does not save over a gateway title, a user rename, or for an unsent session', () => {
    const titled = summary({ messageCount: 2, title: 'Nightly export failure', titleSource: 'gateway' });
    expect(shouldPersistProvisionalTitle(local, titled)).toBe(false);
    expect(shouldPersistProvisionalTitle(typed('Export bug'), summary({ messageCount: 2 }))).toBe(false);
    expect(shouldPersistProvisionalTitle(local, summary({ messageCount: 2, localOnly: true }))).toBe(false);
    expect(shouldPersistProvisionalTitle(null, summary({ messageCount: 2 }))).toBe(false);
  });

  it('never gives a title to a session the gateway holds no message for', () => {
    // Such a session must stay recognisable as an empty one (see selectLeftoverCandidates).
    expect(shouldPersistProvisionalTitle(local, summary({ messageCount: 0 }))).toBe(false);
  });
});

describe('mergeSessionSummary', () => {
  const listed = summary({
    title: 'Compare the drafts',
    titleSource: 'preview',
    preview: 'Compare the drafts',
    messageCount: 3,
    updatedAt: 1_700_000_500,
  });

  it('keeps the preview, its title and the activity time a single-session answer leaves out', () => {
    const single = summary({ messageCount: 5, updatedAt: 1_700_000_000 });
    expect(mergeSessionSummary(listed, single)).toMatchObject({
      title: 'Compare the drafts',
      titleSource: 'preview',
      preview: 'Compare the drafts',
      messageCount: 5,
      updatedAt: 1_700_000_500,
    });
  });

  it('takes a gateway title over a title cut from the preview', () => {
    const single = summary({ title: 'Draft comparison', titleSource: 'gateway', messageCount: 5 });
    expect(mergeSessionSummary(listed, single)).toMatchObject({
      title: 'Draft comparison',
      titleSource: 'gateway',
      preview: 'Compare the drafts',
    });
  });

  it('does not lose the message Iris counted while the turn is running', () => {
    const counted = withSentMessage(summary(), 1_700_000_900);
    expect(counted).toMatchObject({ messageCount: 1, updatedAt: 1_700_000_900 });
    const notStoredYet = summary({ messageCount: 0 });
    expect(mergeSessionSummary(counted, notStoredYet, true).messageCount).toBe(1);
    expect(mergeSessionSummary(counted, summary({ messageCount: 4 }), true).messageCount).toBe(4);
    // Once the turn is over the gateway's count is taken as it is.
    expect(mergeSessionSummary(counted, notStoredYet, false).messageCount).toBe(0);
  });

  it('returns the fresh summary for a session not seen before', () => {
    const fresh = summary({ messageCount: 2 });
    expect(mergeSessionSummary(undefined, fresh)).toBe(fresh);
  });
});
