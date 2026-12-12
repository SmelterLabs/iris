import { describe, expect, it } from 'vitest';
import {
  EXTENSIONS_RELOAD_NOTE,
  isExtensionPageUrl,
  describeExtensionChange,
  extensionStatus,
  menuEntryNote,
  type BrowserExtension,
  type BrowserExtensionChange,
} from './browserExtensions';

function extension(overrides: Partial<BrowserExtension> = {}): BrowserExtension {
  return {
    id: '0123456789abcdef',
    name: 'Demo Notes',
    version: '1.4.2',
    description: null,
    enabled: true,
    hasPopup: true,
    hasOptions: false,
    problem: null,
    ...overrides,
  };
}

function change(overrides: Partial<BrowserExtensionChange> = {}): BrowserExtensionChange {
  const subject = extension();
  return { extensions: [subject], pane: 'reloaded', subject, notLoaded: [], folderLeft: false, paneError: null, loadUnconfirmed: false, ...overrides };
}

describe('what Settings says after a change of the extensions', () => {
  it('says the page was reloaded when one was open', () => {
    expect(describeExtensionChange('added', change())).toEqual({
      tone: 'ok',
      text: 'Added “Demo Notes”. The page in the Browser tab was reloaded to load it.',
    });
    expect(describeExtensionChange('enabled', change()).text).toBe(
      '“Demo Notes” is on. The page in the Browser tab was reloaded to load it.',
    );
    expect(describeExtensionChange('disabled', change()).text).toBe(
      '“Demo Notes” is off. The page in the Browser tab was reloaded without it.',
    );
    expect(describeExtensionChange('removed', change()).text).toBe(
      'Removed “Demo Notes” and deleted its folder. The page in the Browser tab was reloaded without it.',
    );
  });

  it('says when it loads if no page is open', () => {
    expect(describeExtensionChange('added', change({ pane: 'next_open' })).text).toBe(
      'Added “Demo Notes”. It loads the next time the Browser tab is opened.',
    );
    // Nothing to announce about a page that is not there.
    expect(describeExtensionChange('removed', change({ pane: 'next_open' })).text).toBe(
      'Removed “Demo Notes” and deleted its folder.',
    );
    expect(describeExtensionChange('disabled', change({ pane: 'next_open' })).text).toBe(
      '“Demo Notes” is off.',
    );
  });

  it('claims no reload when nothing the engine loads changed', () => {
    expect(describeExtensionChange('removed', change({ pane: 'unchanged' })).text).toBe(
      'Removed “Demo Notes” and deleted its folder.',
    );
  });

  it('warns about an extension the engine refused and a folder that is still there', () => {
    const refused = describeExtensionChange('added', change({ notLoaded: ['Demo Notes', 'Second'] }));
    expect(refused.tone).toBe('warn');
    expect(refused.text).toContain('The browser engine did not load: Demo Notes, Second.');

    const left = describeExtensionChange('removed', change({ pane: 'reloaded', folderLeft: true }));
    expect(left.tone).toBe('warn');
    expect(left.text).toContain('Its folder is still in use and is deleted the next time Iris starts.');
    expect(left.text).not.toContain('deleted its folder');
  });

  it('tells a page of an extension from a web page', () => {
    expect(isExtensionPageUrl('chrome-extension://abcdefghijklmnop/popup.html')).toBe(true);
    expect(isExtensionPageUrl('extension://abcdefghijklmnop/options.html')).toBe(true);
    expect(isExtensionPageUrl('https://example.com/chrome-extension://x')).toBe(false);
    expect(isExtensionPageUrl('about:blank')).toBe(false);
    expect(isExtensionPageUrl('')).toBe(false);
  });

  it('tells an extension that is still loading from one the engine refused', () => {
    const entry = { id: 'aaaaaaaaaaaaaaaa', name: 'Demo Notes', hasPopup: true, hasOptions: false, loaded: false };
    expect(menuEntryNote(entry, true)).toBe('The browser engine is still loading this extension.');
    expect(menuEntryNote(entry, false)).toBe('The browser engine did not load this extension.');
    expect(menuEntryNote({ ...entry, loaded: true }, true)).toBeNull();
  });

  it('says when the engine has not answered for the extensions yet', () => {
    const waiting = describeExtensionChange('enabled', change({ loadUnconfirmed: true }));
    expect(waiting.tone).toBe('warn');
    // The standing note in Settings says why; the change itself must not read as clean.
    expect(describeExtensionChange('enabled', change()).tone).toBe('ok');
  });

  it('says the change is saved when the page could not be started again, and how to retry', () => {
    const failed = describeExtensionChange(
      'added',
      change({ pane: 'failed', paneError: 'The browser engine did not start.' }),
    );
    expect(failed.tone).toBe('warn');
    expect(failed.text).toBe(
      'Added “Demo Notes”. The change is saved, but the Browser tab could not start its page again: ' +
        'The browser engine did not start. Close the workspace rail and open it again to retry.',
    );
    // Nothing claims a reload that did not happen.
    expect(failed.text).not.toContain('was reloaded');

    const bare = describeExtensionChange('removed', change({ pane: 'failed' }));
    expect(bare.tone).toBe('warn');
    expect(bare.text).toContain('could not start its page again. Close the workspace rail');
  });

  it('copes with a change that names no extension', () => {
    expect(describeExtensionChange('removed', change({ subject: null, pane: 'unchanged' })).text).toBe(
      'Removed The extension and deleted its folder.',
    );
  });

  it('tells in advance that the page reloads', () => {
    expect(EXTENSIONS_RELOAD_NOTE).toContain('restarts the page');
    // The restart closes the browser engine, which ends session sign-ins, imported ones too.
    expect(EXTENSIONS_RELOAD_NOTE).toContain('Sign-ins that only last until the browser closes end with it');
    expect(EXTENSIONS_RELOAD_NOTE).toContain('imported');
  });
});

describe('the line under an extension', () => {
  it('names the pages the extensions menu opens', () => {
    expect(extensionStatus(extension())).toBe(
      'Has a pop-up, opened from the extensions menu of the Browser tab.',
    );
    expect(extensionStatus(extension({ hasOptions: true }))).toContain('pop-up and options page');
    expect(extensionStatus(extension({ hasPopup: false }))).toBe('');
  });

  it('shows the problem of a damaged extension instead', () => {
    const problem = 'Its folder is no longer a valid extension. Remove it and add it again.';
    expect(extensionStatus(extension({ problem }))).toBe(problem);
  });
});

describe('a menu entry that cannot open a page', () => {
  const entry = { id: '0123456789abcdef', name: 'Demo Notes', hasPopup: true, hasOptions: false, loaded: true };

  it('says why', () => {
    expect(menuEntryNote(entry)).toBeNull();
    expect(menuEntryNote({ ...entry, loaded: false })).toBe('The browser engine did not load this extension.');
    expect(menuEntryNote({ ...entry, hasPopup: false })).toBe('This extension has no page to open.');
    expect(menuEntryNote({ ...entry, hasPopup: false, hasOptions: true })).toBeNull();
  });
});
