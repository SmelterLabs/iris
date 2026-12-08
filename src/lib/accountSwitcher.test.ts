import { describe, expect, it } from 'vitest';
import {
  accountLabel,
  buildSwitchRequest,
  currentSelection,
  emptySwitcherConfig,
  hasSwitchChanges,
  hasSwitcherWarnings,
  issuesByField,
  sameSwitcherConfig,
  switchProgress,
} from './accountSwitcher';
import type { HostHealthStatus, SwitcherOperation, SwitcherStatus } from './types';

function status(patch: Partial<SwitcherStatus> = {}): SwitcherStatus {
  return {
    configured: true,
    hostId: 'host-local',
    setupNeeded: false,
    inProgress: false,
    scope: 'All profiles on this host',
    codex: {
      selected: 'acct-a',
      state: null,
      accounts: [
        { key: 'acct-a', label: 'Primary', email: 'a@example.com', loggedIn: true, unreadable: false },
        { key: 'acct-c', label: 'Spare', email: 'c@example.com', loggedIn: false, unreadable: false },
      ],
      warnings: [],
    },
    claude: {
      selected: 'acct-b',
      state: 'set',
      accounts: [
        { key: 'acct-b', label: 'Team', email: 'b@example.com', loggedIn: true, unreadable: false },
        { key: 'acct-d', label: 'Solo', email: 'd@example.com', loggedIn: true, unreadable: false },
      ],
      warnings: [],
    },
    lastOperation: null,
    blockers: [],
    ...patch,
  };
}

function operation(state: string, message: string | null = null): SwitcherOperation {
  return { operationId: 'op-1', state, message, startedAt: 1, finishedAt: 2, restarts: true };
}

function health(hostId: string, online: boolean): HostHealthStatus {
  return {
    hostId,
    name: hostId,
    baseUrl: 'http://127.0.0.1:8642',
    online,
    status: online ? 'ok' : 'offline',
    version: null,
    gatewayState: null,
    activeRuns: 0,
    latencyMs: 1,
    hasSecret: true,
    error: null,
  };
}

describe('account selection', () => {
  it('labels accounts and falls back to the key', () => {
    const s = status();
    expect(accountLabel(s.codex.accounts, 'acct-a')).toBe('Primary');
    expect(accountLabel(s.codex.accounts, 'acct-x')).toBe('acct-x');
    expect(accountLabel(s.codex.accounts, null)).toBe('—');
  });

  it('starts from the active accounts, or the first one when none is active', () => {
    expect(currentSelection(status())).toEqual({ codex: 'acct-a', claude: 'acct-b' });
    const none = status();
    none.claude.selected = null;
    expect(currentSelection(none).claude).toBe('acct-b');
    expect(currentSelection(null)).toEqual({ codex: '', claude: '' });
  });

  it('requests only the providers that change', () => {
    const s = status();
    expect(buildSwitchRequest(s, { codex: 'acct-a', claude: 'acct-b' })).toEqual({});
    expect(buildSwitchRequest(s, { codex: 'acct-c', claude: 'acct-b' })).toEqual({ codex: 'acct-c' });
    expect(buildSwitchRequest(s, { codex: 'acct-c', claude: 'acct-d' })).toEqual({
      codex: 'acct-c',
      claude: 'acct-d',
    });
    expect(hasSwitchChanges(s, { codex: 'acct-a', claude: 'acct-b' })).toBe(false);
    expect(hasSwitchChanges(s, { codex: 'acct-a', claude: 'acct-d' })).toBe(true);
  });

  it('requests nothing when the switcher is off or nothing is chosen', () => {
    expect(buildSwitchRequest(null, { codex: 'acct-c', claude: 'acct-d' })).toEqual({});
    expect(buildSwitchRequest(status({ configured: false }), { codex: 'acct-c', claude: '' })).toEqual({});
    expect(buildSwitchRequest(status(), { codex: '', claude: '' })).toEqual({});
  });

  it('flags warnings and switches in progress', () => {
    expect(hasSwitcherWarnings(status())).toBe(false);
    expect(hasSwitcherWarnings(status({ inProgress: true }))).toBe(true);
    const warned = status();
    warned.codex.warnings = ['Selected account is signed out.'];
    expect(hasSwitcherWarnings(warned)).toBe(true);
    expect(hasSwitcherWarnings(null)).toBe(false);
  });
});

describe('switchProgress', () => {
  const online = [health('host-local', true), health('host-remote', true)];
  const localDown = [health('host-local', false), health('host-remote', true)];

  it('keeps working while the switcher is busy or has no final state', () => {
    expect(switchProgress(status({ inProgress: true, lastOperation: operation('complete') }), online, 'host-local')).toEqual({ phase: 'working' });
    expect(switchProgress(status({ lastOperation: operation('accepted') }), online, 'host-local')).toEqual({ phase: 'working' });
    expect(switchProgress(status(), online, 'host-local')).toEqual({ phase: 'working' });
  });

  it('waits for the target gateway before calling a switch complete', () => {
    const done = status({ lastOperation: operation('complete', 'Switched cleanly') });
    expect(switchProgress(done, localDown, 'host-local')).toEqual({ phase: 'reconnecting' });
    expect(switchProgress(done, online, 'host-local')).toEqual({ phase: 'complete', message: 'Switched cleanly' });
  });

  it('accepts any online host when the switcher names none', () => {
    const done = status({ lastOperation: operation('complete') });
    expect(switchProgress(done, localDown, null).phase).toBe('complete');
    expect(switchProgress(done, [health('host-local', false)], null)).toEqual({ phase: 'reconnecting' });
    expect(switchProgress(done, [], null)).toEqual({ phase: 'reconnecting' });
  });

  it('reports a failed switch at once, without waiting for the gateway', () => {
    expect(switchProgress(status({ lastOperation: operation('failed', 'Sign-in missing') }), localDown, 'host-local')).toEqual({
      phase: 'failed',
      message: 'Sign-in missing',
    });
    expect(switchProgress(status({ lastOperation: operation('cancelled') }), online, 'host-local')).toEqual({
      phase: 'failed',
      message: 'Switch ended with state: cancelled',
    });
  });
});

describe('switcher configuration helpers', () => {
  it('compares configurations ignoring surrounding spaces and empty hosts', () => {
    const base = { enabled: true, pythonPath: 'python', dashboardDir: '/workspace/switcher', hostId: null };
    expect(sameSwitcherConfig(base, { ...base, pythonPath: ' python ', hostId: '' })).toBe(true);
    expect(sameSwitcherConfig(base, { ...base, enabled: false })).toBe(false);
    expect(sameSwitcherConfig(base, { ...base, hostId: 'host-local' })).toBe(false);
    expect(emptySwitcherConfig()).toEqual({ enabled: false, pythonPath: '', dashboardDir: '', hostId: null });
  });

  it('keeps the first issue for each field', () => {
    expect(
      issuesByField([
        { field: 'dashboardDir', message: 'This folder does not exist.' },
        { field: 'dashboardDir', message: 'Second message.' },
        { field: 'hostId', message: 'This host is not in your Iris configuration.' },
      ]),
    ).toEqual({
      dashboardDir: 'This folder does not exist.',
      hostId: 'This host is not in your Iris configuration.',
    });
    expect(issuesByField([])).toEqual({});
  });
});
