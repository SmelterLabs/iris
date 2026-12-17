import type { Component } from 'svelte';
import AboutSection from './sections/AboutSection.svelte';
import AccountsSection from './sections/AccountsSection.svelte';
import AgentsProjectsSection from './sections/AgentsProjectsSection.svelte';
import AgentsSection from './sections/AgentsSection.svelte';
import AppearanceSection from './sections/AppearanceSection.svelte';
import HostsGatewaysSection from './sections/HostsGatewaysSection.svelte';
import KeyboardShortcutsSection from './sections/KeyboardShortcutsSection.svelte';
import ModelsProvidersSection from './sections/ModelsProvidersSection.svelte';
import NewSessionDefaultsSection from './sections/NewSessionDefaultsSection.svelte';
import SidebarSection from './sections/SidebarSection.svelte';
import VoiceSection from './sections/VoiceSection.svelte';
import BrowserSection from './BrowserSection.svelte';
import SandboxesSection from './SandboxesSection.svelte';
import type { SettingsSectionProps } from './types';

export interface SettingsSection {
  /** Stable id, unique in the registry. */
  id: string;
  /** Name shown in the section list and as the page heading. */
  label: string;
  /** One line shown under the heading. */
  summary: string;
  component: Component<SettingsSectionProps>;
}

/**
 * Every section of the Settings view, in display order.
 *
 * To add a section: create a component under `sections/` that takes
 * `SettingsSectionProps`, then add one entry here.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: 'appearance',
    label: 'Appearance',
    summary: 'Chat width, text sizes, activity detail, session list density, menu transparency and the status bar.',
    component: AppearanceSection,
  },
  {
    id: 'sidebar',
    label: 'Sidebar',
    summary: 'Grouping, sorting and Smart Folders.',
    component: SidebarSection,
  },
  {
    id: 'hosts',
    label: 'Hosts & gateways',
    summary: 'The gateways Iris connects to, their status and access tokens.',
    component: HostsGatewaysSection,
  },
  {
    id: 'agents',
    label: 'Agents & projects',
    summary: 'The agents Iris shows and the project folders sessions are grouped under.',
    component: AgentsProjectsSection,
  },
  {
    // `agents` is the id of "Agents & projects" (the roster); this one holds per-agent settings.
    id: 'agent-settings',
    label: 'Agents',
    summary: 'The default model and the fallback models, for all agents and for each agent.',
    component: AgentsSection,
  },
  {
    id: 'sandboxes',
    label: 'Sandboxes',
    summary: 'Your own remote browsers, shown in the Sandbox tab of the workspace rail.',
    // Reads and writes through its own commands; the shared section props are unused.
    component: SandboxesSection as unknown as Component<SettingsSectionProps>,
  },
  {
    id: 'browser',
    label: 'Browser',
    summary: 'The Browser tab of the workspace rail: its sign-ins and browsing data.',
    // Reads and writes through its own commands; the shared section props are unused.
    component: BrowserSection as unknown as Component<SettingsSectionProps>,
  },
  {
    id: 'new-session',
    label: 'New session defaults',
    summary: 'The host, agent and project a new session starts with, and your favorite models.',
    component: NewSessionDefaultsSection,
  },
  {
    id: 'models-providers',
    label: 'Models & providers',
    summary: 'Which providers each host is signed in to, their models, and how to sign in.',
    component: ModelsProvidersSection,
  },
  {
    id: 'voice',
    label: 'Voice',
    summary: 'The voice engines each agent can be called on, and the engine, voice and credential a call uses.',
    component: VoiceSection,
  },
  {
    id: 'accounts',
    label: 'Accounts',
    summary: 'The optional account switcher: its setup, the active accounts, and switching.',
    component: AccountsSection,
  },
  {
    id: 'shortcuts',
    label: 'Keyboard shortcuts',
    summary: 'Every keyboard shortcut, by area.',
    // Takes no props; the ones every section is given are simply unused.
    component: KeyboardShortcutsSection as unknown as Component<SettingsSectionProps>,
  },
  {
    id: 'about',
    label: 'About',
    summary: 'Version, build and where Iris keeps its configuration.',
    component: AboutSection,
  },
];

export const DEFAULT_SETTINGS_SECTION_ID = SETTINGS_SECTIONS[0].id;

/** The section with this id, or the first section when the id is unknown or missing. */
export function findSettingsSection(
  id: string | null | undefined,
  sections: readonly SettingsSection[] = SETTINGS_SECTIONS,
): SettingsSection {
  return sections.find((section) => section.id === id) ?? sections[0];
}

/** Id of the section `step` places away from `id`, wrapping at both ends. */
export function neighbourSettingsSectionId(
  id: string,
  step: 1 | -1,
  sections: readonly SettingsSection[] = SETTINGS_SECTIONS,
): string {
  const index = Math.max(
    0,
    sections.findIndex((section) => section.id === id),
  );
  return sections[(index + step + sections.length) % sections.length].id;
}
