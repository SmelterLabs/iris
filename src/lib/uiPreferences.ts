/**
 * Where each saved interface preference lives.
 *
 * Every key of `UiPreferences` is either `shared` (it belongs to the person: every device
 * that opens this Iris sees the same value) or `device` (it describes how one screen is
 * arranged). This module is the one place that knows which is which and what follows:
 *
 * - The desktop window saves both kinds to the `ui` section of the config file.
 * - A browser client keeps its `device` keys in its own storage and never sends them. It
 *   starts from the config file's values and sends only the `shared` keys it changed.
 * - A shared key changed on one device reaches the others in `iris://ui-changed`; device
 *   keys are never taken from that event, on any client.
 *
 * The app hands `connectUi` two functions, one that applies values and one that reads the
 * current ones, and does not learn where a key went.
 */
import { saveUiPreferences } from './ipc';
import { isWebBackendRuntime, listenEvent } from './transport';
import type { UiPreferences } from './types';

export type UiScope = 'device' | 'shared';

/**
 * The decision for every key. A key added to `UiPreferences` does not compile until it is
 * listed here, and `uiPreferences.test.ts` holds the list against the Rust struct.
 */
export const UI_KEY_SCOPE = {
  // The person's workspace: the same on every device.
  groupBy: 'shared',
  orderBy: 'shared',
  orderDirection: 'shared',
  projectOrder: 'shared',
  projectOrderMode: 'shared',
  agentOrder: 'shared',
  hiddenProjects: 'shared',
  smartFolders: 'shared',
  collapsedGroups: 'shared',
  favoriteModels: 'shared',
  savedRequests: 'shared',
  projectPins: 'shared',
  showNewChatIdeas: 'shared',
  newSessionDefaults: 'shared',
  folderStartDirs: 'shared',
  hostFilter: 'shared',
  startupAgentId: 'shared',
  activityDetail: 'shared',
  showMessageTimestamps: 'shared',
  showMessageUsage: 'shared',
  updateChannel: 'shared',
  autoResumeAfterRestart: 'shared',
  usageSource: 'shared',
  // How this screen is arranged: each device has its own.
  theme: 'device',
  density: 'device',
  chatWidth: 'device',
  chatTextSize: 'device',
  sidebarTextSize: 'device',
  sidebarWidth: 'device',
  sidebarCollapsed: 'device',
  rightRailOpen: 'device',
  rightRailWidth: 'device',
  rightRailTab: 'device',
  rightRailSplit: 'device',
  rightRailSecondaryTab: 'device',
  environmentHiddenSections: 'device',
  statusBarVisible: 'device',
  statusBarHiddenItems: 'device',
  statusBarAccountUsage: 'device',
  menuTransparency: 'device',
  mutedAlerts: 'device',
} as const satisfies Record<keyof UiPreferences, UiScope>;

type UiKey = keyof UiPreferences;

const UI_KEYS = Object.keys(UI_KEY_SCOPE) as UiKey[];

/** Every key of one scope, present even when `ui` does not hold it (then `undefined`). */
function pick(ui: Partial<Record<UiKey, unknown>>, scope: UiScope): Partial<UiPreferences> {
  return Object.fromEntries(
    UI_KEYS.filter((key) => UI_KEY_SCOPE[key] === scope).map((key) => [key, ui[key]]),
  ) as Partial<UiPreferences>;
}

/** Where a browser client keeps the arrangement of its own screen. */
export const DEVICE_LAYOUT_STORAGE_KEY = 'iris.deviceLayout';

/** Names this page in its saves, so it can tell its own change from another device's. */
const CLIENT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** The app's side: it applies the values it is given and can say what it holds now. */
export interface UiHolder {
  /** Take over these values. Only the keys present are meant; each is checked here. */
  apply(ui: Partial<UiPreferences>): void;
  /** Every preference as it stands now. */
  current(): UiPreferences;
}

export interface UiConnection {
  /** Take over the config file's preferences at startup, and follow other devices from now on. */
  start(serverUi: UiPreferences): Promise<void>;
  /** Take over the shared preferences of a `ui` section read from the server again. */
  refresh(serverUi: UiPreferences): void;
  /** Save the preferences as they stand now, each key where it lives. */
  save(): Promise<void>;
  stop(): void;
}

export function connectUi(app: UiHolder): UiConnection {
  /**
   * The shared values as the app held them when they last matched the server: what a
   * browser client compares against, so it sends a key only when this device changed it.
   */
  let settled: Partial<UiPreferences> = {};
  let stopListening = () => {};

  function takeOver(ui: Partial<UiPreferences>) {
    app.apply(ui);
    settled = pick(app.current(), 'shared');
  }

  return {
    async start(serverUi) {
      let own: Partial<Record<UiKey, unknown>> = {};
      if (isWebBackendRuntime()) {
        // A browser never opens on the computer's workspace rail: on a phone it would
        // cover the whole screen the first time Iris is opened there.
        own = { rightRailOpen: false };
        // Storage can be blocked or hold anything; either way the device starts from the
        // config file's values, and each value is checked where it is applied.
        try {
          const stored: unknown = JSON.parse(localStorage.getItem(DEVICE_LAYOUT_STORAGE_KEY) ?? '{}');
          if (stored && typeof stored === 'object') own = { ...own, ...stored };
        } catch {
          // Unreadable: as on a first visit.
        }
      }
      const kept = Object.entries(pick(own, 'device')).filter(([, value]) => value !== undefined);
      takeOver({ ...pick(serverUi, 'device'), ...Object.fromEntries(kept), ...pick(serverUi, 'shared') });

      stopListening = await listenEvent<{ ui: UiPreferences; by: string | null }>(
        'iris://ui-changed',
        ({ payload }) => {
          if (payload.by !== CLIENT_ID) takeOver(pick(payload.ui, 'shared'));
        },
      );
    },

    refresh(serverUi) {
      takeOver(pick(serverUi, 'shared'));
    },

    async save() {
      const ui = app.current();
      if (!isWebBackendRuntime()) {
        // The desktop window: everything goes to the config file.
        await saveUiPreferences(ui, CLIENT_ID);
        return;
      }
      try {
        localStorage.setItem(DEVICE_LAYOUT_STORAGE_KEY, JSON.stringify(pick(ui, 'device')));
      } catch {
        // No storage on this browser: the arrangement lasts until the page is closed.
      }
      // Only what this device changed, so a page that was away never writes back old
      // values, and arranging the screen sends nothing at all.
      const changed = Object.fromEntries(
        Object.entries(pick(ui, 'shared')).filter(
          ([key, value]) => JSON.stringify(value) !== JSON.stringify(settled[key as UiKey]),
        ),
      ) as Partial<UiPreferences>;
      if (Object.keys(changed).length === 0) return;
      await saveUiPreferences(changed, CLIENT_ID);
      settled = { ...settled, ...changed };
    },

    stop() {
      stopListening();
    },
  };
}
