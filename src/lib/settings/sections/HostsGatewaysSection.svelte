<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import BridgeUpdateDialog from '../../components/BridgeUpdateDialog.svelte';
  import FolderChooser from '../../components/FolderChooser.svelte';
  import {
    cancelHostBridgeUpdate,
    getDeployStatus,
    getHostHealth,
    getHostsHealth,
    getSessionLinks,
    inspectHostBridgeUpdate,
    installLocalBridgePlugin,
    interruptHostBridgeUpdate,
    startHostBridgeUpdate,
  } from '../../ipc';
  import { describeGatewayHermesCard, hermesUpdates } from '../../hermesUpdates.svelte';
  import { confirmGatewayRestart } from '../../gatewayRestartGuard.svelte';
  import { evaluateBridgeUpdateBatch } from '../../statusBar';
  import { isWebBackendRuntime, onEventsMissed } from '../../transport';
  import type {
    BridgeUpdateJobState,
    BridgeUpdatePlan,
    HostHealthStatus,
    SessionLinkStatus,
  } from '../../types';
  import AdvancedBlock from '../AdvancedBlock.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import WorkspaceField from '../WorkspaceField.svelte';
  import { settingsFocus } from '../settingsFocus.svelte';
  import type { SettingsSectionProps } from '../types';
  import {
    BRIDGE_PLUGIN_INSTALL_SUMMARY,
    DEFAULT_RESTART_TIMEOUT_SECS,
    MANUAL_BRIDGE_UPDATE_STEPS,
    REMOTE_BRIDGE_INSTALL_COMMAND,
    agentsOnHost,
    baseUrlWarning,
    countLabel,
    describeConnectionTest,
    describeHostBridgePlugin,
    describeHostBridgeUpdateState,
    describeHostHealth,
    describeHostSessionLink,
    emptyHostForm,
    hostFormFrom,
    isBridgeUpdateActive,
    isLocalBaseUrl,
    isRemoteNativeMode,
    isSameAddress,
    parseCommandError,
    reassignConflict,
    remoteNativeHttpsError,
    suggestAgentColor,
    suggestDefaultAgentName,
    toHostInput,
    validateHostForm,
    type ConnectionTestResult,
    type FieldErrors,
    type HostForm,
    type HostView,
    type Tone,
    type WorkspaceSnapshot,
  } from '../workspace';
  import {
    clearHostToken,
    createAgent,
    createHost,
    getWorkspace,
    listHostProfiles,
    listenConfigChanged,
    removeHost,
    setHostToken,
    testHostConnection,
    updateHost,
  } from '../workspaceIpc';

  /**
   * "Hosts & gateways": the gateways Iris connects to, their live status and access tokens.
   * It does not use the shared section props: it reads and writes through its own commands,
   * and the rest of the app follows through the `iris://config-changed` event.
   */
  let props: SettingsSectionProps = $props();

  /** Live status is refreshed at this interval, and only while this section is on screen. */
  const HEALTH_POLL_MS = 10_000;

  const DOT: Record<Tone, string> = {
    ok: 'iris-dot-ok',
    warn: 'iris-dot-warn',
    err: 'iris-dot-err',
    dim: 'iris-dot-dim',
  };
  const TINT: Record<Tone, string> = {
    ok: 'iris-tint-ok',
    warn: 'iris-tint-warn',
    err: 'iris-tint-err',
    dim: 'iris-card-subtle',
  };

  type Mode =
    | { kind: 'idle' }
    | { kind: 'add' }
    | { kind: 'edit'; id: string }
    | { kind: 'remove'; id: string };

  let rootEl = $state<HTMLElement | null>(null);
  let workspace = $state<WorkspaceSnapshot | null>(null);
  let loadError = $state<string | null>(null);
  let health = $state<Record<string, HostHealthStatus>>({});
  /** How each agent's conversations are run right now; refreshed with the live status. */
  let sessionLinks = $state<SessionLinkStatus[]>([]);

  let mode = $state<Mode>({ kind: 'idle' });
  let form = $state<HostForm>(emptyHostForm());
  let errors = $state<FieldErrors>({});
  let formError = $state<string | null>(null);
  let saving = $state(false);

  const webBackend = isWebBackendRuntime();
  const credentialStoreNote = webBackend
    ? "Gateway keys are stored in secrets.json beside Iris's config file (unencrypted; mode 0600 on Unix)."
    : 'Gateway keys stay in your system credential store.';
  const credentialStoreAddHint = webBackend
    ? 'Stored in secrets.json beside the config file when you add the gateway.'
    : 'Stored in your system credential store when you add the gateway.';

  // Write-only: this value is sent to Rust on submit and emptied in the same step.
  let tokenInput = $state('');
  let tokenBusy = $state(false);
  let tokenError = $state<string | null>(null);
  let tokenNotice = $state<string | null>(null);
  let confirmingClear = $state(false);

  let testing = $state(false);
  let testResult = $state<ConnectionTestResult | null>(null);
  let testError = $state<string | null>(null);

  let removeChoice = $state<'reassign' | 'remove'>('reassign');
  let reassignTo = $state('');
  let removeError = $state<string | null>(null);
  let removing = $state(false);

  // Bridge plugin self-update dialog & per-host status state.
  let updateTargetHost = $state<HostView | null>(null);
  let updatePlan = $state<BridgeUpdatePlan | null>(null);
  let updateInspecting = $state(false);
  let updateSubmitting = $state(false);
  let updateDialogError = $state<string | null>(null);
  let hostUpdateOverrides = $state<Record<string, BridgeUpdateJobState>>({});
  let hostUpdateErrors = $state<Record<string, string>>({});
  let confirmingInterruptHostId = $state<string | null>(null);
  let interruptingHostId = $state<string | null>(null);
  let cancellingHostId = $state<string | null>(null);
  let activeUpdateTimer: ReturnType<typeof setInterval> | null = null;

  // One-click local bridge install & remote install instructions state.
  let installingBridgeHostId = $state<string | null>(null);
  let hostInstallNotices = $state<Record<string, string>>({});
  let hostInstallErrors = $state<Record<string, string>>({});
  let recheckingBridgeHostId = $state<string | null>(null);
  let copiedInstallHostId = $state<string | null>(null);
  let copyInstallErrors = $state<Record<string, string>>({});
  let copiedInstallTimer: ReturnType<typeof setTimeout> | null = null;
  let localInstallPollTimer: ReturnType<typeof setInterval> | null = null;

  // Post-add agent attachment & profile discovery for gateways with zero agents.
  let justAddedHostId = $state<string | null>(null);
  let attachingHostId = $state<string | null>(null);
  let attachNotices = $state<Record<string, string>>({});
  let attachErrors = $state<Record<string, string>>({});
  let discoveredProfiles = $state<Record<string, string[]>>({});
  const probedProfileHosts = new Set<string>();

  let alive = true;
  let nextProbeGen = 0;
  const inFlightHosts = new Set<string>();
  const hostGenerations = new Map<string, number>();
  let linksInFlight = false;
  let bulkHealthInFlight = false;
  let bulkHealthGen = 0;
  let singleHostHealthSupported = true;

  const hosts = $derived(workspace?.hosts ?? []);
  const agents = $derived(workspace?.agents ?? []);
  const formIsLocal = $derived(isLocalBaseUrl(form.baseUrl));
  const formUsesLocalNative = $derived(formIsLocal && form.sessionConnection !== 'api');
  const formUsesRemoteNative = $derived(isRemoteNativeMode(form.baseUrl, form.sessionConnection));
  const formUsesNative = $derived(formUsesLocalNative || formUsesRemoteNative);
  const liveHttpsError = $derived(remoteNativeHttpsError(form.baseUrl, form.sessionConnection));
  const effectiveBaseUrlError = $derived(errors.baseUrl ?? liveHttpsError ?? undefined);
  const urlWarning = $derived(effectiveBaseUrlError ? null : baseUrlWarning(form.baseUrl));
  const localAdvancedVisible = $derived(
    formIsLocal ||
      Boolean(
        form.hermesHome.trim() ||
          form.gatewayRestartCommand.trim() ||
          form.gatewayRestartTimeoutSecs.trim(),
      ),
  );
  const remoteConnectionChoice = $derived<'native' | 'api'>(
    form.sessionConnection === 'native' ? 'native' : 'api',
  );
  const batchOutcomes = $derived(
    evaluateBridgeUpdateBatch(props.bridgeUpdateBatch, Object.values(health)),
  );

  onDestroy(() => {
    props.onHeaderActionChange?.(null);
  });

  $effect(() => {
    props.onHeaderActionChange?.({
      label: 'Add gateway',
      disabled: !workspace || mode.kind === 'add',
      onClick: openAdd,
    });
  });

  function isOnScreen(): boolean {
    return (
      document.visibilityState === 'visible' &&
      Boolean(rootEl?.isConnected) &&
      (rootEl?.getClientRects().length ?? 0) > 0
    );
  }

  function isUnknownCommandError(err: unknown): boolean {
    const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err ?? '');
    return /unknown command|\bcommand\b.*\bnot found\b/i.test(msg);
  }

  function pruneHealthState(activeIds: ReadonlySet<string>) {
    let changed = false;
    const next: Record<string, HostHealthStatus> = {};
    for (const [id, status] of Object.entries(health)) {
      if (activeIds.has(id)) next[id] = status;
      else changed = true;
    }
    if (changed) health = next;
    for (const id of [...hostGenerations.keys()]) {
      if (!activeIds.has(id)) hostGenerations.delete(id);
    }
    for (const id of [...inFlightHosts]) {
      if (!activeIds.has(id)) inFlightHosts.delete(id);
    }
    const nextOverrides: Record<string, BridgeUpdateJobState> = {};
    let overridesChanged = false;
    for (const [id, st] of Object.entries(hostUpdateOverrides)) {
      if (activeIds.has(id)) nextOverrides[id] = st;
      else overridesChanged = true;
    }
    if (overridesChanged) hostUpdateOverrides = nextOverrides;
  }

  function reconcileUpdateOverride(status: HostHealthStatus) {
    if (status.bridgePlugin?.state === 'current') {
      if (status.hostId in hostInstallNotices) {
        const { [status.hostId]: _dropNotice, ...rest } = hostInstallNotices;
        hostInstallNotices = rest;
      }
      if (status.hostId in hostInstallErrors) {
        const { [status.hostId]: _dropErr, ...rest } = hostInstallErrors;
        hostInstallErrors = rest;
      }
    }
    const override = hostUpdateOverrides[status.hostId];
    if (!override) return;
    const reported = status.bridgePlugin?.updateState;
    if (reported && reported.status !== 'idle') {
      const repAt = reported.updatedAt ?? 0;
      const ovAt = override.updatedAt ?? 0;
      if (repAt >= ovAt || !isBridgeUpdateActive(reported)) {
        const { [status.hostId]: _drop, ...rest } = hostUpdateOverrides;
        hostUpdateOverrides = rest;
      }
    } else if (status.bridgePlugin?.state === 'current' && !isBridgeUpdateActive(override)) {
      const { [status.hostId]: _drop, ...rest } = hostUpdateOverrides;
      hostUpdateOverrides = rest;
    }
  }

  function effectiveUpdateStateFor(hostId: string): BridgeUpdateJobState | null {
    const override = hostUpdateOverrides[hostId];
    const reported = health[hostId]?.bridgePlugin?.updateState;
    if (override && reported && reported.status !== 'idle') {
      if ((reported.updatedAt ?? 0) >= (override.updatedAt ?? 0)) return reported;
      return override;
    }
    return override ?? (reported && reported.status !== 'idle' ? reported : null);
  }

  function syncActiveUpdatePolling() {
    const activeIds = hosts
      .filter((h) => isBridgeUpdateActive(effectiveUpdateStateFor(h.id)))
      .map((h) => h.id);
    if (activeIds.length === 0) {
      if (activeUpdateTimer !== null) {
        clearInterval(activeUpdateTimer);
        activeUpdateTimer = null;
      }
      return;
    }
    if (activeUpdateTimer === null) {
      activeUpdateTimer = setInterval(() => {
        if (!alive || !isOnScreen()) return;
        const currentActive = hosts
          .filter((h) => isBridgeUpdateActive(effectiveUpdateStateFor(h.id)))
          .map((h) => h.id);
        if (currentActive.length === 0) {
          syncActiveUpdatePolling();
          return;
        }
        for (const id of currentActive) void probeHost(id, true);
      }, 3_000);
    }
  }

  async function openBridgeUpdate(host: HostView) {
    updateTargetHost = host;
    updatePlan = null;
    updateDialogError = null;
    updateInspecting = true;
    updateSubmitting = false;
    try {
      const plan = await inspectHostBridgeUpdate(host.id);
      if (!alive || updateTargetHost?.id !== host.id) return;
      updatePlan = plan;
    } catch (err) {
      if (!alive || updateTargetHost?.id !== host.id) return;
      updateDialogError = parseCommandError(err).message;
    } finally {
      if (alive && updateTargetHost?.id === host.id) updateInspecting = false;
    }
  }

  function closeBridgeUpdate() {
    if (updateSubmitting) return;
    updateTargetHost = null;
    updatePlan = null;
    updateDialogError = null;
    updateInspecting = false;
  }

  async function confirmBridgeUpdate(interrupt: boolean) {
    const host = updateTargetHost;
    if (!host || updateSubmitting) return;
    updateSubmitting = true;
    updateDialogError = null;
    try {
      const res = await startHostBridgeUpdate(host.id, {
        channel: updatePlan?.channel ?? null,
        interrupt,
      });
      if (!alive) return;
      const { [host.id]: _dropErr, ...restErrors } = hostUpdateErrors;
      hostUpdateErrors = restErrors;
      if (res.update) {
        hostUpdateOverrides = { ...hostUpdateOverrides, [host.id]: res.update };
      } else if (res.alreadyUpToDate) {
        hostUpdateOverrides = {
          ...hostUpdateOverrides,
          [host.id]: {
            status: 'updated',
            toVersion: updatePlan?.toVersion ?? null,
            message: 'Bridge plugin is already up to date.',
            canInterrupt: false,
            updatedAt: Math.floor(Date.now() / 1000),
          },
        };
      }
      updateTargetHost = null;
      updatePlan = null;
      updateDialogError = null;
      syncActiveUpdatePolling();
      void probeHost(host.id, true);
    } catch (err) {
      if (!alive) return;
      updateDialogError = parseCommandError(err).message;
    } finally {
      if (alive) updateSubmitting = false;
    }
  }

  async function confirmInterruptBridgeUpdate(host: HostView) {
    if (interruptingHostId) return;
    interruptingHostId = host.id;
    const { [host.id]: _dropErr, ...restErrors } = hostUpdateErrors;
    hostUpdateErrors = restErrors;
    try {
      const res = await interruptHostBridgeUpdate(host.id);
      if (!alive) return;
      if (res.update) {
        hostUpdateOverrides = { ...hostUpdateOverrides, [host.id]: res.update };
      }
      confirmingInterruptHostId = null;
      syncActiveUpdatePolling();
      void probeHost(host.id, true);
    } catch (err) {
      if (!alive) return;
      hostUpdateErrors = { ...hostUpdateErrors, [host.id]: parseCommandError(err).message };
    } finally {
      if (alive) interruptingHostId = null;
    }
  }

  async function cancelBridgeUpdate(host: HostView) {
    if (cancellingHostId) return;
    cancellingHostId = host.id;
    const { [host.id]: _dropErr, ...restErrors } = hostUpdateErrors;
    hostUpdateErrors = restErrors;
    try {
      const res = await cancelHostBridgeUpdate(host.id);
      if (!alive) return;
      hostUpdateOverrides = {
        ...hostUpdateOverrides,
        [host.id]: res.update ?? {
          status: 'cancelled',
          message: 'Bridge plugin update cancelled. The previous bridge plugin was kept.',
          canInterrupt: false,
          canCancel: false,
          updatedAt: Math.floor(Date.now() / 1000),
        },
      };
      if (confirmingInterruptHostId === host.id) confirmingInterruptHostId = null;
      syncActiveUpdatePolling();
      void probeHost(host.id, true);
    } catch (err) {
      if (!alive) return;
      hostUpdateErrors = { ...hostUpdateErrors, [host.id]: parseCommandError(err).message };
    } finally {
      if (alive) cancellingHostId = null;
    }
  }

  function stopPostInstallPolling() {
    if (localInstallPollTimer !== null) clearInterval(localInstallPollTimer);
    localInstallPollTimer = null;
  }

  /** Follow the restart after an install to its end, which can take as long as its chats do. */
  function startPostInstallPolling(hostId: string) {
    stopPostInstallPolling();
    let ticks = 0;
    const timer = setInterval(async () => {
      ticks += 1;
      if (health[hostId]?.bridgePlugin?.state === 'current') return stopPostInstallPolling();
      if (isOnScreen()) void probeHost(hostId, true);
      const status = await getDeployStatus().catch(() => null);
      if (!alive || timer !== localInstallPollTimer || status?.restartingGateway) return;
      if (status?.lastError) showFailedRestart(hostId, status.lastError);
      if (status?.lastError || ticks > 24) stopPostInstallPolling();
    }, 2_500);
    localInstallPollTimer = timer;
  }

  /** Put the reason in place of "Restarting" when the restart after an install failed. */
  function showFailedRestart(hostId: string, reason: string) {
    const { [hostId]: _restarting, ...rest } = hostInstallNotices;
    hostInstallNotices = rest;
    hostInstallErrors = {
      ...hostInstallErrors,
      [hostId]: `The bridge is installed, but the gateway did not restart: ${reason}`,
    };
  }

  async function installLocalBridge(host: HostView) {
    if (installingBridgeHostId) return;
    const { [host.id]: _dropErr, ...restErrors } = hostInstallErrors;
    hostInstallErrors = restErrors;
    const { [host.id]: _dropNotice, ...restNotices } = hostInstallNotices;
    hostInstallNotices = restNotices;

    const proceed = await confirmGatewayRestart({
      hostId: host.id,
      hostName: host.name,
      actionLabel: 'Install bridge & restart',
    });
    if (!proceed || !alive) return;

    installingBridgeHostId = host.id;
    try {
      const res = await installLocalBridgePlugin(host.id);
      if (!alive) return;
      if (res.action === 'already_in_progress') {
        hostInstallErrors = {
          ...hostInstallErrors,
          [host.id]: `The bridge was not installed. ${res.message} Try again when it is done.`,
        };
        return;
      }
      hostInstallNotices = { ...hostInstallNotices, [host.id]: res.message };
      void probeHost(host.id, true);
      if (res.action === 'restarting_gateway') startPostInstallPolling(host.id);
    } catch (err) {
      if (!alive) return;
      hostInstallErrors = {
        ...hostInstallErrors,
        [host.id]: parseCommandError(err).message,
      };
    } finally {
      if (alive && installingBridgeHostId === host.id) installingBridgeHostId = null;
    }
  }

  async function recheckBridge(host: HostView) {
    if (recheckingBridgeHostId === host.id) return;
    recheckingBridgeHostId = host.id;
    try {
      await probeHost(host.id, true);
    } finally {
      if (alive && recheckingBridgeHostId === host.id) recheckingBridgeHostId = null;
    }
  }

  async function copyRemoteInstallCommand(host: HostView) {
    const { [host.id]: _dropErr, ...rest } = copyInstallErrors;
    copyInstallErrors = rest;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard access is unavailable in this browser.');
      }
      await navigator.clipboard.writeText(REMOTE_BRIDGE_INSTALL_COMMAND);
      if (!alive) return;
      copiedInstallHostId = host.id;
      if (copiedInstallTimer !== null) clearTimeout(copiedInstallTimer);
      copiedInstallTimer = setTimeout(() => {
        if (copiedInstallHostId === host.id) copiedInstallHostId = null;
        copiedInstallTimer = null;
      }, 2_000);
    } catch (err) {
      if (!alive) return;
      copyInstallErrors = {
        ...copyInstallErrors,
        [host.id]: parseCommandError(err).message,
      };
    }
  }

  async function refreshSessionLinks() {
    if (!alive || linksInFlight) return;
    linksInFlight = true;
    try {
      const links = await getSessionLinks();
      if (!alive) return;
      sessionLinks = links;
    } catch {
      // Keep the last known link state; the next tick tries again.
    } finally {
      linksInFlight = false;
    }
  }

  async function refreshBulkHealth(force = false) {
    if (!alive) return;
    if (!force && bulkHealthInFlight) return;
    const gen = ++bulkHealthGen;
    bulkHealthInFlight = true;
    try {
      const list = await getHostsHealth();
      if (!alive || gen !== bulkHealthGen) return;
      const activeIds = new Set(hosts.map((h) => h.id));
      const filtered = list.filter((h) => activeIds.has(h.hostId));
      health = Object.fromEntries(filtered.map((h) => [h.hostId, h]));
      for (const h of filtered) {
        reconcileUpdateOverride(h);
        props.onHostHealthUpdate?.(h);
      }
      syncActiveUpdatePolling();
    } catch {
      // Keep the last known status; the next tick tries again.
    } finally {
      if (gen === bulkHealthGen) bulkHealthInFlight = false;
    }
  }

  async function probeHost(hostId: string, force = false) {
    if (!alive) return;
    if (!force && inFlightHosts.has(hostId)) return;
    const gen = ++nextProbeGen;
    hostGenerations.set(hostId, gen);
    inFlightHosts.add(hostId);
    try {
      const status = await getHostHealth(hostId);
      if (!alive || hostGenerations.get(hostId) !== gen) return;
      if (!hosts.some((h) => h.id === hostId)) return;
      health = { ...health, [hostId]: status };
      reconcileUpdateOverride(status);
      props.onHostHealthUpdate?.(status);
      syncActiveUpdatePolling();
    } catch (err) {
      if (!alive || hostGenerations.get(hostId) !== gen) return;
      if (isUnknownCommandError(err)) {
        const firstFallback = singleHostHealthSupported;
        singleHostHealthSupported = false;
        if (firstFallback) void refreshBulkHealth();
      }
      // Keep the last known status; the next tick tries again.
    } finally {
      if (hostGenerations.get(hostId) === gen) inFlightHosts.delete(hostId);
    }
  }

  function refreshHealth(options?: { forceHostIds?: readonly string[] }) {
    if (!alive || !isOnScreen()) return;
    const activeIds = new Set(hosts.map((h) => h.id));
    pruneHealthState(activeIds);
    void refreshSessionLinks();
    if (hosts.length === 0) return;
    const forced = options?.forceHostIds ? new Set(options.forceHostIds) : null;
    if (!singleHostHealthSupported) {
      void refreshBulkHealth(Boolean(forced && forced.size > 0));
      return;
    }
    for (const host of hosts) {
      void probeHost(host.id, Boolean(forced?.has(host.id)));
    }
  }

  onMount(() => {
    void (async () => {
      try {
        const initial = await getWorkspace();
        if (!alive) return;
        workspace = initial;
      } catch (err) {
        if (!alive) return;
        loadError = parseCommandError(err).message;
      }
      refreshHealth();
    })();
    const timer = setInterval(() => refreshHealth(), HEALTH_POLL_MS);
    // Another window or device may move a host while it is edited here. The form must know, so
    // that a token is never saved for an address other than the one it was typed for.
    let stopListening: (() => void) | null = null;
    const readAgain = () => {
      getWorkspace().then(
        (latest) => {
          if (!alive) return;
          const prevById = new Map(hosts.map((h) => [h.id, h]));
          const changedIds = latest.hosts
            .filter((h) => {
              const prev = prevById.get(h.id);
              return (
                prev !== undefined &&
                (prev.baseUrl !== h.baseUrl || prev.sessionConnection !== h.sessionConnection)
              );
            })
            .map((h) => h.id);
          workspace = latest;
          pruneHealthState(new Set(latest.hosts.map((h) => h.id)));
          refreshHealth(changedIds.length > 0 ? { forceHostIds: changedIds } : undefined);
        },
        () => {},
      );
    };
    const stopMissed = onEventsMissed(readAgain);
    void listenConfigChanged(readAgain).then((stop) => {
      if (!alive) stop();
      else stopListening = stop;
    });
    return () => {
      alive = false;
      stopListening?.();
      stopMissed();
      clearInterval(timer);
      if (activeUpdateTimer !== null) {
        clearInterval(activeUpdateTimer);
        activeUpdateTimer = null;
      }
      stopPostInstallPolling();
      if (copiedInstallTimer !== null) {
        clearTimeout(copiedInstallTimer);
        copiedInstallTimer = null;
      }
      inFlightHosts.clear();
      hostGenerations.clear();
      bulkHealthGen += 1;
      bulkHealthInFlight = false;
    };
  });

  function resetTransient() {
    errors = {};
    formError = null;
    tokenInput = '';
    tokenError = null;
    tokenNotice = null;
    confirmingClear = false;
    testResult = null;
    testError = null;
    removeError = null;
  }

  function closeMode() {
    resetTransient();
    mode = { kind: 'idle' };
  }

  function openAdd() {
    resetTransient();
    form = emptyHostForm();
    mode = { kind: 'add' };
  }

  function openEdit(host: HostView) {
    resetTransient();
    form = hostFormFrom(host);
    mode = { kind: 'edit', id: host.id };
  }

  function openRemove(host: HostView) {
    resetTransient();
    const others = hosts.filter((h) => h.id !== host.id);
    reassignTo = others[0]?.id ?? '';
    removeChoice = others.length > 0 ? 'reassign' : 'remove';
    mode = { kind: 'remove', id: host.id };
  }

  function clearError(field: string) {
    if (field in errors) {
      const { [field]: _dropped, ...rest } = errors;
      errors = rest;
    }
    if (field === 'baseUrl') {
      testResult = null;
      testError = null;
    }
  }

  async function discoverProfilesForHost(hostId: string, force = false) {
    if (!alive || !hostId) return;
    if (!force && probedProfileHosts.has(hostId)) return;
    probedProfileHosts.add(hostId);
    try {
      const found = await listHostProfiles(hostId);
      if (!alive) return;
      discoveredProfiles = { ...discoveredProfiles, [hostId]: found.profiles };
    } catch {
      // Best-effort discovery; manual profile entry remains available.
    }
  }

  $effect(() => {
    for (const host of hosts) {
      if (agentsOnHost(agents, host.id).length === 0) {
        void discoverProfilesForHost(host.id);
      }
    }
  });

  async function attachDefaultProfile(host: HostView) {
    if (attachingHostId) return;
    attachingHostId = host.id;
    const { [host.id]: _dropErr, ...restErr } = attachErrors;
    attachErrors = restErr;
    const { [host.id]: _dropNotice, ...restNotice } = attachNotices;
    attachNotices = restNotice;
    try {
      const name = suggestDefaultAgentName(host, agents);
      const color = suggestAgentColor(agents);
      workspace = await createAgent({
        name,
        color,
        hostId: host.id,
        profile: null,
        defaultProject: null,
      });
      if (!alive) return;
      if (justAddedHostId === host.id) justAddedHostId = null;
      attachNotices = {
        ...attachNotices,
        [host.id]: `Attached agent "${name}" on the default profile.`,
      };
      refreshHealth({ forceHostIds: [host.id] });
    } catch (err) {
      if (!alive) return;
      attachErrors = { ...attachErrors, [host.id]: parseCommandError(err).message };
    } finally {
      if (alive && attachingHostId === host.id) attachingHostId = null;
    }
  }

  function openAddNamedProfile(host: HostView) {
    if (justAddedHostId === host.id) justAddedHostId = null;
    settingsFocus.openAddAgent(host.id);
    props.onOpenSection?.('agents');
  }

  async function saveHost() {
    if (!workspace || saving) return;
    const editingId = mode.kind === 'edit' ? mode.id : null;
    errors = validateHostForm(form, hosts, editingId);
    formError = null;
    if (Object.keys(errors).length > 0) return;

    const beforeIds = new Set(hosts.map((h) => h.id));
    const saved = hosts.find((h) => h.id === editingId);
    const moved = saved !== undefined && !isSameAddress(form.baseUrl, saved.baseUrl);
    // Take the token out of the form before the call, so it does not stay in the webview.
    const token = editingId === null || moved ? tokenInput : '';
    tokenInput = '';
    saving = true;
    try {
      workspace = editingId
        ? await updateHost(editingId, toHostInput(form))
        : await createHost(toHostInput(form), token.trim() ? token : null);
      if (editingId && token.trim()) {
        // Only now does the host have the address this token was entered for.
        try {
          workspace = await setHostToken(editingId, token, form.baseUrl);
        } catch (err) {
          tokenInput = token;
          tokenError = `The address was saved, but the gateway key was not: ${parseCommandError(err).message}`;
          return;
        }
      }
      const created = editingId ? null : workspace.hosts.find((h) => !beforeIds.has(h.id)) ?? null;
      if (created) {
        justAddedHostId = created.id;
        void discoverProfilesForHost(created.id, true);
      }
      closeMode();
      const targetId = editingId ?? created?.id;
      refreshHealth(targetId ? { forceHostIds: [targetId] } : undefined);
    } catch (err) {
      const failure = parseCommandError(err);
      errors = failure.fields;
      // Trying again must not save the host without the token that was typed.
      tokenInput = token;
      if (failure.fields.token) tokenError = failure.fields.token;
      formError = Object.keys(failure.fields).length > 0 ? null : failure.message;
    } finally {
      saving = false;
    }
  }

  async function runTest() {
    if (testing) return;
    const urlError = validateHostForm(form, [], null).baseUrl;
    if (urlError) {
      errors = { ...errors, baseUrl: urlError };
      return;
    }
    testing = true;
    testResult = null;
    testError = null;
    try {
      testResult = await testHostConnection(
        form.baseUrl,
        tokenInput.trim() ? tokenInput : null,
        mode.kind === 'edit' ? mode.id : null,
        {
          sessionConnection: form.sessionConnection,
          hermesHome: form.hermesHome.trim() ? form.hermesHome.trim() : null,
        },
      );
    } catch (err) {
      testError = parseCommandError(err).message;
    } finally {
      testing = false;
    }
  }

  async function submitToken(host: HostView) {
    if (tokenBusy) return;
    const token = tokenInput;
    tokenInput = '';
    tokenNotice = null;
    confirmingClear = false;
    if (!token.trim()) {
      tokenError = 'Enter a gateway key.';
      return;
    }
    tokenError = null;
    tokenBusy = true;
    try {
      workspace = await setHostToken(host.id, token, host.baseUrl);
      tokenNotice = host.tokenSet ? 'The gateway key was replaced.' : 'The gateway key was saved.';
      testResult = null;
      refreshHealth({ forceHostIds: [host.id] });
    } catch (err) {
      tokenError = parseCommandError(err).message;
    } finally {
      tokenBusy = false;
    }
  }

  async function clearToken(host: HostView) {
    if (tokenBusy) return;
    tokenInput = '';
    tokenError = null;
    tokenNotice = null;
    tokenBusy = true;
    try {
      workspace = await clearHostToken(host.id);
      tokenNotice = 'The gateway key was cleared.';
      testResult = null;
      refreshHealth({ forceHostIds: [host.id] });
    } catch (err) {
      tokenError = parseCommandError(err).message;
    } finally {
      tokenBusy = false;
      confirmingClear = false;
    }
  }

  function removeBlocker(host: HostView): string | null {
    if (agentsOnHost(agents, host.id).length === 0 || removeChoice === 'remove') return null;
    if (!reassignTo) return 'Choose the gateway to move the agents to.';
    return reassignConflict(agents, host.id, reassignTo);
  }

  async function confirmRemove(host: HostView) {
    if (removing || removeBlocker(host)) return;
    const dependents = agentsOnHost(agents, host.id).length;
    removing = true;
    removeError = null;
    try {
      workspace = await removeHost(
        host.id,
        dependents > 0 ? removeChoice : null,
        dependents > 0 && removeChoice === 'reassign' ? reassignTo : null,
      );
      pruneHealthState(new Set(workspace.hosts.map((h) => h.id)));
      closeMode();
      refreshHealth();
    } catch (err) {
      removeError = parseCommandError(err).message;
    } finally {
      removing = false;
    }
  }

  function tokenLabel(host: HostView): { tone: Tone; text: string } | null {
    const usesLocalNative = host.isLocal && host.sessionConnection !== 'api';
    const usesRemoteNative = !host.isLocal && host.sessionConnection === 'native';
    const noun = usesRemoteNative ? 'Session token' : 'Key';
    if (host.tokenError) return { tone: 'err', text: `${noun} unreadable` };
    if (host.tokenEnvVar) {
      return {
        tone: host.tokenSet ? 'ok' : usesLocalNative ? 'dim' : 'warn',
        text: host.tokenSet ? `${noun} set (environment)` : `${noun} not set (environment)`,
      };
    }
    if (host.tokenSet) return { tone: 'ok', text: `${noun} set` };
    if (usesLocalNative) return null;
    return { tone: 'warn', text: `${noun} not set` };
  }
</script>

{#snippet testBlock()}
  <div class="flex flex-wrap items-center gap-2">
    <button
      type="button"
      class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={testing}
      onclick={runTest}
    >
      {testing ? 'Testing…' : 'Test connection'}
    </button>
    <span class="text-xs iris-dim">
      {formUsesLocalNative
        ? 'Tests the local native Hermes connection without saving.'
        : formUsesRemoteNative
          ? 'Tests the remote HTTPS native handshake (/api/webapp/socket-ticket and /api/ws) without saving.'
          : 'Checks the HTTP API address and gateway key above without saving.'}
    </span>
  </div>
  {#if testResult}
    {@const view = describeConnectionTest(testResult)}
    {@const modeLabel =
      testResult.transportMode === 'native'
        ? formIsLocal
          ? 'Native gateway'
          : 'Native gateway (HTTPS)'
        : testResult.transportMode === 'http'
          ? 'HTTP API'
          : null}
    {@const showRemoteWebappHint =
      !formIsLocal &&
      testResult.outcome === 'native_unsupported_use_http' &&
      !testResult.message.includes('webapp.enabled: true')}
    <div class="{TINT[view.tone]} rounded-lg px-3 py-2 text-xs" role="status" data-connection-test-result={testResult.outcome}>
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium">{view.title}</span>
        {#if modeLabel}
          <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px] opacity-90" data-connection-test-mode={testResult.transportMode}>
            {modeLabel}
          </span>
        {/if}
      </div>
      <div class="mt-0.5 leading-relaxed">{testResult.message}</div>
      {#if showRemoteWebappHint}
        <div class="mt-1 leading-relaxed opacity-90" data-remote-native-troubleshoot>
          Enable <span class="font-mono">webapp.enabled: true</span> on the remote Hermes gateway, or switch to
          <strong class="font-medium">HTTP API — older mode (:8642)</strong>.
        </div>
      {/if}
      {#if testResult.latencyMs !== null || testResult.version || (testResult.profiles && testResult.profiles.length > 0) || testResult.bridgeInstalled != null}
        <div class="mt-0.5 font-mono text-scaled-[11px] opacity-80">
          {[
            testResult.latencyMs !== null ? `${testResult.latencyMs} ms` : '',
            testResult.version ? `gateway v${testResult.version}` : '',
            testResult.profiles && testResult.profiles.length > 0
              ? `profiles: ${testResult.profiles.join(', ')}`
              : '',
            testResult.bridgeInstalled === true
              ? testResult.bridgeVersion
                ? `bridge v${testResult.bridgeVersion}`
                : 'bridge installed'
              : testResult.bridgeInstalled === false
                ? 'no bridge'
                : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      {/if}
    </div>
  {:else if testError}
    <div class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{testError}</div>
  {/if}
{/snippet}

{#snippet hostFields(idPrefix: string)}
  <div class="grid gap-3 sm:grid-cols-2">
    <WorkspaceField label="Name" forId="{idPrefix}-name" error={errors.name}>
      <input
        id="{idPrefix}-name"
        type="text"
        class="iris-input w-full px-2.5 py-1.5 text-xs"
        placeholder="Build server"
        aria-invalid={errors.name ? 'true' : undefined}
        bind:value={form.name}
        oninput={() => clearError('name')}
      />
    </WorkspaceField>
    <WorkspaceField
      label="Gateway address"
      forId="{idPrefix}-url"
      error={effectiveBaseUrlError}
      warning={urlWarning}
      hint={formUsesRemoteNative
        ? 'HTTPS address of the remote Hermes webapp listener (default port 9120) or reverse proxy.'
        : 'Where the Hermes gateway listens (port 9120/HTTPS for native, or port 8642 for HTTP API).'}
    >
      <input
        id="{idPrefix}-url"
        type="text"
        spellcheck="false"
        autocapitalize="off"
        class="iris-input w-full px-2.5 py-1.5 font-mono text-scaled-[11px]"
        placeholder={formUsesRemoteNative ? 'https://gateway.example.com:9120' : 'http://127.0.0.1:8642'}
        aria-invalid={effectiveBaseUrlError ? 'true' : undefined}
        bind:value={form.baseUrl}
        oninput={() => clearError('baseUrl')}
      />
    </WorkspaceField>
  </div>

  {#if !formIsLocal}
    <div data-remote-connection-mode>
      <WorkspaceField
        label="Connection mode"
        forId="{idPrefix}-remote-connection"
        hint={formUsesRemoteNative
          ? 'For modern Hermes gateways with webapp.enabled: true (port 9120 or HTTPS proxy). Unlocks message search, live sub-agents, clarify questions, compaction strip, and auto-continuation. Requires the session token from ~/.hermes/webapp/session-token.'
          : 'For gateways running only the :8642 HTTP API. Existing remote gateways default here so nothing breaks.'}
      >
        <select
          id="{idPrefix}-remote-connection"
          class="iris-input w-full px-2.5 py-1.5 text-xs"
          value={remoteConnectionChoice}
          onchange={(e) => {
            const next = e.currentTarget.value as 'native' | 'api';
            form.sessionConnection = next;
            clearError('baseUrl');
            testResult = null;
            testError = null;
          }}
        >
          <option value="native">Native gateway connection (HTTPS) — recommended</option>
          <option value="api">HTTP API — older mode (:8642)</option>
        </select>
      </WorkspaceField>
    </div>
  {/if}

  {#if localAdvancedVisible}
    <AdvancedBlock
      label="Advanced"
      summary="Hermes home, restart, connection"
      open={Boolean(errors.gatewayRestartTimeoutSecs)}
      data-gateway-advanced
    >
      <div class="space-y-3 px-4 py-3.5">
        <p class="text-xs leading-relaxed iris-muted">
          Only for a gateway on this computer. Leave these empty to use the defaults.
        </p>
        <WorkspaceField
          label="Hermes home (optional)"
          forId="{idPrefix}-home-choose"
          hint="The Hermes data folder where session folders and the bridge plugin live."
        >
          <FolderChooser
            host={null}
            bind:path={form.hermesHome}
            idPrefix="{idPrefix}-home"
            emptyText="Default: .hermes in your home folder"
            pickerTitle="Choose the Hermes home folder"
            clearable
          />
        </WorkspaceField>
        <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
          <WorkspaceField
            label="Gateway restart command (optional)"
            forId="{idPrefix}-restart"
            hint="Run when you restart the gateway from Iris."
          >
            <input
              id="{idPrefix}-restart"
              type="text"
              spellcheck="false"
              class="iris-input w-full px-2.5 py-1.5 font-mono text-xs"
              placeholder="hermes gateway restart"
              bind:value={form.gatewayRestartCommand}
            />
          </WorkspaceField>
          <WorkspaceField
            label="Restart timeout (seconds)"
            forId="{idPrefix}-timeout"
            error={errors.gatewayRestartTimeoutSecs}
          >
            <input
              id="{idPrefix}-timeout"
              type="text"
              inputmode="numeric"
              class="iris-input w-full px-2.5 py-1.5 font-mono text-xs"
              placeholder={String(DEFAULT_RESTART_TIMEOUT_SECS)}
              aria-invalid={errors.gatewayRestartTimeoutSecs ? 'true' : undefined}
              bind:value={form.gatewayRestartTimeoutSecs}
              oninput={() => clearError('gatewayRestartTimeoutSecs')}
            />
          </WorkspaceField>
        </div>
        {#if formIsLocal}
          <WorkspaceField
            label="Connection mode"
            forId="{idPrefix}-session-connection"
            hint="Native mode connects directly to Hermes without the :8642 HTTP API."
          >
            <select
              id="{idPrefix}-session-connection"
              class="iris-input w-full px-2.5 py-1.5 text-xs"
              value={form.sessionConnection === 'api' ? 'api' : 'auto'}
              onchange={(e) => {
                form.sessionConnection = e.currentTarget.value as 'auto' | 'api';
                testResult = null;
                testError = null;
              }}
            >
              <option value="auto">Native gateway connection (recommended)</option>
              <option value="api">HTTP API — older mode (:8642)</option>
            </select>
          </WorkspaceField>
        {/if}
      </div>
    </AdvancedBlock>
  {/if}
{/snippet}

{#snippet tokenInputField(id: string, placeholder: string)}
  <input
    {id}
    type="password"
    autocomplete="off"
    spellcheck="false"
    class="iris-input min-w-0 flex-1 px-2.5 py-1.5 font-mono text-xs"
    {placeholder}
    bind:value={tokenInput}
    oninput={() => {
      tokenError = null;
      tokenNotice = null;
    }}
  />
{/snippet}

{#snippet addHostAction()}
  {#if !props.onHeaderActionChange}
    <button
      type="button"
      class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={!workspace || mode.kind === 'add'}
      onclick={openAdd}
    >
      Add gateway
    </button>
  {/if}
{/snippet}

<div bind:this={rootEl} class="space-y-6">
  {#if loadError}
    <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
  {/if}

  {#if batchOutcomes.length > 0}
    {@const anyFailed = batchOutcomes.some(
      (o) => o.kind === 'failed_restored' || o.kind === 'handoff_failed',
    )}
    {@const anyWaiting = batchOutcomes.some((o) => o.kind === 'waiting')}
    <div
      class="{anyFailed ? 'iris-tint-err' : anyWaiting ? 'iris-tint-warn' : 'iris-tint-ok'} rounded-lg px-3.5 py-2.5 text-xs"
      role="status"
      data-bridge-update-batch
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-medium">
          {anyWaiting
            ? 'Gateway updates from the recent Iris update'
            : anyFailed
              ? 'Recent Iris update — one or more gateways need attention'
              : 'Gateways updated with Iris'}
        </span>
        {#if props.onDismissBridgeUpdateBatch && !anyWaiting}
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-xs"
            data-bridge-batch-dismiss
            onclick={() => props.onDismissBridgeUpdateBatch?.()}
          >
            Dismiss
          </button>
        {/if}
      </div>
      <ul class="mt-1.5 space-y-0.5 text-xs leading-relaxed">
        {#each batchOutcomes as item (item.hostId)}
          <li data-bridge-batch-item={item.hostId} data-bridge-batch-kind={item.kind}>
            <span class="font-medium">{item.hostName}:</span> {item.summary}
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  <SettingGroup
    title="Gateways"
    note={credentialStoreNote}
    action={addHostAction}
  >
  {#if mode.kind === 'add'}
    <form
      class="space-y-3 px-4 py-3.5"
      onsubmit={(e) => {
        e.preventDefault();
        void saveHost();
      }}
    >
      <div class="text-scaled-[13px] font-medium iris-ink">New gateway</div>
      {@render hostFields('host-new')}
      <WorkspaceField
        label={formUsesRemoteNative ? 'Session token' : 'Gateway key (optional)'}
        forId="host-new-token"
        error={tokenError}
        hint={formUsesRemoteNative
          ? `Read from ~/.hermes/webapp/session-token on the remote gateway host. ${credentialStoreAddHint}`
          : credentialStoreAddHint}
      >
        <div class="flex">
          {@render tokenInputField(
            'host-new-token',
            formUsesRemoteNative ? 'Paste the remote session token' : 'Paste the gateway key',
          )}
        </div>
      </WorkspaceField>
      {@render testBlock()}
      {#if formError}
        <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{formError}</p>
      {/if}
      <div class="flex items-center justify-end gap-2">
        <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>
          Cancel
        </button>
        <button type="submit" class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50" disabled={saving}>
          {saving ? 'Adding…' : 'Add gateway'}
        </button>
      </div>
    </form>
  {/if}

  {#if workspace && hosts.length === 0 && mode.kind !== 'add'}
    <p class="px-4 py-3.5 text-xs iris-muted">
      No gateways yet. Add the gateway you want to work with.
    </p>
  {/if}

  {#each hosts as host (host.id)}
    {@const status = describeHostHealth(health[host.id])}
    {@const token = tokenLabel(host)}
    {@const dependents = agentsOnHost(agents, host.id)}
    {@const link = describeHostSessionLink(host, agents, sessionLinks)}
    {@const bridge = describeHostBridgePlugin(health[host.id])}
    {@const hermesCard = health[host.id]?.online
      ? describeGatewayHermesCard(hermesUpdates.byHost[host.id])
      : null}
    {@const editing = mode.kind === 'edit' && mode.id === host.id}
    {@const moved = editing && !isSameAddress(form.baseUrl, host.baseUrl)}
    {@const removingThis = mode.kind === 'remove' && mode.id === host.id}
    <div class="px-4 py-3.5" data-host-row={host.id}>
      <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div class="min-w-0 flex-1 max-md:basis-full">
          <div class="flex items-center gap-2">
            <span class="h-2 w-2 shrink-0 rounded-full {DOT[status.tone]}" aria-hidden="true"></span>
            <span class="truncate text-scaled-[13px] font-medium iris-ink">{host.name}</span>
            {#if host.isLocal}
              <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px] iris-dim">this computer</span>
            {:else if host.sessionConnection === 'native'}
              <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px] iris-dim" data-host-remote-native-pill={host.id}>
                HTTPS native
              </span>
            {/if}
          </div>
          <div class="mt-1 select-text break-all font-mono text-scaled-[11px] iris-muted">{host.baseUrl}</div>
          <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-scaled-[11px]">
            <span class="iris-text">{status.label}</span>
            {#if status.detail && status.tone !== 'err'}
              <span class="font-mono iris-dim">{status.detail}</span>
            {/if}
            {#if token}
              <span class="inline-flex items-center gap-1.5 iris-muted" data-host-token-status={host.id}>
                <span class="h-1.5 w-1.5 rounded-full {DOT[token.tone]}" aria-hidden="true"></span>
                {token.text}
              </span>
            {/if}
            <span class="iris-dim">{countLabel(dependents.length, 'agent')}</span>
          </div>
          {#if status.tone === 'err' && status.detail}
            <div class="mt-1 break-words text-scaled-[11px] leading-relaxed iris-dim">{status.detail}</div>
          {/if}
          {#if hermesCard?.kind === 'update'}
            <div class="mt-1 select-text break-words text-scaled-[11px] leading-relaxed iris-muted" data-hermes-update={host.id}>
              Hermes update available{hermesCard.detail ? ` (${hermesCard.detail})` : ''}.
              {#if hermesCard.command}
                Update it there with <span class="font-mono iris-text">{hermesCard.command}</span>
              {/if}
            </div>
          {:else if hermesCard?.kind === 'info'}
            <div class="mt-1 select-text break-words text-scaled-[11px] leading-relaxed iris-dim" data-hermes-status={host.id}>
              {hermesCard.text}
            </div>
          {/if}
          {#if link}
            <div class="mt-1 flex items-center gap-1.5 text-scaled-[11px] iris-muted" data-session-link>
              <span class="h-1.5 w-1.5 shrink-0 rounded-full {DOT[link.tone]}" aria-hidden="true"></span>
              <span>{link.text}</span>
            </div>
            {#if link.detail}
              <div class="mt-0.5 break-words text-scaled-[11px] leading-relaxed iris-dim">{link.detail}</div>
            {/if}
            {#if link.contractWarning}
              <div
                class="iris-tint-warn mt-1.5 rounded-md px-2.5 py-1.5 text-scaled-[11px] leading-relaxed"
                role="status"
                data-contract-warning
              >
                <span class="font-medium">Gateway contract warning:</span> {link.contractWarning}
              </div>
            {/if}
          {/if}
          {#if bridge}
            {@const rawUpdateState = effectiveUpdateStateFor(host.id)}
            {@const updateView = describeHostBridgeUpdateState(rawUpdateState, undefined, health[host.id]?.bridgePlugin?.version ?? null)}
            {@const updateActive = Boolean(updateView?.active)}
            {@const hostErr = hostUpdateErrors[host.id]}
            {@const installNotice = hostInstallNotices[host.id]}
            {@const installErr = hostInstallErrors[host.id]}
            {@const copyErr = copyInstallErrors[host.id]}
            {@const canOneClickInstall =
              bridge.state === 'not_installed' && host.isLocal && bridge.bundledAvailable}
            <div
              class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-scaled-[11px] iris-muted"
              data-bridge-plugin
              data-bridge-state={bridge.state}
            >
              <span class="inline-flex items-center gap-1.5">
                <span class="h-1.5 w-1.5 shrink-0 rounded-full {DOT[bridge.tone]}" aria-hidden="true"></span>
                <span>{bridge.text}</span>
              </span>
              {#if canOneClickInstall}
                <button
                  type="button"
                  class="iris-btn-primary px-2.5 py-0.5 text-scaled-[11px] font-medium disabled:opacity-50"
                  data-bridge-install-btn={host.id}
                  disabled={installingBridgeHostId !== null}
                  onclick={() => void installLocalBridge(host)}
                >
                  {installingBridgeHostId === host.id ? 'Installing…' : 'Install bridge'}
                </button>
              {:else if bridge.state === 'not_installed'}
                <button
                  type="button"
                  class="iris-control px-2 py-0.5 text-scaled-[11px] disabled:opacity-50"
                  data-bridge-recheck-btn={host.id}
                  disabled={recheckingBridgeHostId === host.id}
                  onclick={() => void recheckBridge(host)}
                >
                  {recheckingBridgeHostId === host.id ? 'Checking…' : 'Re-check'}
                </button>
              {:else if bridge.state === 'behind' && bridge.selfUpdateSupported && !updateActive}
                <button
                  type="button"
                  class="iris-control px-2 py-0.5 text-scaled-[11px] font-medium"
                  data-bridge-update-btn={host.id}
                  onclick={() => void openBridgeUpdate(host)}
                >
                  Update
                </button>
              {/if}
            </div>
            {#if bridge.state === 'not_installed'}
              <div
                class="mt-1 break-words text-scaled-[11px] leading-relaxed iris-dim"
                data-bridge-install-info={host.id}
              >
                {BRIDGE_PLUGIN_INSTALL_SUMMARY}
              </div>
              {#if installNotice}
                <div
                  class="iris-tint-ok mt-1.5 rounded-lg px-2.5 py-1.5 text-scaled-[11px] leading-relaxed"
                  role="status"
                  data-bridge-install-notice={host.id}
                >
                  {installNotice}
                </div>
              {/if}
              {#if installErr}
                <div
                  class="iris-tint-err mt-1.5 rounded-lg px-2.5 py-1.5 text-scaled-[11px] leading-relaxed"
                  role="alert"
                  data-bridge-install-error={host.id}
                >
                  {installErr}
                </div>
              {/if}
              {#if !canOneClickInstall}
                <details
                  class="iris-card-subtle mt-1.5 rounded-lg text-xs"
                  data-bridge-install-instructions={host.id}
                >
                  <summary class="cursor-pointer select-none px-2.5 py-1.5 text-scaled-[11px] font-medium iris-text">
                    Install instructions
                  </summary>
                  <div class="iris-hairline-t space-y-2 px-2.5 py-2">
                    <p class="text-scaled-[11px] leading-relaxed iris-muted">
                      Run on this gateway host to download the official release archive, verify its
                      SHA-256 checksum, enable the plugin, and restart Hermes:
                    </p>
                    <pre class="iris-input overflow-x-auto whitespace-pre-wrap break-all rounded-md px-2.5 py-2 font-mono text-scaled-[10.5px] leading-relaxed iris-text select-text"><code data-bridge-install-cmd={host.id}>{REMOTE_BRIDGE_INSTALL_COMMAND}</code></pre>
                    <div class="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        class="iris-control px-2.5 py-1 text-scaled-[11px] font-medium"
                        data-bridge-copy-cmd={host.id}
                        onclick={() => void copyRemoteInstallCommand(host)}
                      >
                        {copiedInstallHostId === host.id ? 'Copied' : 'Copy command'}
                      </button>
                      <button
                        type="button"
                        class="iris-control px-2.5 py-1 text-scaled-[11px] disabled:opacity-50"
                        data-bridge-recheck-inline-btn={host.id}
                        disabled={recheckingBridgeHostId === host.id}
                        onclick={() => void recheckBridge(host)}
                      >
                        {recheckingBridgeHostId === host.id ? 'Checking…' : 'Re-check'}
                      </button>
                    </div>
                    {#if copyErr}
                      <div class="iris-tint-err rounded-md px-2 py-1 text-scaled-[11px]" role="alert">
                        {copyErr}
                      </div>
                    {/if}
                    <p class="text-scaled-[11px] leading-relaxed iris-dim">
                      For named profiles, also run
                      <span class="font-mono iris-muted">hermes -p &lt;profile&gt; plugins enable iris-gateway-bridge</span>
                      before restarting.
                    </p>
                  </div>
                </details>
              {/if}
            {/if}
            {#if bridge.detail}
              <div class="mt-0.5 break-words text-scaled-[11px] leading-relaxed iris-dim" data-bridge-detail>
                {bridge.detail}
              </div>
            {/if}
            {#if updateView}
              <div
                class="{TINT[updateView.tone]} mt-1.5 rounded-lg px-2.5 py-2 text-scaled-[11px] leading-relaxed"
                role={updateView.tone === 'err' ? 'alert' : 'status'}
                data-bridge-update-status={updateView.status}
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="font-medium">{updateView.title}</span>
                  {#if confirmingInterruptHostId !== host.id && (updateView.canCancel || updateView.canInterrupt)}
                    <span class="flex flex-wrap items-center gap-1.5">
                      {#if updateView.canCancel}
                        <button
                          type="button"
                          class="iris-control px-2 py-0.5 text-scaled-[11px] disabled:opacity-50"
                          data-bridge-cancel-btn={host.id}
                          disabled={cancellingHostId === host.id || interruptingHostId === host.id}
                          onclick={() => void cancelBridgeUpdate(host)}
                        >
                          {cancellingHostId === host.id ? 'Cancelling…' : 'Cancel update'}
                        </button>
                      {/if}
                      {#if updateView.canInterrupt}
                        <button
                          type="button"
                          class="iris-control px-2 py-0.5 text-scaled-[11px] disabled:opacity-50"
                          data-bridge-interrupt-btn={host.id}
                          disabled={interruptingHostId === host.id || cancellingHostId === host.id}
                          onclick={() => (confirmingInterruptHostId = host.id)}
                        >
                          Restart now
                        </button>
                      {/if}
                    </span>
                  {/if}
                </div>
                {#if updateView.detail && updateView.detail !== updateView.title}
                  <div class="mt-0.5 break-words opacity-90">{updateView.detail}</div>
                {/if}
                {#if updateView.canInterrupt && confirmingInterruptHostId === host.id}
                  <div class="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-current/15 pt-2">
                    <span>Interrupt live chats on {host.name} and restart now?</span>
                    <span class="flex items-center gap-1.5">
                      <button
                        type="button"
                        class="iris-control px-2 py-0.5 text-scaled-[11px]"
                        disabled={interruptingHostId === host.id}
                        onclick={() => (confirmingInterruptHostId = null)}
                      >
                        Keep waiting
                      </button>
                      <button
                        type="button"
                        class="iris-btn-danger px-2 py-0.5 text-scaled-[11px] disabled:opacity-50"
                        data-bridge-interrupt-confirm={host.id}
                        disabled={interruptingHostId === host.id}
                        onclick={() => void confirmInterruptBridgeUpdate(host)}
                      >
                        {interruptingHostId === host.id ? 'Restarting…' : 'Interrupt & restart'}
                      </button>
                    </span>
                  </div>
                {/if}
              </div>
            {/if}
            {#if hostErr}
              <div class="iris-tint-err mt-1.5 rounded-lg px-2.5 py-1.5 text-scaled-[11px]" role="alert">
                {hostErr}
              </div>
            {/if}
            {#if bridge.state === 'behind' && !bridge.selfUpdateSupported && !updateActive}
              <div
                class="iris-card-subtle mt-1.5 rounded-lg px-2.5 py-2 text-xs leading-relaxed"
                data-bridge-manual-steps={host.id}
              >
                <div class="font-medium iris-text">
                  {bridge.selfUpdateReason
                    ? bridge.selfUpdateReason
                    : 'Manual update needed on this gateway first:'}
                </div>
                <ol class="mt-1 list-decimal space-y-0.5 pl-4 iris-muted">
                  {#each MANUAL_BRIDGE_UPDATE_STEPS as step}
                    <li>{step}</li>
                  {/each}
                </ol>
              </div>
            {/if}
          {/if}
          {#if attachNotices[host.id]}
            <div
              class="iris-tint-ok mt-2 rounded-lg px-2.5 py-1.5 text-scaled-[11px]"
              role="status"
              data-host-attach-notice={host.id}
            >
              {attachNotices[host.id]}
            </div>
          {/if}
          {#if dependents.length === 0 && !editing && !removingThis}
            {@const foundProfiles = discoveredProfiles[host.id] ?? []}
            {@const unreachable = health[host.id]?.online === false}
            {@const isFresh = justAddedHostId === host.id && !unreachable}
            <div
              class="{isFresh ? 'iris-tint-ok' : 'iris-card-subtle'} mt-2 rounded-lg px-3 py-2.5 text-xs"
              data-host-attach-prompt={host.id}
            >
              <div class="font-medium iris-ink">
                {isFresh
                  ? 'Gateway added — attach an agent to start chatting'
                  : justAddedHostId === host.id
                    ? 'Gateway added, but it does not answer yet'
                    : 'No agents attached to this gateway yet'}
              </div>
              <p class="mt-0.5 text-scaled-[11px] leading-relaxed iris-muted">
                Attach the gateway's default profile with one click, or pick a named Hermes profile.
                {#if foundProfiles.length > 0}
                  <span class="block mt-0.5 iris-dim" data-host-discovered-profiles={host.id}>
                    Discovered profiles: <span class="font-mono iris-muted">{foundProfiles.join(', ')}</span>
                  </span>
                {/if}
              </p>
              <div class="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  class="iris-btn-primary px-2.5 py-1 text-scaled-[11px] font-medium disabled:opacity-50"
                  data-host-attach-default={host.id}
                  disabled={attachingHostId !== null}
                  onclick={() => void attachDefaultProfile(host)}
                >
                  {attachingHostId === host.id ? 'Attaching…' : 'Use default profile'}
                </button>
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-scaled-[11px]"
                  data-host-attach-named={host.id}
                  disabled={attachingHostId !== null}
                  onclick={() => openAddNamedProfile(host)}
                >
                  Add named profile
                </button>
              </div>
              {#if attachErrors[host.id]}
                <div class="iris-tint-err mt-2 rounded-md px-2 py-1 text-scaled-[11px]" role="alert">
                  {attachErrors[host.id]}
                </div>
              {/if}
            </div>
          {/if}
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            class="{editing ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
            aria-expanded={editing}
            onclick={() => (editing ? closeMode() : openEdit(host))}
          >
            Edit
          </button>
          <button
            type="button"
            class="{removingThis ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
            aria-expanded={removingThis}
            onclick={() => (removingThis ? closeMode() : openRemove(host))}
          >
            Remove
          </button>
        </div>
      </div>

      {#if editing}
        <form
          class="iris-hairline-t mt-3 space-y-3 pt-3"
          onsubmit={(e) => {
            e.preventDefault();
            void saveHost();
          }}
        >
          {@render hostFields(`host-${host.id}`)}

          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <label for="host-{host.id}-token" class="text-xs font-medium iris-muted">
                {#if formUsesRemoteNative}
                  <span>Session token</span>
                {:else}
                  <span>Gateway key</span>
                {/if}
              </label>
              {#if !moved && token}
                <span class="{TINT[token.tone]} rounded-full px-2 py-0.5 text-scaled-[11px]">
                  {host.tokenSet ? 'Set' : 'Not set'}
                </span>
              {:else if !moved && host.isLocal && host.sessionConnection !== 'api'}
                <span class="iris-card-subtle rounded-full px-2 py-0.5 text-scaled-[11px] iris-dim">
                  Not needed in Native mode
                </span>
              {/if}
            </div>
            {#if formUsesRemoteNative && !moved}
              <p class="text-scaled-[11px] leading-relaxed iris-dim">
                From <span class="font-mono iris-muted">~/.hermes/webapp/session-token</span> on the remote gateway host.
              </p>
            {/if}
            {#if moved}
              <div class="flex">
                {@render tokenInputField(`host-${host.id}-token`, 'Paste the gateway key for the new address')}
              </div>
              {#if tokenError}
                <p class="text-xs" style="color: var(--err-ink);" role="alert">{tokenError}</p>
              {/if}
              {#if host.tokenEnvVar}
                <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs leading-relaxed" role="status">
                  The new address does not get the gateway key from
                  <span class="font-mono">{host.tokenEnvVar}</span>. Enter its key here; it is saved
                  together with the address.
                </p>
              {:else if host.tokenSet}
                <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs leading-relaxed" role="status">
                  The saved key is only for the saved address. <strong class="font-medium">Save gateway</strong>
                  deletes it, so enter the key for the new address here.
                </p>
              {:else}
                <p class="text-xs leading-relaxed iris-dim">Saved together with the new address.</p>
              {/if}
            {:else if host.tokenEnvVar}
              <p class="text-xs leading-relaxed iris-dim">
                This gateway reads its key from the environment variable
                <span class="font-mono iris-muted">{host.tokenEnvVar}</span>, so it cannot be changed
                here.
              </p>
            {:else}
              <div class="flex flex-wrap items-center gap-2">
                {@render tokenInputField(
                  `host-${host.id}-token`,
                  host.tokenSet ? 'Enter a new key to replace the stored one' : 'Paste the gateway key',
                )}
                <button
                  type="button"
                  class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
                  disabled={tokenBusy}
                  onclick={() => submitToken(host)}
                >
                  {host.tokenSet ? 'Replace' : 'Set'}
                </button>
                {#if host.tokenSet && !confirmingClear}
                  <button
                    type="button"
                    class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
                    disabled={tokenBusy}
                    onclick={() => (confirmingClear = true)}
                  >
                    Clear
                  </button>
                {/if}
              </div>
              {#if confirmingClear}
                <div class="iris-tint-warn flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs">
                  <span>Delete the stored gateway key? Iris cannot use this gateway's sessions without one.</span>
                  <span class="flex gap-1.5">
                    <button type="button" class="iris-control px-2.5 py-1 text-xs" onclick={() => (confirmingClear = false)}>
                      Keep
                    </button>
                    <button
                      type="button"
                      class="iris-btn-danger px-2.5 py-1 text-xs disabled:opacity-50"
                      disabled={tokenBusy}
                      onclick={() => clearToken(host)}
                    >
                      Clear key
                    </button>
                  </span>
                </div>
              {/if}
              {#if tokenError}
                <p class="text-xs" style="color: var(--err-ink);" role="alert">{tokenError}</p>
              {:else if tokenNotice}
                <p class="text-xs" style="color: var(--ok-ink);" role="status">{tokenNotice}</p>
              {:else}
                <p class="text-xs leading-relaxed iris-dim">
                  The stored key is never shown. Set, Replace and Clear take effect at once.
                </p>
              {/if}
            {/if}
            {#if host.tokenError}
              <p class="text-xs" style="color: var(--err-ink);">{host.tokenError}</p>
            {/if}
          </div>

          {@render testBlock()}
          {#if formError}
            <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{formError}</p>
          {/if}
          <div class="flex items-center justify-end gap-2">
            <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>
              Close
            </button>
            <button type="submit" class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50" disabled={saving}>
              {saving ? 'Saving…' : 'Save gateway'}
            </button>
          </div>
        </form>
      {/if}

      {#if removingThis}
        {@const others = hosts.filter((h) => h.id !== host.id)}
        {@const blocker = removeBlocker(host)}
        <div class="iris-hairline-t mt-3 space-y-2.5 pt-3 text-xs">
          {#if dependents.length === 0}
            <p class="leading-relaxed iris-text">
              Remove <span class="font-medium iris-ink">{host.name}</span> from Iris? Its stored gateway
              key is deleted too. Nothing changes on the gateway itself.
            </p>
          {:else}
            <p class="leading-relaxed iris-text">
              {countLabel(dependents.length, 'agent')}
              {dependents.length === 1 ? 'uses' : 'use'} this gateway:
              <span class="font-medium iris-ink">{dependents.map((a) => a.name).join(', ')}</span>.
              Choose what happens to {dependents.length === 1 ? 'it' : 'them'}.
            </p>
            <div class="space-y-1.5" role="radiogroup" aria-label="What happens to this gateway's agents">
              {#if others.length > 0}
                <label class="flex flex-wrap items-center gap-2">
                  <input type="radio" name="host-remove-{host.id}" value="reassign" bind:group={removeChoice} />
                  <span>Move {dependents.length === 1 ? 'it' : 'them'} to</span>
                  <select
                    class="iris-control px-2 py-1 text-xs"
                    aria-label="Gateway to move the agents to"
                    bind:value={reassignTo}
                    onchange={() => (removeChoice = 'reassign')}
                  >
                    {#each others as other (other.id)}
                      <option value={other.id}>{other.name}</option>
                    {/each}
                  </select>
                </label>
              {/if}
              <label class="flex items-center gap-2">
                <input type="radio" name="host-remove-{host.id}" value="remove" bind:group={removeChoice} />
                <span>
                  Remove {dependents.length === 1 ? 'this agent' : 'these agents'} from Iris too (the
                  sessions stay on the gateway)
                </span>
              </label>
            </div>
          {/if}
          {#if blocker}
            <p class="text-xs leading-relaxed" style="color: var(--err-ink);" role="alert">{blocker}</p>
          {/if}
          {#if removeError}
            <p class="iris-tint-err rounded-lg px-3 py-2" role="alert">{removeError}</p>
          {/if}
          <div class="flex items-center justify-end gap-2">
            <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeMode}>
              Cancel
            </button>
            <button
              type="button"
              class="iris-btn-danger px-3 py-1.5 text-xs disabled:opacity-50"
              disabled={removing || Boolean(blocker)}
              onclick={() => confirmRemove(host)}
            >
              {removing ? 'Removing…' : 'Remove gateway'}
            </button>
          </div>
        </div>
      {/if}
    </div>
  {/each}
  </SettingGroup>

  {#if updateTargetHost}
    <BridgeUpdateDialog
      hostName={updateTargetHost.name}
      plan={updatePlan}
      loading={updateInspecting}
      submitting={updateSubmitting}
      error={updateDialogError}
      onCancel={closeBridgeUpdate}
      onConfirm={(interrupt) => void confirmBridgeUpdate(interrupt)}
    />
  {/if}
</div>
