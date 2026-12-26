import { describe, expect, it } from 'vitest';
import {
  DOCKER_EXAMPLE_COMMAND,
  DOCKER_EXAMPLE_URL,
  MAX_SANDBOX_DESCRIPTION_CHARS,
  MAX_SANDBOX_NAME_CHARS,
  MAX_SANDBOX_URL_CHARS,
  SANDBOX_TEMPLATES,
  describeProbe,
  describeReachability,
  emptySandboxForm,
  formFromTemplate,
  parseAgentTools,
  pickSandbox,
  probeMatchesUrl,
  reachabilityOf,
  safeSandboxUrl,
  sandboxForTool,
  sandboxesReleasedBy,
  sandboxFormFrom,
  sandboxTemplate,
  sandboxUrlError,
  sandboxView,
  toSandboxInput,
  validateSandboxForm,
  type SandboxConfig,
  type SandboxProbeResult,
} from './sandboxes';

const MAIN: SandboxConfig = {
  id: 'sandbox-main',
  name: 'Workstation Sandbox',
  url: 'https://sandbox.example.com/',
  description: 'Persistent browser with saved logins',
  displayMode: 'embedded',
};
const LOCAL: SandboxConfig = {
  id: 'sandbox-local',
  name: 'Local Docker Browser',
  url: 'http://localhost:6901/',
  description: null,
  displayMode: 'window',
};

function probe(overrides: Partial<SandboxProbeResult> = {}): SandboxProbeResult {
  return {
    outcome: 'reachable',
    message: 'The sandbox answered.',
    displayMode: 'embedded',
    reason: 'no_restriction',
    httpStatus: 200,
    latencyMs: 12,
    url: 'https://sandbox.example.com/',
    ...overrides,
  };
}

describe('sandbox address rules', () => {
  it('accepts http and https addresses', () => {
    for (const url of [
      'https://sandbox.example.com/',
      '  https://sandbox.example.com  ',
      'http://localhost:6901',
      'http://127.0.0.1:6901/vnc.html?autoconnect=true&resize=remote',
      'https://sandbox.example.com:8443/desk/#view',
    ]) {
      expect(sandboxUrlError(url), url).toBeNull();
    }
  });

  it('refuses everything else', () => {
    for (const url of [
      '',
      '   ',
      'sandbox.example.com',
      'javascript:void(0)',
      'JAVASCRIPT:void(0)',
      'file:///workspace/demo-app/index.html',
      'data:text/html,<p>hello</p>',
      'ftp://sandbox.example.com/',
      'tauri://localhost/',
      'about:blank',
      'blob:https://sandbox.example.com/1234',
      'https://',
      'https://sandbox.example.com/a b',
      'https://user:secret@sandbox.example.com/',
      'https://user@sandbox.example.com/',
      'https://sandbox.example.com/vnc.html?password=secret',
      'https://sandbox.example.com/vnc.html?autoconnect=1&Password=secret',
      `https://sandbox.example.com/${'a'.repeat(MAX_SANDBOX_URL_CHARS)}`,
    ]) {
      expect(sandboxUrlError(url), url).not.toBeNull();
    }
  });

  it('only hands a frame an address that passed the rules', () => {
    expect(safeSandboxUrl('https://sandbox.example.com')).toBe('https://sandbox.example.com/');
    expect(safeSandboxUrl(' http://localhost:6901 ')).toBe('http://localhost:6901/');
    expect(safeSandboxUrl('javascript:void(0)')).toBeNull();
    expect(safeSandboxUrl('file:///workspace/demo-app')).toBeNull();
    expect(safeSandboxUrl('')).toBeNull();
    expect(safeSandboxUrl(null)).toBeNull();
    expect(safeSandboxUrl(undefined)).toBeNull();
  });
});

describe('sandbox form', () => {
  it('reports each invalid field', () => {
    expect(validateSandboxForm(emptySandboxForm(), [], null)).toEqual({
      name: 'Enter a name.',
      url: expect.stringContaining('Enter the sandbox address'),
    });
    const errors = validateSandboxForm(
      {
        name: 'n'.repeat(MAX_SANDBOX_NAME_CHARS + 1),
        url: 'file:///workspace/demo-app',
        description: 'd'.repeat(MAX_SANDBOX_DESCRIPTION_CHARS + 1),
        displayMode: 'embedded',
        agentTools: Array.from({ length: 21 }, (_, n) => `tool_${n}`).join(', '),
        releaseTools: Array.from({ length: 21 }, (_, n) => `tool_${n}`).join(', '),
      },
      [],
      null,
    );
    expect(Object.keys(errors).sort()).toEqual(['agentTools', 'description', 'name', 'releaseTools', 'url']);
    expect(
      validateSandboxForm({ ...sandboxFormFrom(MAIN), agentTools: 't'.repeat(101) }, [], null),
    ).toEqual({ agentTools: 'Use tool names of at most 100 characters.' });
    expect(
      validateSandboxForm({ ...sandboxFormFrom(MAIN), releaseTools: 't'.repeat(101) }, [], null),
    ).toEqual({ releaseTools: 'Use tool names of at most 100 characters.' });
  });

  it('refuses a name another sandbox uses, but not its own', () => {
    const form = { ...sandboxFormFrom(MAIN), name: ' workstation sandbox ' };
    expect(validateSandboxForm(form, [MAIN, LOCAL], null).name).toBe(
      'Another sandbox already uses this name.',
    );
    expect(validateSandboxForm(form, [MAIN, LOCAL], MAIN.id)).toEqual({});
  });

  it('turns a form into trimmed input, with an empty description as null', () => {
    expect(
      toSandboxInput({
        name: '  Workstation Sandbox ',
        url: ' https://sandbox.example.com/ ',
        description: '   ',
        displayMode: 'window',
        agentTools: ' remote_browser,\n remote_computer , ,Remote_Browser',
        releaseTools: 'remote_release, ,REMOTE_RELEASE\nremote_done',
      }),
    ).toEqual({
      name: 'Workstation Sandbox',
      url: 'https://sandbox.example.com/',
      description: null,
      displayMode: 'window',
      agentTools: ['remote_browser', 'remote_computer'],
      releaseTools: ['remote_release', 'remote_done'],
    });
    expect(sandboxFormFrom(LOCAL)).toEqual({
      name: 'Local Docker Browser',
      url: 'http://localhost:6901/',
      description: '',
      displayMode: 'window',
      agentTools: '',
      releaseTools: '',
    });
    expect(
      sandboxFormFrom({ ...MAIN, agentTools: ['remote_browser', 'remote_computer'] }).agentTools,
    ).toBe('remote_browser, remote_computer');
    expect(parseAgentTools('  ')).toEqual([]);
  });
});

describe('the sandbox an agent tool works in', () => {
  const DESKTOP: SandboxConfig = { ...MAIN, agentTools: ['remote_browser', 'Remote-Computer'] };
  const OTHER: SandboxConfig = { ...LOCAL, agentTools: ['kasm'] };

  it('matches a listed name inside the tool name, whatever the case and punctuation', () => {
    expect(sandboxForTool([OTHER, DESKTOP], 'mcp__sandbox__remote_browser_click', '')).toBe(DESKTOP);
    expect(sandboxForTool([OTHER, DESKTOP], 'mcp__sandbox__remote_computer_run_steps', '')).toBe(DESKTOP);
    expect(sandboxForTool([OTHER, DESKTOP], 'kasm_open', '')).toBe(OTHER);
    expect(sandboxForTool([OTHER, DESKTOP], 'mcp__sandbox__list_desktops', '')).toBeNull();
  });

  it('reads the preview of the wrapper tool, where the gateway names the real one', () => {
    expect(sandboxForTool([DESKTOP], 'tool_call', 'Sandbox \u00b7 remote browser click')).toBe(DESKTOP);
    expect(sandboxForTool([DESKTOP], 'tool_call', 'Mail \u00b7 fetch emails')).toBeNull();
  });

  it('never matches the free text of another tool, or a sandbox that lists nothing', () => {
    expect(sandboxForTool([DESKTOP], 'terminal', 'grep remote_browser notes.txt')).toBeNull();
    expect(sandboxForTool([MAIN, LOCAL], 'mcp__sandbox__remote_browser_click', '')).toBeNull();
    expect(sandboxForTool([{ ...MAIN, agentTools: ['', ' _ '] }], 'anything', '')).toBeNull();
    expect(sandboxForTool([], 'mcp__sandbox__remote_browser_click', '')).toBeNull();
  });

  it('tells the tools that give a sandbox back from those that work in it', () => {
    const desk: SandboxConfig = { ...DESKTOP, releaseTools: ['remote_browser_release'] };
    const released = (tool: string, preview = '') => sandboxesReleasedBy([OTHER, desk], tool, preview);
    expect(released('mcp__sandbox__remote_browser_release')).toEqual([desk]);
    expect(released('mcp__sandbox__remote_browser_click')).toEqual([]);
    expect(released('terminal', 'remote_browser_release')).toEqual([]);
    expect(sandboxForTool([desk], 'mcp__sandbox__remote_browser_release', '')).toBeNull();
    // The wrapper names its first tool and the number of others.
    expect(released('tool_call', 'Sandbox \u00b7 remote browser release +2')).toEqual([desk]);
    expect(released('tool_call', 'Sandbox \u00b7 remote browser click +1')).toEqual([]);
    // One release tool can serve several sandboxes.
    const twin: SandboxConfig = { ...OTHER, releaseTools: ['release'] };
    expect(sandboxesReleasedBy([twin, desk], 'remote_browser_release', '')).toEqual([twin, desk]);
  });
});

describe('quick-start templates', () => {
  it('offers the four starting points in order', () => {
    expect(SANDBOX_TEMPLATES.map((t) => t.title)).toEqual([
      'Self-hosted VPS / noVNC',
      'Kasm Workspaces',
      'Local Docker Browser',
      'Custom URL',
    ]);
    expect(sandboxTemplate('local-docker')?.url).toBe('http://localhost:6901');
    expect(sandboxTemplate('missing')).toBeUndefined();
  });

  it('fills in only invented or local addresses, each one acceptable or plainly unfinished', () => {
    for (const template of SANDBOX_TEMPLATES) {
      const host = template.id === 'custom' ? null : new URL(template.url).hostname;
      if (host) expect(host === 'localhost' || host.endsWith('.example.com'), template.url).toBe(true);
    }
    // Custom starts with the scheme only: the form will not save it until an address is typed.
    expect(sandboxUrlError(sandboxTemplate('custom')!.url)).not.toBeNull();
    expect(sandboxUrlError(sandboxTemplate('kasm')!.url)).toBeNull();
  });

  it('numbers a name that is already taken', () => {
    const template = sandboxTemplate('local-docker')!;
    expect(formFromTemplate(template).name).toBe('Local Docker Browser');
    expect(formFromTemplate(template, [LOCAL]).name).toBe('Local Docker Browser 2');
    expect(
      formFromTemplate(template, [LOCAL, { name: 'local docker browser 2' }]).name,
    ).toBe('Local Docker Browser 3');
    expect(formFromTemplate(sandboxTemplate('custom')!, [LOCAL]).name).toBe('');
  });

  it('gives a Docker command that matches the Local Docker Browser address', () => {
    const port = new URL(DOCKER_EXAMPLE_URL).port;
    expect(sandboxTemplate('local-docker')!.url).toBe(DOCKER_EXAMPLE_URL);
    expect(DOCKER_EXAMPLE_COMMAND).toContain(`-p 127.0.0.1:${port}:3000`);
    // The profile is kept in a named volume, and the browser is not published to the network.
    expect(DOCKER_EXAMPLE_COMMAND).toContain('-v iris-browser-config:/config');
    expect(DOCKER_EXAMPLE_COMMAND).not.toMatch(/-p \d+:\d+/);
    expect(DOCKER_EXAMPLE_COMMAND).toMatch(/^docker run -d /);
    expect(DOCKER_EXAMPLE_COMMAND).not.toContain('\n');
  });
});

describe('connection test results', () => {
  it('names the result and its tone', () => {
    expect(describeProbe(probe())).toEqual({ tone: 'ok', title: 'Reachable. Shows inside the rail' });
    expect(describeProbe(probe({ displayMode: 'window', reason: 'x_frame_options_deny' }))).toEqual({
      tone: 'warn',
      title: 'Reachable. Opens in its own window',
    });
    expect(describeProbe(probe({ outcome: 'unreachable', displayMode: null })).tone).toBe('err');
    expect(describeProbe(probe({ outcome: 'server_error', displayMode: null })).tone).toBe('err');
    expect(describeProbe(probe({ outcome: 'invalid_url', displayMode: null })).title).toBe(
      'Address not valid',
    );
  });

  it('knows whether a result belongs to the address in the form', () => {
    expect(probeMatchesUrl(probe(), 'https://sandbox.example.com')).toBe(true);
    expect(probeMatchesUrl(probe(), ' https://sandbox.example.com/ ')).toBe(true);
    expect(probeMatchesUrl(probe(), 'https://sandbox.example.com/desk')).toBe(false);
    expect(probeMatchesUrl(probe({ url: null }), 'https://sandbox.example.com/')).toBe(false);
    expect(probeMatchesUrl(null, 'https://sandbox.example.com/')).toBe(false);
  });

  it('describes reachability for the indicator', () => {
    expect(reachabilityOf(null, false)).toBe('unknown');
    expect(reachabilityOf(null, true)).toBe('checking');
    expect(reachabilityOf(probe(), true)).toBe('reachable');
    expect(reachabilityOf(probe({ outcome: 'unreachable' }), false)).toBe('unreachable');
    expect(reachabilityOf(probe({ outcome: 'server_error' }), false)).toBe('unreachable');
    expect(describeReachability('reachable')).toEqual({ tone: 'ok', label: 'Reachable' });
    expect(describeReachability('unreachable').tone).toBe('err');
  });
});

describe('what the Sandbox tab shows', () => {
  it('shows the selected sandbox, else the first, else nothing', () => {
    expect(pickSandbox([MAIN, LOCAL], 'sandbox-local')).toBe(LOCAL);
    expect(pickSandbox([MAIN, LOCAL], 'removed')).toBe(MAIN);
    expect(pickSandbox([MAIN, LOCAL], null)).toBe(MAIN);
    expect(pickSandbox([], 'sandbox-main')).toBeNull();
  });

  it('mounts a frame only for a connected, embedded sandbox whose test passed', () => {
    expect(sandboxView(MAIN, true, probe())).toBe('frame');
    // Never before the test has finished.
    expect(sandboxView(MAIN, true, null)).toBe('checking');
    expect(sandboxView(MAIN, false, probe())).toBe('disconnected');
    expect(sandboxView(MAIN, true, probe({ outcome: 'unreachable', displayMode: null }))).toBe(
      'unreachable',
    );
    expect(sandboxView(MAIN, true, probe({ outcome: 'server_error', displayMode: null }))).toBe(
      'unreachable',
    );
    // Saved as embedded, but the page now refuses to be framed: explain, never a blank frame.
    expect(sandboxView(MAIN, true, probe({ displayMode: 'window' }))).toBe('blocked');
  });

  it('never frames a sandbox set to its own window, or one without a usable address', () => {
    expect(sandboxView(LOCAL, true, probe())).toBe('window');
    expect(sandboxView(LOCAL, false, null)).toBe('window');
    expect(sandboxView({ url: 'javascript:void(0)', displayMode: 'embedded' }, true, probe())).toBe(
      'invalid',
    );
    expect(sandboxView({ url: 'file:///workspace/demo-app', displayMode: 'window' }, true, null)).toBe(
      'invalid',
    );
  });
});
