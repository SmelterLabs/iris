import { describe, expect, it } from 'vitest';
import {
  FILES_BLOCK_FOOTER,
  FILES_BLOCK_HEADER,
  LONG_PASTE_CHARS,
  MAX_ATTACHMENTS,
  MAX_IMAGES,
  MAX_PAGES,
  PAGES_BLOCK_FOOTER,
  PAGES_BLOCK_HEADER,
  checkPageUrl,
  chipFromUrl,
  isReferenceChip,
  MAX_RECENT_FILES,
  addChips,
  applyUploadProgress,
  buildAttachMenu,
  chipFromHostPath,
  chipFromStaged,
  chipsToStore,
  fileIcon,
  formatBytes,
  formatMention,
  insertMention,
  isLongPaste,
  markFailed,
  markUploaded,
  markUploading,
  mentionQueryAt,
  needsUpload,
  parseRecentFiles,
  parseSentMessage,
  parseStoredChips,
  picturesFromPaths,
  reconcileStoredChips,
  rejectionSummary,
  rememberRecentFiles,
  removeChip,
  screenshotName,
  sendBlocker,
  sendItems,
  sentMatchKey,
  sentViewOfChips,
  splitImageNotes,
  stagedIdsInUse,
  storedImageHash,
  visionWarning,
} from './attachments';
import type { ChatAttachment, HostCapabilities, StagedAttachment } from './types';

function staged(over: Partial<StagedAttachment> = {}): StagedAttachment {
  return {
    id: 'att-1',
    name: 'notes.txt',
    mimeType: 'text/plain',
    size: 1200,
    kind: 'text',
    source: 'upload',
    path: '/workspace/demo-app/notes.txt',
    owned: false,
    width: null,
    height: null,
    thumbnail: null,
    uploaded: null,
    ...over,
  };
}

function chip(id: string, over: Partial<StagedAttachment> = {}): ChatAttachment {
  return chipFromStaged(staged({ id, name: `${id}.txt`, path: `/workspace/demo-app/${id}.txt`, ...over }));
}

function image(id: string): ChatAttachment {
  return chip(id, {
    kind: 'image',
    name: `${id}.png`,
    mimeType: 'image/png',
    path: `/workspace/demo-app/${id}.png`,
    thumbnail: 'data:image/png;base64,AAAA',
  });
}

const LOCAL: HostCapabilities = {
  local: true,
  reachable: true,
  bridge: false,
  uploads: false,
  maxUploadBytes: null,
  projectFiles: true,
  visionLookup: false,
  steerAttachments: false,
};
const REMOTE_BRIDGE: HostCapabilities = {
  local: false,
  reachable: true,
  bridge: true,
  uploads: true,
  maxUploadBytes: 1024 * 1024,
  projectFiles: true,
  visionLookup: true,
  steerAttachments: true,
};
const REMOTE_PLAIN: HostCapabilities = { ...REMOTE_BRIDGE, bridge: false, uploads: false, maxUploadBytes: null, projectFiles: false, visionLookup: false };

describe('chips', () => {
  it('describe a staged file without its content', () => {
    const own = chipFromStaged(staged());
    expect(own).toMatchObject({ id: 'att-1', kind: 'text', status: 'ready', localPath: '/workspace/demo-app/notes.txt' });
    expect(Object.keys(own)).not.toContain('data');
    // A file Iris made (a screenshot, pasted text) has no place of its own to remember.
    expect(chipFromStaged(staged({ owned: true })).localPath).toBeNull();
    expect(chipFromStaged(staged({ uploaded: { agentId: 'agent-alpha', hostId: 'host-remote', path: '/srv/x' } })).uploadedFor).toBe('agent-alpha');
  });

  it('refer to a project file or folder by its path on the host', () => {
    const folder = chipFromHostPath('/workspace/demo-app/src/', true, 'project');
    expect(folder).toMatchObject({ id: 'path:/workspace/demo-app/src/', kind: 'path', name: 'src', isDir: true });
    expect(chipFromHostPath('C:\\workspace\\demo-app\\README.md', false, 'project', 90).name).toBe('README.md');
  });

  it('pick a drawing by kind and file name', () => {
    expect(fileIcon(image('shot'))).toBe('image');
    expect(fileIcon(chipFromHostPath('/workspace/demo-app/src', true, 'project'))).toBe('folder');
    expect(fileIcon(chip('main', { name: 'main.rs' }))).toBe('code');
    expect(fileIcon(chip('bundle', { name: 'bundle.zip', kind: 'file', mimeType: 'application/zip' }))).toBe('archive');
    expect(fileIcon(chip('notes'))).toBe('text');
    expect(fileIcon(chip('report', { name: 'report.pdf', kind: 'file', mimeType: 'application/pdf' }))).toBe('file');
  });

  it('format sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(12 * 1024 * 1024)).toBe('12 MB');
    expect(formatBytes(null)).toBe('');
  });
});

describe('adding chips', () => {
  it('accepts files for a host on this computer', () => {
    const pdf = chip('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf' });
    const result = addChips([], [chip('a'), pdf, image('shot')], LOCAL);
    expect(result.added.map((c) => c.id)).toEqual(['a', 'report', 'shot']);
    expect(result.rejected).toEqual([]);
  });

  it('refuses a file that is attached already', () => {
    const first = chip('a');
    const again = chip('b', { path: '/workspace/demo-app/a.txt', name: 'a.txt' });
    const result = addChips([first], [again], LOCAL);
    expect(result.chips).toEqual([first]);
    expect(result.rejected[0].message).toBe('"a.txt" is already attached.');

    const folder = chipFromHostPath('/workspace/demo-app/src', true, 'project');
    expect(addChips([folder], [chipFromHostPath('/workspace/demo-app/src', true, 'project')], LOCAL).added).toEqual([]);
  });

  it('limits the pictures of one message to what the gateway accepts', () => {
    const many = Array.from({ length: MAX_IMAGES + 2 }, (_, i) => image(`p${i}`));
    const result = addChips([], many, LOCAL);
    expect(result.added).toHaveLength(MAX_IMAGES);
    expect(result.rejected).toEqual([
      { name: '', message: `A message can carry at most ${MAX_IMAGES} pictures. 2 pictures were not added.` },
    ]);
  });

  it('limits the number of attachments', () => {
    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => chip(`f${i}`));
    const result = addChips([], many, LOCAL);
    expect(result.chips).toHaveLength(MAX_ATTACHMENTS);
    expect(result.rejected[0].message).toContain(`at most ${MAX_ATTACHMENTS} attachments. 1 item was not added.`);
  });

  it('refuses a plain file for a host on another computer that cannot receive files', () => {
    const pdf = chip('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf' });
    const result = addChips([], [pdf, image('shot'), chip('notes')], REMOTE_PLAIN);
    // Pictures and small text files travel inside the message and work everywhere.
    expect(result.added.map((c) => c.id)).toEqual(['shot', 'notes']);
    expect(result.rejected[0].message).toContain('"report.pdf" cannot be sent to this host');
    expect(result.rejected[0].message).toContain('bridge plugin');
  });

  it('refuses a file larger than the host accepts, with both sizes', () => {
    const big = chip('video', { kind: 'file', name: 'video.mp4', mimeType: 'video/mp4', size: 5 * 1024 * 1024 });
    const ok = chip('small', { kind: 'file', name: 'small.bin', mimeType: 'application/octet-stream', size: 2048 });
    const result = addChips([], [big, ok], REMOTE_BRIDGE);
    expect(result.added.map((c) => c.id)).toEqual(['small']);
    expect(result.rejected[0].message).toBe('"video.mp4" is too large (5 MB). This host accepts files up to 1 MB.');
  });

  it('sums up what could not be attached in one line', () => {
    expect(rejectionSummary([])).toBeNull();
    expect(rejectionSummary([{ name: 'a', message: 'A.' }, { name: 'b', message: 'B.' }])).toBe('A. B.');
    expect(rejectionSummary([{ name: 'a', message: 'A.' }, { name: 'b', message: 'B.' }, { name: 'c', message: 'C.' }])).toBe(
      'A. 2 more could not be attached.',
    );
  });
});

describe('chip state while a file uploads', () => {
  const file = chip('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf', size: 4000 });

  it('says when a file has to be copied to the host first', () => {
    expect(needsUpload(file, 'agent-alpha', REMOTE_BRIDGE)).toBe(true);
    expect(needsUpload(file, 'agent-alpha', LOCAL)).toBe(false);
    expect(needsUpload(image('shot'), 'agent-alpha', REMOTE_BRIDGE)).toBe(false);
    expect(needsUpload({ ...file, uploadedFor: 'agent-alpha' }, 'agent-alpha', REMOTE_BRIDGE)).toBe(false);
    // A copy on one agent's host is of no use to an agent on another.
    expect(needsUpload({ ...file, uploadedFor: 'agent-alpha' }, 'agent-beta', REMOTE_BRIDGE)).toBe(true);
  });

  it('moves from uploading with progress to ready', () => {
    let chips = markUploading([file, chip('other')], 'report');
    expect(chips[0]).toMatchObject({ status: 'uploading', progress: 0 });
    chips = applyUploadProgress(chips, 'report', 1000, 4000);
    expect(chips[0].progress).toBe(0.25);
    chips = applyUploadProgress(chips, 'report', 9000, 4000);
    expect(chips[0].progress).toBe(1);
    chips = markUploaded(chips, 'report', 'agent-alpha');
    expect(chips[0]).toMatchObject({ status: 'ready', progress: null, uploadedFor: 'agent-alpha' });
    expect(chips[1].status).toBe('ready');
  });

  it('keeps the reason when an upload fails, and clears it on a new try', () => {
    let chips = markFailed(markUploading([file], 'report'), 'report', 'The host did not answer.');
    expect(chips[0]).toMatchObject({ status: 'error', error: 'The host did not answer.', progress: null });
    chips = markUploading(chips, 'report');
    expect(chips[0]).toMatchObject({ status: 'uploading', error: null });
  });

  it('ignores progress for a chip that is gone or not uploading', () => {
    const chips = [file];
    expect(applyUploadProgress(chips, 'missing', 1, 2)).toBe(chips);
    expect(applyUploadProgress(chips, 'report', 1, 2)[0].progress).toBeNull();
    expect(markUploaded(chips, 'missing', 'agent-alpha')).toBe(chips);
    expect(removeChip(chips, 'report')).toEqual([]);
  });

  it('holds the message back until every chip is ready', () => {
    expect(sendBlocker([file])).toBeNull();
    expect(sendBlocker(markUploading([file], 'report'))).toBe('"report.pdf" is still uploading.');
    expect(sendBlocker(markFailed([file], 'report', 'x'))).toContain('"report.pdf" could not be attached');
    const two = markUploading(markUploading([file, { ...file, id: 'second' }], 'report'), 'second');
    expect(sendBlocker(two)).toBe('2 files are still uploading.');
  });
});

describe('the model and pictures', () => {
  it('warns only when the model is known not to accept pictures', () => {
    expect(visionWarning([image('shot')], false)).toBe(
      'This model does not accept pictures. Hermes will describe the picture to it in text instead.',
    );
    expect(visionWarning([image('a'), image('b')], false)).toContain('describe the pictures');
    expect(visionWarning([image('shot')], true)).toBeNull();
    expect(visionWarning([image('shot')], null)).toBeNull();
    expect(visionWarning([chip('notes')], false)).toBeNull();
  });
});

describe('web pages', () => {
  it('checks an address before it becomes a chip', () => {
    expect(checkPageUrl(' https://example.test/guide?page=2 ')).toEqual({ url: 'https://example.test/guide?page=2' });
    expect(checkPageUrl('example.test/docs')).toEqual({ url: 'https://example.test/docs' });
    expect(checkPageUrl('localhost:3000/status')).toEqual({ url: 'https://localhost:3000/status' });
    expect(checkPageUrl('http://example.test')).toEqual({ url: 'http://example.test/' });
    for (const bad of ['', '   ', 'two words.test', 'ftp://example.test/a', 'file:///etc/hosts', 'javascript:void(0)', 'notes', 'https://user:secret@example.test/', `https://example.test/${'a'.repeat(2000)}`]) {
      expect(checkPageUrl(bad), bad).toHaveProperty('error');
    }
  });

  it('is a chip without a staged file, sent by its address', () => {
    const page = chipFromUrl('https://example.test/guide/');
    expect(page).toMatchObject({ id: 'url:https://example.test/guide/', kind: 'url', name: 'example.test/guide', hostPath: 'https://example.test/guide/', status: 'ready' });
    expect(isReferenceChip(page)).toBe(true);
    expect(fileIcon(page)).toBe('link');
    expect(sendItems([page])).toEqual([{ type: 'url', url: 'https://example.test/guide/' }]);
    expect(needsUpload(page, 'agent-beta', { local: false })).toBe(false);
    expect(stagedIdsInUse({ a: [page] })).toEqual([]);
    expect(sentViewOfChips([page]).files).toEqual([
      { kind: 'url', name: 'example.test/guide', path: 'https://example.test/guide/', detail: null, content: null },
    ]);
    // It survives a restart with the draft, with nothing staged for it.
    const restored = parseStoredChips(JSON.parse(JSON.stringify(chipsToStore([page]))));
    expect(restored).toEqual([page]);
    expect(reconcileStoredChips(restored, [])).toEqual({ chips: [page], dropped: 0 });
    expect(parseStoredChips([{ ...page, hostPath: null }])).toEqual([]);
  });

  it('is attached once, and at most five to a message', () => {
    const pages = Array.from({ length: MAX_PAGES + 1 }, (_, i) => chipFromUrl(`https://example.test/${i}`));
    const first = addChips([], pages.slice(0, 2), null);
    expect(first.added).toHaveLength(2);
    const again = addChips(first.chips, [pages[0]], null);
    expect(again.rejected[0].message).toBe('"example.test/0" is already attached.');
    const full = addChips([], pages, null);
    expect(full.added).toHaveLength(MAX_PAGES);
    expect(full.rejected.map((r) => r.message)).toEqual([`A message can carry at most ${MAX_PAGES} web pages.`]);
  });
});

describe('the attach menu', () => {
  const ids = (caps: HostCapabilities | null, projectFolder: string | null) =>
    buildAttachMenu({ caps, projectFolder }).map((e) => e.id);

  it('lists every entry in order for a host that can search the project', () => {
    expect(ids(LOCAL, '/workspace/demo-app')).toEqual(['files', 'images', 'project', 'clipboard', 'screenshot', 'mention', 'url']);
    expect(ids(REMOTE_BRIDGE, '/workspace/demo-app')).toEqual(['files', 'images', 'project', 'clipboard', 'screenshot', 'mention', 'url']);
  });

  it('leaves out what a host on another computer cannot serve without the plugin', () => {
    expect(ids(REMOTE_PLAIN, '/workspace/demo-app')).toEqual(['files', 'images', 'clipboard', 'screenshot', 'url']);
    // Not known yet: nothing is offered that might not work.
    expect(ids(null, '/workspace/demo-app')).toEqual(['files', 'images', 'clipboard', 'screenshot', 'url']);
  });

  it('leaves out the clipboard and the screenshot in a browser, where they would be the server\'s', () => {
    const inBrowser = (caps: HostCapabilities | null) =>
      buildAttachMenu({ caps, projectFolder: '/workspace/demo-app', inBrowser: true }).map((e) => e.id);
    expect(inBrowser(LOCAL)).toEqual(['files', 'images', 'project', 'mention', 'url']);
    expect(inBrowser(REMOTE_PLAIN)).toEqual(['files', 'images', 'url']);
  });

  it('disables the project entries with a reason when the session has no project folder', () => {
    const entries = buildAttachMenu({ caps: LOCAL, projectFolder: '  ' });
    const project = entries.find((e) => e.id === 'project');
    const mention = entries.find((e) => e.id === 'mention');
    expect(project).toMatchObject({ disabled: true, reason: 'This session has no project folder.' });
    expect(mention?.disabled).toBe(true);
    expect(entries.filter((e) => !e.disabled).map((e) => e.id)).toEqual(['files', 'images', 'clipboard', 'screenshot', 'url']);
  });

  it('shows a key hint only where one exists', () => {
    const entries = buildAttachMenu({
      caps: LOCAL,
      projectFolder: '/workspace/demo-app',
      hints: { clipboard: 'Ctrl+V', mention: '@' },
    });
    expect(Object.fromEntries(entries.map((e) => [e.id, e.hint]))).toEqual({
      files: null,
      images: null,
      project: null,
      url: null,
      clipboard: 'Ctrl+V',
      screenshot: null,
      mention: '@',
    });
    expect(entries.every((e) => e.label && e.icon)).toBe(true);
  });
});

describe('what the send command is given', () => {
  it('names staged files by id and project items by path', () => {
    const folder = chipFromHostPath('/workspace/demo-app/src', true, 'project');
    expect(sendItems([chip('a'), folder])).toEqual([
      { type: 'staged', id: 'a' },
      { type: 'path', name: 'src', path: '/workspace/demo-app/src', isDir: true },
    ]);
  });
});

describe('names and long pastes', () => {
  it('names a screenshot after the local time', () => {
    expect(screenshotName(new Date(2026, 0, 5, 9, 7, 3))).toBe('Screenshot 2026-01-05 09.07.03.png');
  });

  it('turns only long text into an attachment', () => {
    expect(isLongPaste('x'.repeat(LONG_PASTE_CHARS))).toBe(false);
    expect(isLongPaste('x'.repeat(LONG_PASTE_CHARS + 1))).toBe(true);
  });
});

describe('chips of a saved draft', () => {
  it('are stored without transient state and read back defensively', () => {
    const uploading = markUploading([chip('report', { kind: 'file' })], 'report');
    const stored = JSON.parse(JSON.stringify(chipsToStore(uploading)));
    expect(parseStoredChips(stored)).toEqual([{ ...uploading[0], status: 'ready', progress: null }]);

    expect(parseStoredChips(null)).toEqual([]);
    expect(parseStoredChips([{ id: 'x', kind: 'nonsense', name: 'x' }, { kind: 'text', name: 'no id' }, 7])).toEqual([]);
    // A path reference without its path, and a second chip with the same id, are dropped.
    expect(parseStoredChips([{ id: 'path:x', kind: 'path', name: 'x' }])).toEqual([]);
    expect(parseStoredChips([stored[0], stored[0]])).toHaveLength(1);
    // A thumbnail is only ever an inline picture.
    const odd = parseStoredChips([{ ...stored[0], thumbnail: 'https://example.invalid/x.png' }]);
    expect(odd[0].thumbnail).toBeNull();
  });

  it('survive a restart only while their staged file still exists', () => {
    const folder = chipFromHostPath('/workspace/demo-app/src', true, 'project');
    const kept = chip('kept', { kind: 'file' });
    const gone = chip('gone');
    const result = reconcileStoredChips(
      [kept, gone, folder],
      [staged({ id: 'kept', uploaded: { agentId: 'agent-alpha', hostId: 'host-remote', path: '/srv/x' } })],
    );
    expect(result.chips.map((c) => c.id)).toEqual(['kept', folder.id]);
    expect(result.chips[0].uploadedFor).toBe('agent-alpha');
    expect(result.dropped).toBe(1);
  });

  it('lists the staged files drafts still use', () => {
    const folder = chipFromHostPath('/workspace/demo-app/src', true, 'project');
    expect(stagedIdsInUse({ a: [chip('one'), folder], b: [chip('two'), chip('one')] }).sort()).toEqual(['one', 'two']);
  });
});

describe('recently attached files', () => {
  it('puts the newest first, once each, and only the user\'s own files', () => {
    const start = [{ path: '/workspace/demo-app/a.txt', name: 'a.txt', at: 1 }];
    const next = rememberRecentFiles(
      start,
      [chip('b'), chip('a'), chipFromHostPath('/workspace/demo-app/src', true, 'project'), chipFromStaged(staged({ id: 's', owned: true }))],
      50,
    );
    expect(next.map((r) => r.path)).toEqual(['/workspace/demo-app/b.txt', '/workspace/demo-app/a.txt']);
    expect(next[1].at).toBe(50);
    expect(rememberRecentFiles(start, [], 60)).toBe(start);
  });

  it('keeps a bounded list and reads it back defensively', () => {
    const many = Array.from({ length: MAX_RECENT_FILES + 5 }, (_, i) => chip(`f${i}`));
    expect(rememberRecentFiles([], many, 1)).toHaveLength(MAX_RECENT_FILES);
    expect(parseRecentFiles('nonsense')).toEqual([]);
    expect(parseRecentFiles([{ path: '/workspace/demo-app/a.txt' }, { name: 'no path' }, { path: '/workspace/demo-app/a.txt' }])).toEqual([
      { path: '/workspace/demo-app/a.txt', name: 'a.txt', at: 0 },
    ]);
  });
});

describe('@ mentions', () => {
  it('are written the way Hermes reads them', () => {
    expect(formatMention('file', 'src/app.ts')).toBe('@file:src/app.ts');
    expect(formatMention('folder', 'docs')).toBe('@folder:docs');
    expect(formatMention('file', 'docs/release notes.md')).toBe('@file:`docs/release notes.md`');
    expect(formatMention('file', 'odd `name` (1).md')).toBe('@file:"odd `name` (1).md"');
    expect(formatMention('file', 'a `b` "c".md')).toBe("@file:'a `b` \"c\".md'");
  });

  it('are found at the caret', () => {
    expect(mentionQueryAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionQueryAt('see @src/ap', 11)).toEqual({ start: 4, query: 'src/ap' });
    expect(mentionQueryAt('see @file:src', 13)).toEqual({ start: 4, query: 'src' });
    expect(mentionQueryAt('(@read', 6)).toEqual({ start: 1, query: 'read' });
    // An address, a finished mention, and another kind of reference are not file searches.
    expect(mentionQueryAt('mail user@example.invalid', 25)).toBeNull();
    expect(mentionQueryAt('@file:src/app.ts and', 20)).toBeNull();
    expect(mentionQueryAt('@url:https', 10)).toBeNull();
    expect(mentionQueryAt('no mention', 5)).toBeNull();
  });

  it('replace what was typed and leave the caret after them', () => {
    const text = 'see @src/ap please';
    const query = mentionQueryAt(text, 11);
    expect(query).not.toBeNull();
    const next = insertMention(text, query!, 11, '@file:src/app.ts');
    expect(next.text).toBe('see @file:src/app.ts please');
    expect(next.caret).toBe('see @file:src/app.ts '.length);

    const atEnd = insertMention('@rea', mentionQueryAt('@rea', 4)!, 4, '@file:README.md');
    expect(atEnd).toEqual({ text: '@file:README.md ', caret: 16 });
  });
});

describe('reading a sent message', () => {
  const block = [
    FILES_BLOCK_HEADER,
    '- file "report.pdf" (application/pdf, 1.2 MB): /workspace/demo-app/report.pdf',
    '- folder "src": /workspace/demo-app/src',
    '- file "main.rs": /workspace/demo-app/src/main.rs',
    '- file "README.md": /workspace/demo-app/README.md',
    FILES_BLOCK_FOOTER,
  ].join('\n');
  const hash = 'ab'.repeat(16);
  const stored = `/srv/hermes/cache/documents/native-inputs/${'ab'.repeat(32)}/api_${hash}.png`;

  it('leaves a plain message alone', () => {
    expect(parseSentMessage('Run the tests')).toEqual({ text: 'Run the tests', files: [], imagePaths: [], matchText: 'Run the tests' });
  });

  it('separates the typed text from inline text files and the file list', () => {
    const raw = `Review @README.md\n\n--- Attached file: notes.txt ---\nalpha\n\nbeta\n--- End of notes.txt ---\n\n${block}`;
    const sent = parseSentMessage(raw);
    expect(sent.text).toBe('Review @README.md');
    expect(sent.files).toEqual([
      { kind: 'text', name: 'notes.txt', path: null, detail: null, content: 'alpha\n\nbeta' },
      { kind: 'file', name: 'report.pdf', path: '/workspace/demo-app/report.pdf', detail: 'application/pdf, 1.2 MB', content: null },
      { kind: 'folder', name: 'src', path: '/workspace/demo-app/src', detail: null, content: null },
      { kind: 'file', name: 'main.rs', path: '/workspace/demo-app/src/main.rs', detail: null, content: null },
      { kind: 'file', name: 'README.md', path: '/workspace/demo-app/README.md', detail: null, content: null },
    ]);
    expect(sent.imagePaths).toEqual([]);
  });

  it('reads a message that is only attachments', () => {
    const sent = parseSentMessage(block);
    expect(sent.text).toBe('');
    expect(sent.files).toHaveLength(4);
  });

  it('takes the picture notes the gateway adds off the stored text', () => {
    const raw = `Describe this\n\n[Image attached at: ${stored}]\n[Image attached: https://example.invalid/pic.png]`;
    expect(splitImageNotes(raw)).toEqual({ text: 'Describe this', paths: [stored, 'https://example.invalid/pic.png'] });
    const sent = parseSentMessage(raw);
    expect(sent.text).toBe('Describe this');
    expect(sent.imagePaths).toEqual([stored, 'https://example.invalid/pic.png']);
  });

  it('takes the placeholder lines newer gateways store after the paths off as well', () => {
    const second = '/home/agent/.hermes/cache/documents/native-inputs/' + 'b'.repeat(64) + '/api_' + 'b'.repeat(32) + '.png';
    const raw = `Describe these\n\n[Image attached at: ${stored}]\n[Image attached at: ${second}]\n[screenshot]\n[screenshot detail=low]`;
    expect(splitImageNotes(raw)).toEqual({ text: 'Describe these', paths: [stored, second] });
    expect(storedImageHash(second)).toBe('b'.repeat(32));
    expect(sentMatchKey(raw)).toBe(sentMatchKey('Describe these'));
    // Without a recorded path the same words are what the user typed.
    expect(parseSentMessage('Compare with\n[screenshot]').text).toBe('Compare with\n[screenshot]');
    expect(parseSentMessage('Compare with\n[screenshot]').imagePaths).toEqual([]);
  });

  it('reads attached web pages and hides what the gateway fetched for the model', () => {
    const pages = [PAGES_BLOCK_HEADER, '- @url:https://example.test/guide?page=2', '- @url:http://example.test/', PAGES_BLOCK_FOOTER].join('\n');
    const typed = `Summarise these\n\n${block}\n\n${pages}`;
    const sent = parseSentMessage(typed);
    expect(sent.text).toBe('Summarise these');
    expect(sent.files.slice(-2)).toEqual([
      { kind: 'url', name: 'example.test/guide?page=2', path: 'https://example.test/guide?page=2', detail: null, content: null },
      { kind: 'url', name: 'example.test', path: 'http://example.test/', detail: null, content: null },
    ]);

    // As stored by a gateway that fetched the pages, with a picture as well.
    const context = '--- Context Warnings ---\n- @url:http://example.test/: timed out\n\n--- Attached Context ---\n\n@url:https://example.test/guide?page=2 (115 tokens)\nTitle: Guide\n\n--- Attached Context ---\nquoted in the page';
    for (const storedText of [
      `${typed}\n\n${context}\n\n[Image attached at: ${stored}]\n[screenshot]`,
      `${typed}\n\n[Image attached at: ${stored}]\n\n${context}`,
    ]) {
      const read = parseSentMessage(storedText);
      expect(read.text).toBe('Summarise these');
      expect(read.files).toEqual(sent.files);
      expect(read.imagePaths).toEqual([stored]);
      expect(sentMatchKey(storedText)).toBe(sentMatchKey(typed));
    }

    // A reference typed by hand reads the same live and stored.
    const byHand = 'What changed? @diff and @url:https://example.test/a';
    expect(parseSentMessage(`${byHand}\n\n--- Attached Context ---\n\ndiff --git a/x b/x`).text).toBe(byHand);
    // The same heading in a message without a reference is the user's own text.
    const own = 'Notes\n\n--- Attached Context ---\nmine';
    expect(parseSentMessage(own).text).toBe(own);
    // A block that is not Iris's own is left as text.
    const odd = `Hello\n\n${PAGES_BLOCK_HEADER}\n- something else\n${PAGES_BLOCK_FOOTER}`;
    expect(parseSentMessage(odd)).toMatchObject({ text: odd, files: [] });
  });

  it('reads the description a model without vision was given', () => {
    const raw = `[The user attached an image. Here's what it contains:\nA red square.\nimage_url: ${stored}]\n\nWhat colour is it?`;
    const sent = parseSentMessage(raw);
    expect(sent.text).toBe('What colour is it?');
    expect(sent.imagePaths).toEqual([stored]);
  });

  it('hides the default question of a message that is only pictures', () => {
    const raw = `What do you see in this image?\n\n[Image attached at: ${stored}]`;
    expect(parseSentMessage(raw).text).toBe('');
    // Typed by the user with no picture, it is an ordinary message.
    expect(parseSentMessage('What do you see in this image?').text).toBe('What do you see in this image?');
  });

  it('gives the sent and the stored form of a message the same key', () => {
    const typed = `Describe this\n\n${block}`;
    expect(sentMatchKey(`${typed}\n\n[Image attached at: ${stored}]`)).toBe(sentMatchKey(typed));
    expect(sentMatchKey(`What do you see in this image?\n\n[Image attached at: ${stored}]`)).toBe(
      sentMatchKey('What do you see in this image?'),
    );
    expect(sentMatchKey('Describe this')).not.toBe(sentMatchKey('Describe that'));
  });

  it('does not mangle text that only resembles the format', () => {
    const lookalike = `${FILES_BLOCK_HEADER}\nnot a list line\n${FILES_BLOCK_FOOTER}`;
    expect(parseSentMessage(lookalike).text).toBe(lookalike);
    expect(parseSentMessage(lookalike).files).toEqual([]);
    const unfinished = 'Look:\n\n--- Attached file: a.txt ---\nno end marker';
    expect(parseSentMessage(unfinished).text).toBe(unfinished);
  });

  it('finds the content hash in the name the gateway gives a stored picture', () => {
    expect(storedImageHash(stored)).toBe(hash);
    expect(storedImageHash(`C:\\hermes\\cache\\api_${hash}.jpg`)).toBe(hash);
    expect(storedImageHash('/srv/hermes/other/picture.png')).toBeNull();
    // An upload over the session connection: its own name, in a folder named by its content.
    const folder = hash + '9'.repeat(32);
    expect(storedImageHash(`/srv/hermes/cache/documents/native-inputs/${folder}/upload_x1.png`)).toBe(hash);
    expect(storedImageHash(`C:\\hermes\\native-inputs\\${folder}\\shot.webp`)).toBe(hash);
    expect(storedImageHash(`/srv/${folder}/notes.txt`)).toBeNull();
    expect(storedImageHash(`/srv/${folder.slice(0, 63)}/shot.png`)).toBeNull();
    expect(storedImageHash(`/srv/${folder}/deeper/shot.png`)).toBeNull();
    expect(storedImageHash(`/srv/hermes/api_${hash}.exe`)).toBeNull();
  });

  it('turns recorded paths into pictures, showing links directly', () => {
    const [local, remote] = picturesFromPaths([stored, 'https://example.invalid/pic.png']);
    expect(local).toEqual({ key: hash, name: null, hash, path: stored, thumbnail: null });
    expect(remote.thumbnail).toBe('https://example.invalid/pic.png');
  });
});

describe('a message on its way', () => {
  it('shows its chips the way the sent message will show them', () => {
    const view = sentViewOfChips([
      image('shot'),
      chip('notes'),
      chip('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf', size: 2048 }),
      chipFromHostPath('/workspace/demo-app/src', true, 'project'),
    ]);
    expect(view.pictures).toEqual([
      { key: 'shot', name: 'shot.png', hash: null, path: null, thumbnail: 'data:image/png;base64,AAAA' },
    ]);
    expect(view.files.map((f) => [f.kind, f.name])).toEqual([
      ['text', 'notes.txt'],
      ['file', 'report.pdf'],
      ['folder', 'src'],
    ]);
    expect(view.files[1].detail).toBe('application/pdf, 2 KB');
  });
});
