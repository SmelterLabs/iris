import { describe, expect, it } from 'vitest';
import {
  TERMINAL_THEME_TOKENS,
  appendBlockToDraft,
  exitNotice,
  fencedCodeBlock,
  folderName,
  isLocalBaseUrl,
  terminalStartFolder,
  terminalTabTitle,
  terminalThemeFrom,
} from './terminal';

describe('isLocalBaseUrl', () => {
  it('accepts loopback addresses with any port, path or letter case', () => {
    for (const url of [
      'http://127.0.0.1:8642',
      'http://localhost:8642/p/agent-alpha',
      'HTTPS://LocalHost',
      'http://[::1]:8642',
      ' http://127.0.0.1 ',
    ]) {
      expect(isLocalBaseUrl(url), url).toBe(true);
    }
  });

  it('rejects other hosts and missing addresses', () => {
    for (const url of ['http://host-remote:8642', 'https://gateway.example.com', 'http://127.0.0.10', '', null, undefined]) {
      expect(isLocalBaseUrl(url), String(url)).toBe(false);
    }
  });
});

describe('terminalStartFolder', () => {
  it("uses the session's folder, then its repository root, on this computer", () => {
    expect(terminalStartFolder({ cwd: '/workspace/demo-app', gitRepoRoot: '/workspace' }, true)).toBe(
      '/workspace/demo-app',
    );
    expect(terminalStartFolder({ cwd: null, gitRepoRoot: '/workspace/demo-app' }, true)).toBe(
      '/workspace/demo-app',
    );
    expect(terminalStartFolder({ cwd: '  ', gitRepoRoot: null }, true)).toBeNull();
  });

  it('means the home folder without a session or for a session on another computer', () => {
    expect(terminalStartFolder(null, true)).toBeNull();
    expect(terminalStartFolder({ cwd: '/workspace/demo-app' }, false)).toBeNull();
  });

  it('never adopts a remote native HTTPS session path for the local PTY shell', () => {
    const remoteNativeUrl = 'https://remote-gw.example.test:9120';
    expect(isLocalBaseUrl(remoteNativeUrl)).toBe(false);
    expect(
      terminalStartFolder(
        { cwd: '/srv/remote-app', gitRepoRoot: '/srv/remote-app' },
        isLocalBaseUrl(remoteNativeUrl),
      ),
    ).toBeNull();
  });
});

describe('terminalTabTitle', () => {
  it('names a sub-tab after its folder', () => {
    expect(folderName('/workspace/demo-app/')).toBe('demo-app');
    expect(folderName('C:\\workspace\\demo-app')).toBe('demo-app');
    expect(terminalTabTitle('/workspace/demo-app', [])).toBe('demo-app');
    expect(terminalTabTitle(null, [])).toBe('Shell');
  });

  it('numbers a name that is already open', () => {
    expect(terminalTabTitle('/workspace/demo-app', ['demo-app'])).toBe('demo-app 2');
    expect(terminalTabTitle('/workspace/demo-app', ['demo-app', 'demo-app 2'])).toBe('demo-app 3');
    // A closed sub-tab frees its name.
    expect(terminalTabTitle('/workspace/demo-app', ['demo-app 2'])).toBe('demo-app');
  });
});

describe('fencedCodeBlock', () => {
  it('wraps terminal text in a fence, without the padding a terminal adds', () => {
    expect(fencedCodeBlock('\r\n$ run-tests   \r\nerror: 2 failed\t\n\n')).toBe(
      '```\n$ run-tests\nerror: 2 failed\n```',
    );
  });

  it('keeps indentation and blank lines inside the text', () => {
    expect(fencedCodeBlock('first\n\n  indented')).toBe('```\nfirst\n\n  indented\n```');
  });

  it('uses a fence longer than any run of backticks in the text', () => {
    expect(fencedCodeBlock('echo ```done```')).toBe('````\necho ```done```\n````');
    expect(fencedCodeBlock('a ````` b')).toBe('``````\na ````` b\n``````');
  });

  it('gives nothing for a selection of only blank space', () => {
    expect(fencedCodeBlock('')).toBe('');
    expect(fencedCodeBlock('  \r\n \n')).toBe('');
  });
});

describe('appendBlockToDraft', () => {
  it('puts the block on its own lines after what is already written', () => {
    expect(appendBlockToDraft('', '```\nx\n```')).toBe('```\nx\n```\n');
    expect(appendBlockToDraft('Why does this fail?  \n', '```\nx\n```')).toBe(
      'Why does this fail?\n\n```\nx\n```\n',
    );
  });

  it('leaves the draft alone when there is nothing to add', () => {
    expect(appendBlockToDraft('typed so far', '')).toBe('typed so far');
  });
});

describe('terminalThemeFrom', () => {
  it('takes every color from a theme token', () => {
    const asked: string[] = [];
    const theme = terminalThemeFrom((token) => {
      asked.push(token);
      return `color-of(${token})`;
    });
    expect(asked.sort()).toEqual(Object.values(TERMINAL_THEME_TOKENS).sort());
    expect(theme.foreground).toBe('color-of(--text)');
    expect(theme.red).toBe('color-of(--err)');
    expect(theme.background).toBe('color-of(--glass-code-bg)');
    expect(Object.keys(theme).sort()).toEqual(Object.keys(TERMINAL_THEME_TOKENS).sort());
  });

  it('names tokens only, never a color', () => {
    for (const token of Object.values(TERMINAL_THEME_TOKENS)) {
      expect(token).toMatch(/^--[a-z0-9-]+$/);
    }
  });

  it('uses tokens the theme defines', async () => {
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const dusk = fs.readFileSync(new URL('../theme/dusk.css', import.meta.url), 'utf8');
    for (const token of Object.values(TERMINAL_THEME_TOKENS)) {
      expect(dusk, token).toContain(`${token}:`);
    }
  });

  it('leaves out a token the theme does not define', () => {
    const theme = terminalThemeFrom((token) => (token === '--text' ? ' rgb(1, 2, 3) ' : ''));
    expect(theme).toEqual({ foreground: 'rgb(1, 2, 3)' });
  });
});

describe('exitNotice', () => {
  it('says how the shell ended', () => {
    expect(exitNotice(0)).toBe('Shell ended with exit code 0.');
    expect(exitNotice(3)).toBe('Shell ended with exit code 3.');
    expect(exitNotice(null)).toBe('Shell ended.');
  });
});
