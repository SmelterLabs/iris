// @vitest-environment jsdom
/**
 * Conditional first-run connection readiness checklist:
 * - Renders nothing when all required checks pass (even when bridge plugin is not installed).
 * - Shows targeted 1-click actions for missing Hermes, stopped local gateway, older Hermes
 *   needing HTTP API mode, remote unreachable host, and missing model provider.
 * - Supports collapsing and session dismissal.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HERMES_INSTALL_DOCS_URL, needsReadinessAttention } from '../connectionReadiness';
import type { ConnectionReadiness } from '../types';
import ConnectionChecklist from './ConnectionChecklist.svelte';

let mounted: Array<ReturnType<typeof mount>> = [];

function baseReadiness(patch: Partial<ConnectionReadiness> = {}): ConnectionReadiness {
  return {
    hostId: 'host-local',
    hostName: 'Local Gateway',
    agentId: 'agent-alpha',
    isLocal: true,
    transportMode: 'native',
    hermesInstalled: true,
    gatewayRunning: true,
    connected: true,
    nativeUnsupported: false,
    authFailed: false,
    modelReady: true,
    bridgeStatus: 'current',
    bundledBridgeAvailable: true,
    canStartLocalGateway: false,
    canSwitchToHttp: false,
    ...patch,
  };
}

function renderChecklist(readiness: ConnectionReadiness | null, overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onRetry: vi.fn(),
    onStartGateway: vi.fn(),
    onSwitchToHttp: vi.fn(),
    onOpenGateways: vi.fn(),
    onOpenProviders: vi.fn(),
    onInstallBridge: vi.fn(),
    onOpenHermesDocs: vi.fn(),
    onDismiss: vi.fn(),
  };
  const props = $state({
    readiness,
    checking: false,
    busyAction: null,
    actionError: null,
    dismissed: false,
    ...callbacks,
    ...overrides,
  });
  const handle = mount(ConnectionChecklist, { target: document.body, props: props as never });
  mounted.push(handle);
  flushSync();
  return { props, callbacks };
}

afterEach(async () => {
  for (const h of mounted) await unmount(h);
  mounted = [];
  document.body.innerHTML = '';
});

describe('ConnectionChecklist', () => {
  it('renders nothing when healthy, even if the optional bridge plugin is not installed', () => {
    const healthy = baseReadiness({ bridgeStatus: 'not_installed' });
    expect(needsReadinessAttention(healthy)).toBe(false);
    renderChecklist(healthy);
    expect(document.querySelector('[data-connection-checklist]')).toBeNull();
  });

  it('shows install docs and remote gateway actions when Hermes is not installed locally', () => {
    const { callbacks } = renderChecklist(
      baseReadiness({
        hermesInstalled: false,
        gatewayRunning: false,
        connected: false,
        modelReady: false,
      }),
    );

    expect(document.querySelector('[data-connection-checklist]')).not.toBeNull();
    expect(document.querySelector('[data-checklist-item="hermes"]')?.getAttribute('data-status')).toBe('failed');

    document.querySelector<HTMLButtonElement>('[data-checklist-action="hermes-docs"]')!.click();
    expect(callbacks.onOpenHermesDocs).toHaveBeenCalledWith(HERMES_INSTALL_DOCS_URL);

    document.querySelector<HTMLButtonElement>('[data-checklist-action="add-remote"]')!.click();
    expect(callbacks.onOpenGateways).toHaveBeenCalledTimes(1);
  });

  it('shows Start gateway and Retry when local gateway is stopped', () => {
    const { callbacks } = renderChecklist(
      baseReadiness({
        hermesInstalled: true,
        gatewayRunning: false,
        connected: false,
        modelReady: false,
        canStartLocalGateway: true,
      }),
    );

    expect(document.querySelector('[data-checklist-item="hermes"]')?.getAttribute('data-status')).toBe('ok');
    expect(document.querySelector('[data-checklist-item="gateway"]')?.getAttribute('data-status')).toBe('failed');

    document.querySelector<HTMLButtonElement>('[data-checklist-action="start-gateway"]')!.click();
    expect(callbacks.onStartGateway).toHaveBeenCalledTimes(1);

    document.querySelector<HTMLButtonElement>('[data-checklist-action="retry"]')!.click();
    expect(callbacks.onRetry).toHaveBeenCalledTimes(1);
  });

  it('surfaces the Switch to HTTP API (:8642) shortcut when older Hermes lacks native support', () => {
    const { callbacks } = renderChecklist(
      baseReadiness({
        hermesInstalled: true,
        gatewayRunning: false,
        connected: false,
        modelReady: false,
        nativeUnsupported: true,
        canSwitchToHttp: true,
      }),
    );

    const switchBtn = document.querySelector<HTMLButtonElement>('[data-checklist-action="switch-http"]')!;
    expect(switchBtn.textContent).toContain('Older Hermes? Switch to HTTP API (:8642)');
    switchBtn.click();
    expect(callbacks.onSwitchToHttp).toHaveBeenCalledTimes(1);
  });

  it('shows Open Providers & accounts with host/agent and optional local Install bridge when connected without models', () => {
    const { callbacks } = renderChecklist(
      baseReadiness({
        connected: true,
        gatewayRunning: true,
        modelReady: false,
        bridgeStatus: 'not_installed',
        bundledBridgeAvailable: true,
      }),
    );

    expect(document.querySelector('[data-checklist-item="gateway"]')?.getAttribute('data-status')).toBe('ok');
    expect(document.querySelector('[data-checklist-item="model"]')?.getAttribute('data-status')).toBe('failed');
    expect(document.querySelector('[data-checklist-item="bridge"]')?.getAttribute('data-status')).toBe('optional');

    document.querySelector<HTMLButtonElement>('[data-checklist-action="open-providers"]')!.click();
    expect(callbacks.onOpenProviders).toHaveBeenCalledWith('host-local', 'agent-alpha');

    document.querySelector<HTMLButtonElement>('[data-checklist-action="install-bridge"]')!.click();
    expect(callbacks.onInstallBridge).toHaveBeenCalledWith('host-local');
  });

  it('skips the local Hermes row for remote-only gateways and allows collapse and dismissal', () => {
    const { props, callbacks } = renderChecklist(
      baseReadiness({
        hostId: 'host-remote',
        hostName: 'Remote Gateway',
        isLocal: false,
        transportMode: 'http',
        hermesInstalled: null,
        gatewayRunning: false,
        connected: false,
        modelReady: false,
      }),
    );

    expect(document.querySelector('[data-checklist-item="hermes"]')).toBeNull();
    expect(document.querySelector('[data-checklist-item="gateway"]')).not.toBeNull();

    // Collapse hides the body rows while keeping the header.
    document.querySelector<HTMLButtonElement>('[data-checklist-collapse]')!.click();
    flushSync();
    expect(document.querySelector('[data-checklist-item="gateway"]')).toBeNull();

    // Dismiss notifies parent and hides when dismissed=true.
    document.querySelector<HTMLButtonElement>('[data-checklist-dismiss]')!.click();
    expect(callbacks.onDismiss).toHaveBeenCalledTimes(1);
    props.dismissed = true;
    flushSync();
    expect(document.querySelector('[data-connection-checklist]')).toBeNull();
  });
});
