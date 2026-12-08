import type { Component } from 'svelte';
import AboutSection from './sections/AboutSection.svelte';
import AgentsProjectsSection from './sections/AgentsProjectsSection.svelte';
import AppearanceSection from './sections/AppearanceSection.svelte';
import HostsGatewaysSection from './sections/HostsGatewaysSection.svelte';
import SidebarSection from './sections/SidebarSection.svelte';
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
    summary: 'Chat width and session list density.',
    component: AppearanceSection,
  },
  {
    id: 'sidebar',
    label: 'Sidebar',
    summary: 'How sessions are grouped and sorted.',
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
