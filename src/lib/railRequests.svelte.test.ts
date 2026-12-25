import { afterEach, describe, expect, it } from 'vitest';
import { railRequests, terminalInputText } from './railRequests.svelte';
import { subagentInspection } from './subagentInspection.svelte';

afterEach(() => {
  railRequests.clear();
  subagentInspection.bindSession(null);
});

describe('requests one pane leaves for a tab of the right rail', () => {
  it('hands a folder to the Files tab once', () => {
    railRequests.showFolderInFiles('/workspace/demo-app');
    expect(railRequests.filesFolder).toBe('/workspace/demo-app');
    expect(railRequests.takeFilesFolder()).toBe('/workspace/demo-app');
    expect(railRequests.takeFilesFolder()).toBeNull();
  });

  it('hands text to the Terminal tab once, and keeps only the latest', () => {
    railRequests.sendToTerminal('first');
    railRequests.sendToTerminal('pnpm run check\n');
    expect(railRequests.takeTerminalInput()).toBe('pnpm run check\n');
    expect(railRequests.takeTerminalInput()).toBeNull();
  });

  it('ignores text with nothing in it', () => {
    railRequests.sendToTerminal(' \n\n');
    expect(railRequests.terminalInput).toBeNull();
  });
});

describe('text put on a command line', () => {
  it('never ends in a line break, so nothing runs until Enter is pressed', () => {
    expect(terminalInputText('pnpm run check\n')).toBe('pnpm run check');
    expect(terminalInputText('pnpm run check\r\n\r\n')).toBe('pnpm run check');
  });

  it('holds nothing a terminal would act on, and keeps tabs', () => {
    expect(terminalInputText('echo one\u001b[201~\n\techo two\u0003\u007f\u009b')).toBe('echo one[201~\n\techo two');
    expect(terminalInputText('ls\u0000\n\u001b\n')).toBe('ls');
  });

  it('keeps the lines of a longer block, with one kind of line end', () => {
    expect(terminalInputText('one\r\ntwo\rthree\n')).not.toMatch(/\r\n/);
    expect(terminalInputText('one\r\ntwo\n').split(/\r|\n/)).toEqual(['one', 'two']);
  });
});

describe('a request for the view of one sub-agent', () => {
  it('shows the worker and is handed out once', () => {
    subagentInspection.request('sub-a', 'steer');
    expect(subagentInspection.inspectedId).toBe('sub-a');
    expect(subagentInspection.takeCommand('sub-b')).toBeNull();
    expect(subagentInspection.takeCommand('sub-a')).toBe('steer');
    expect(subagentInspection.takeCommand('sub-a')).toBeNull();
  });

  it('is dropped when another worker, or none, is shown instead', () => {
    subagentInspection.request('sub-a', 'stop');
    subagentInspection.select('sub-b');
    expect(subagentInspection.command).toBeNull();

    subagentInspection.request('sub-a', 'stop');
    subagentInspection.clear();
    expect(subagentInspection.command).toBeNull();
  });
});
