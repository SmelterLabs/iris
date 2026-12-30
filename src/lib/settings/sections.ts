import type { Component } from 'svelte';
import AboutSection from './sections/AboutSection.svelte';
import AccountsSection from './sections/AccountsSection.svelte';
import AgentsListSection from './sections/AgentsListSection.svelte';
import AppearanceSection from './sections/AppearanceSection.svelte';
import ChatSection from './sections/ChatSection.svelte';
import HostsGatewaysSection from './sections/HostsGatewaysSection.svelte';
import KeyboardShortcutsSection from './sections/KeyboardShortcutsSection.svelte';
import ModelsProvidersSection from './sections/ModelsProvidersSection.svelte';
import ModelsSection from './sections/ModelsSection.svelte';
import NotificationsSection from './sections/NotificationsSection.svelte';
import ProjectsSection from './sections/ProjectsSection.svelte';
import SidebarSection from './sections/SidebarSection.svelte';
import VoiceSection from './sections/VoiceSection.svelte';
import WebAccessSection from './sections/WebAccessSection.svelte';
import SandboxesSection from './SandboxesSection.svelte';
import type { SettingsIconName } from './SettingsIcon.svelte';
import { isTauriRuntime } from '../transport';
import type { SettingsSectionProps } from './types';

/** The headings of the section list, in display order. */
export const SETTINGS_GROUPS = ['Iris', 'Agents', 'Models', 'Connections'] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

export interface SettingsSection {
  /** Stable id, unique in the registry. */
  id: string;
  /** The heading it is listed under, or null for pages placed at the foot of the list. */
  group: SettingsGroup | null;
  /** Icon shown beside the name in the page list. */
  icon: SettingsIconName;
  /** Name shown in the section list and as the page heading. */
  label: string;
  /** One line shown under the heading. */
  summary: string;
  /** Null for a page the app itself draws (`STATUS_SECTION`). */
  component: Component<SettingsSectionProps> | null;
}

/**
 * Maps retired or legacy Settings section ids to their canonical section id so menus,
 * status bar actions, update dialogs and deep links keep opening the right page.
 */
export const SETTINGS_SECTION_ALIASES: Readonly<Record<string, string>> = {
  'new-session': 'chat',
  'agent-settings': 'models',
};

/**
 * "Web and mobile access" is switched, and devices are paired and removed, from the desktop
 * window only, so the section is never listed in the browser client.
 */
const WEB_ACCESS_SECTION: SettingsSection = {
  id: 'web-access',
  group: 'Connections',
  icon: 'phone',
  label: 'Web and mobile access',
  summary: 'Use this Iris from a phone, tablet or another browser, and choose which devices may.',
  // Reads and writes through its own commands; the shared section props are unused.
  component: WebAccessSection as unknown as Component<SettingsSectionProps>,
};

/**
 * What the status bar shows, for a window too small for the bar. `App.svelte` hands the page's
 * content to `SettingsView`, which lists the section first while the window is compact.
 */
export const STATUS_SECTION: SettingsSection = {
  id: 'status',
  group: 'Iris',
  icon: 'status',
  label: 'Status',
  summary: 'Gateways, updates, GPUs, account usage and the figures of the open chat.',
  component: null,
};

/**
 * Every section of the Settings view, in display order: the sections of each heading are
 * together, followed by the foot-of-list pages (Shortcuts and About).
 *
 * To add a section: create a component under `sections/` that takes
 * `SettingsSectionProps`, then add one entry here and list its
 * settings in `settingsSearch.ts`.
 */
export function listSettingsSections(webAccess: boolean): readonly SettingsSection[] {
  return ALL_SETTINGS_SECTIONS.filter((section) => webAccess || section !== WEB_ACCESS_SECTION);
}

const ALL_SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: 'appearance',
    group: 'Iris',
    icon: 'appearance',
    label: 'Appearance',
    summary: 'How Iris looks on this device.',
    component: AppearanceSection,
  },
  {
    id: 'chat',
    group: 'Iris',
    icon: 'chat',
    label: 'Chat',
    summary: 'What a chat shows, and what a new session starts with.',
    component: ChatSection as unknown as Component<SettingsSectionProps>,
  },
  {
    id: 'sidebar',
    group: 'Iris',
    icon: 'sidebar',
    label: 'Sidebar',
    summary: 'Grouping, order, density and Smart Folders.',
    component: SidebarSection,
  },
  {
    id: 'notifications',
    group: 'Iris',
    icon: 'bell',
    label: 'Notifications',
    summary: 'Alerts on this device.',
    component: NotificationsSection,
  },
  {
    id: 'agents',
    group: 'Agents',
    icon: 'agents',
    label: 'Agents',
    summary: 'Each agent is one Hermes profile. Choose one to change it.',
    component: AgentsListSection,
  },
  {
    id: 'projects',
    group: 'Agents',
    icon: 'projects',
    label: 'Projects',
    summary: 'Named folders that sessions are grouped under.',
    component: ProjectsSection,
  },
  {
    id: 'voice',
    group: 'Agents',
    icon: 'voice',
    label: 'Voice',
    summary: 'The voice engines each agent can be called on, and the engine, voice and credential a call uses.',
    component: VoiceSection,
  },
  {
    id: 'models',
    group: 'Models',
    icon: 'models',
    label: 'Models',
    summary: 'The models every agent uses unless it has its own, and your favorites.',
    component: ModelsSection as unknown as Component<SettingsSectionProps>,
  },
  {
    id: 'models-providers',
    group: 'Models',
    icon: 'providers',
    label: 'Models & providers',
    summary: 'Which providers each host is signed in to, their models, and how to sign in.',
    component: ModelsProvidersSection,
  },
  {
    id: 'accounts',
    group: 'Models',
    icon: 'accounts',
    label: 'Accounts',
    summary: 'Provider accounts on each host: which one is active, and the order they are tried in.',
    component: AccountsSection,
  },
  {
    id: 'hosts',
    group: 'Connections',
    icon: 'gateways',
    label: 'Hosts & gateways',
    summary: 'The gateways Iris connects to, their status and access tokens.',
    component: HostsGatewaysSection,
  },
  WEB_ACCESS_SECTION,
  {
    id: 'sandboxes',
    group: 'Connections',
    icon: 'sandboxes',
    label: 'Sandboxes',
    summary: 'Your own remote browsers, shown in the Sandbox tab of the workspace rail.',
    // Reads and writes through its own commands; the shared section props are unused.
    component: SandboxesSection as unknown as Component<SettingsSectionProps>,
  },
  {
    id: 'shortcuts',
    group: null,
    icon: 'shortcuts',
    label: 'Keyboard shortcuts',
    summary: 'Every keyboard shortcut, by area.',
    // Takes no props; the ones every section is given are simply unused.
    component: KeyboardShortcutsSection as unknown as Component<SettingsSectionProps>,
  },
  {
    id: 'about',
    group: null,
    icon: 'about',
    label: 'Updates & about',
    summary: 'Version, update channel and configuration folder.',
    component: AboutSection,
  },
];

export const SETTINGS_SECTIONS = listSettingsSections(isTauriRuntime());

/** The sections to list and to search. `status`: the window is too small for a status bar. */
export function settingsSections(status: boolean): readonly SettingsSection[] {
  return status ? [STATUS_SECTION, ...SETTINGS_SECTIONS] : SETTINGS_SECTIONS;
}

export const DEFAULT_SETTINGS_SECTION_ID = SETTINGS_SECTIONS[0].id;

/** Resolve a section id through the alias map (safely guarding against cycles). */
export function resolveSettingsSectionId(
  id: string | null | undefined,
  aliases: Readonly<Record<string, string>> = SETTINGS_SECTION_ALIASES,
): string | null {
  if (!id) return null;
  let current = id;
  const seen = new Set<string>();
  while (Object.prototype.hasOwnProperty.call(aliases, current) && !seen.has(current)) {
    seen.add(current);
    current = aliases[current];
  }
  return current;
}

/** The section with this id (or its alias target), or the first section when unknown or missing. */
export function findSettingsSection(
  id: string | null | undefined,
  sections: readonly SettingsSection[] = SETTINGS_SECTIONS,
  aliases: Readonly<Record<string, string>> = SETTINGS_SECTION_ALIASES,
): SettingsSection {
  const resolved = resolveSettingsSectionId(id, aliases);
  return (resolved ? sections.find((section) => section.id === resolved) : undefined) ?? sections[0];
}

/** Id of the section `step` places away from `id`, wrapping at both ends. */
export function neighbourSettingsSectionId(
  id: string,
  step: 1 | -1,
  sections: readonly SettingsSection[] = SETTINGS_SECTIONS,
): string {
  const resolved = resolveSettingsSectionId(id);
  const index = Math.max(
    0,
    sections.findIndex((section) => section.id === resolved),
  );
  return sections[(index + step + sections.length) % sections.length].id;
}
