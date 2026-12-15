// @vitest-environment jsdom
/**
 * Focused component tests for ComputerUseModelRow in both global ("All agents") and per-agent
 * modes: default off state, activation hysteresis, built-in tools toggle, collapsible scope
 * disclosure, generic discovered MCP server chips, comma-separated extra/exit tool inputs,
 * and graceful notices when bridgeAvailable === false or supported === false.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COMPUTER_USE_ROUTE } from '../../agentModels';
import type { ComputerUseRouteConfig, FavoriteModel, ModelOptionsResponse } from '../../types';
import ComputerUseModelRow from './ComputerUseModelRow.svelte';
import { hostToolRoutesResult, type HostToolRoutesView } from './hostToolRoutes';

const OPTIONS: ModelOptionsResponse = {
  model: 'alpha-large',
  provider: 'provider-alpha',
  providers: [
    {
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['alpha-large', 'alpha-small'],
      featuredModels: [],
    },
    {
      slug: 'provider-beta',
      name: 'Provider Beta',
      isCurrent: false,
      isUserDefined: false,
      authenticated: true,
      models: ['beta-one', 'beta-two'],
      featuredModels: [],
      capabilities: {
        'beta-one': { reasoning_efforts: ['low', 'medium', 'high'] },
      },
    },
  ],
};

const BETA_ONE: FavoriteModel = { provider: 'provider-beta', model: 'beta-one' };

const ENABLED: ComputerUseRouteConfig = {
  enabled: true,
  model: BETA_ONE,
  reasoningEffort: 'medium',
  includeBuiltinTools: true,
  mcpServers: ['browser-tools'],
  extraTools: ['capture_viewport'],
  exitTools: ['release_desktop'],
  activation: 'second_call',
};

const READY_HOST: HostToolRoutesView = hostToolRoutesResult({
  bridgeAvailable: true,
  supported: true,
  writable: true,
  computerUse: {
    enabled: true,
    provider: 'provider-beta',
    model: 'beta-one',
    reasoningEffort: 'medium',
    toolsets: ['browser', 'computer_use'],
    mcpServers: ['browser-tools'],
    tools: ['capture_viewport'],
    exitTools: ['release_desktop'],
    minCalls: 2,
    exitAfterNonMatchingRounds: 3,
  },
  availableScopes: {
    toolsets: [
      { name: 'browser', enabled: true },
      { name: 'computer_use', enabled: true },
    ],
    mcpServers: [
      { name: 'browser-tools', enabled: true },
      { name: 'desktop-control', enabled: true },
      { name: 'docs-reader', enabled: false },
    ],
  },
});

const mounted: Array<Record<string, unknown>> = [];
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

function renderRow(overrides: {
  mode?: 'global' | 'agent';
  value?: ComputerUseRouteConfig;
  source?: 'global' | 'agent' | 'host' | null;
  hasOwnOverride?: boolean;
  hostToolRoutes?: HostToolRoutesView;
} = {}) {
  const onChange = vi.fn();
  const onClearOverride = vi.fn();
  const onAdoptHost = vi.fn();
  const props = $state({
    mode: overrides.mode ?? ('agent' as const),
    idPrefix: 'test-cu',
    subject: overrides.mode === 'global' ? 'all agents' : 'Alpha',
    hostName: 'Local Host',
    sourceNote: 'Models offered by Alpha on Local Host',
    options: OPTIONS,
    loading: false,
    loadError: null as string | null,
    favorites: [] as FavoriteModel[],
    busy: false,
    value: overrides.value ?? DEFAULT_COMPUTER_USE_ROUTE,
    source: overrides.source ?? 'agent',
    hasOwnOverride: overrides.hasOwnOverride ?? false,
    hostToolRoutes: overrides.hostToolRoutes ?? READY_HOST,
    checking: false,
    globalSummary: 'Off — use default model',
    retrySummary: 'Beta One (provider-beta) · Medium',
    warning: null,
    onRefresh: vi.fn(),
    onToggleFavorite: vi.fn(),
    onChange,
    onClearOverride,
    onAdoptHost,
    onRetry: vi.fn(),
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ComputerUseModelRow, { target, props }));
  flushSync();
  return { target, props, onChange, onClearOverride, onAdoptHost };
}

afterEach(() => {
  for (const c of mounted.splice(0)) unmount(c);
  document.body.innerHTML = '';
});

describe('ComputerUseModelRow', () => {
  it('renders global off state cleanly and reveals activation and built-in toggle when enabled', () => {
    let view = renderRow({ mode: 'global', value: DEFAULT_COMPUTER_USE_ROUTE });
    expect(text(view.target.querySelector('[data-model-picker-trigger]'))).toContain(
      'Off — use default model',
    );
    expect(view.target.querySelector('[data-computer-use-controls]')).toBeNull();

    for (const c of mounted.splice(0)) unmount(c);
    document.body.innerHTML = '';

    view = renderRow({ mode: 'global', value: ENABLED });
    expect(text(view.target.querySelector('[data-model-picker-trigger]'))).toMatch(/Beta One.*Med/);
    const select = view.target.querySelector<HTMLSelectElement>('[data-computer-use-activation]')!;
    expect(select.value).toBe('second_call');
    select.value = 'immediate';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(view.onChange).toHaveBeenCalledWith(expect.objectContaining({ activation: 'immediate' }));

    const builtin = view.target.querySelector<HTMLInputElement>('[data-computer-use-builtin]')!;
    expect(builtin.checked).toBe(true);
    builtin.checked = false;
    builtin.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(view.onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeBuiltinTools: false }),
    );
  });

  it('renders collapsible scope disclosure with generic MCP server chips and comma-separated tool inputs', () => {
    const view = renderRow({ mode: 'agent', value: ENABLED, source: 'agent' });
    const scope = view.target.querySelector('details[data-computer-use-scope]')!;
    expect(scope).not.toBeNull();
    expect(text(scope.querySelector('[data-computer-use-scope-summary]'))).toBe(
      'Built-in tools · 1 MCP server · 1 extra tool · 1 exit tool',
    );

    const chips = [...scope.querySelectorAll('[data-computer-use-mcp]')].map((el) =>
      el.getAttribute('data-computer-use-mcp'),
    );
    expect(chips).toEqual(['browser-tools', 'desktop-control', 'docs-reader']);
    expect(text(scope.querySelector('[data-computer-use-mcp="docs-reader"]'))).toContain('(disabled)');

    // Toggle desktop-control MCP chip on.
    const desktopCheckbox = scope.querySelector<HTMLInputElement>(
      '[data-computer-use-mcp="desktop-control"] input',
    )!;
    expect(desktopCheckbox.checked).toBe(false);
    desktopCheckbox.click();
    flushSync();
    expect(view.onChange).toHaveBeenCalledWith(
      expect.objectContaining({ mcpServers: ['browser-tools', 'desktop-control'] }),
    );

    // Edit comma-separated extraTools and exitTools inputs.
    const extraInput = scope.querySelector<HTMLInputElement>('[data-computer-use-extra-tools]')!;
    extraInput.value = 'desktop_click, take_screenshot';
    extraInput.dispatchEvent(new Event('input', { bubbles: true }));
    extraInput.dispatchEvent(new Event('blur'));
    flushSync();
    expect(view.onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ extraTools: ['desktop_click', 'take_screenshot'] }),
    );

    const exitInput = scope.querySelector<HTMLInputElement>('[data-computer-use-exit-tools]')!;
    exitInput.value = 'release_session, close_browser';
    exitInput.dispatchEvent(new Event('input', { bubbles: true }));
    exitInput.dispatchEvent(new Event('blur'));
    flushSync();
    expect(view.onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ exitTools: ['release_session', 'close_browser'] }),
    );
  });

  it('shows graceful notices and still lets users configure Iris when bridgeAvailable or supported is false', () => {
    const absentHost = hostToolRoutesResult({
      bridgeAvailable: false,
      supported: false,
      writable: false,
      computerUse: null,
      availableScopes: { toolsets: [], mcpServers: [] },
    });
    let view = renderRow({
      mode: 'agent',
      value: ENABLED,
      source: null,
      hasOwnOverride: true,
      hostToolRoutes: absentHost,
    });
    expect(view.target.querySelector('[data-agent-computer-use-absent]')).not.toBeNull();
    expect(text(view.target.querySelector('[data-agent-computer-use-absent]'))).toContain(
      'tool_routes',
    );
    // Picker and Use global remain editable even without bridge so settings still save in Iris.
    expect(view.target.querySelector('[data-model-picker-trigger]')).not.toBeNull();
    view.target.querySelector<HTMLButtonElement>('[data-agent-clear-computer-use]')!.click();
    expect(view.onClearOverride).toHaveBeenCalledTimes(1);

    for (const c of mounted.splice(0)) unmount(c);
    document.body.innerHTML = '';

    const unsupportedHost = hostToolRoutesResult({
      bridgeAvailable: true,
      supported: false,
      writable: true,
      computerUse: null,
      availableScopes: { toolsets: [], mcpServers: [] },
    });
    view = renderRow({
      mode: 'agent',
      value: ENABLED,
      source: 'agent',
      hostToolRoutes: unsupportedHost,
    });
    expect(text(view.target.querySelector('[data-agent-computer-use-unsupported]'))).toContain(
      'Needs Hermes update',
    );
    expect(view.target.querySelector('[data-model-picker-trigger]')).not.toBeNull();
  });
});
