/**
 * Documents pinned to a project (`ui.projectPins`): the Artifacts tab pins the file it shows,
 * and the Environment tab lists the pins of the project the open chat belongs to.
 *
 * A pin is a link to the live file, never a copy. It stays when the file is gone, until the
 * user removes it, and removing it does not touch the file.
 */
import { absoluteArtifactPath, artifactDirname, artifactIdentityPath, isAbsoluteArtifactPath } from './artifacts';
import type { DirListing } from './fileExplorer';
import { mediaBasename } from './inlineMedia';
import { belongsToProject, type RequestProject } from './savedRequests';
import { normalizePathKey } from './sessions';
import type { AgentConfig, ProjectConfig, ProjectPin } from './types';

/** What the rail's tabs are told about the pins of the open chat's project. */
export interface ProjectPins {
  project: RequestProject;
  /** Newest first. */
  pins: readonly ProjectPin[];
  agents: readonly AgentConfig[];
  /** Change the saved pins of all projects as they stand now, and store them. */
  onChange: (update: (all: readonly ProjectPin[]) => ProjectPin[]) => Promise<void>;
}

/** A file on an agent's host. */
export interface PinTarget {
  agentId: string;
  path: string;
  base?: string | null;
}

/** Read the stored list; a row that is not a pin is left out. */
export function parseProjectPins(value: unknown): ProjectPin[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  const out: ProjectPin[] = [];
  for (const row of value as Array<Partial<ProjectPin> | null>) {
    if (!row || ids.has(row.id ?? '')) continue;
    const { id, projectPath, path, agentId, agentName, pinnedAt } = row;
    if (![id, projectPath, path, agentId].every((text) => typeof text === 'string' && text.trim())) continue;
    ids.add(id!);
    out.push({
      id: id!,
      projectPath: projectPath!,
      path: path!,
      agentId: agentId!,
      agentName: typeof agentName === 'string' ? agentName : '',
      pinnedAt: typeof pinnedAt === 'number' && Number.isFinite(pinnedAt) ? pinnedAt : 0,
    });
  }
  return out;
}

export function pinsForProject(
  pins: readonly ProjectPin[],
  project: RequestProject,
  projects: ProjectConfig[],
): ProjectPin[] {
  return pins
    .filter((pin) => belongsToProject(pin.projectPath, project, projects))
    .sort((a, b) => b.pinnedAt - a.pinnedAt);
}

/** The pin of this file, whichever agent of the same host it was pinned through. */
export function pinOf(
  pins: readonly ProjectPin[],
  target: PinTarget,
  agents: readonly AgentConfig[],
): ProjectPin | null {
  const hostOf = (id: string) => agents.find((agent) => agent.id === id)?.hostId ?? `agent ${id}`;
  const path = artifactIdentityPath(target.path, target.base ?? null);
  const host = hostOf(target.agentId);
  return pins.find((pin) => artifactIdentityPath(pin.path, null) === path && hostOf(pin.agentId) === host) ?? null;
}

/** Whether a file can be pinned: its full path has to be known. */
export function canPin(target: PinTarget): boolean {
  return Boolean(target.agentId) && isAbsoluteArtifactPath(absoluteArtifactPath(target.path, target.base ?? null));
}

export function addPin(
  pins: readonly ProjectPin[],
  target: PinTarget,
  project: RequestProject,
  agents: readonly AgentConfig[],
  nowSecs = Math.floor(Date.now() / 1000),
): ProjectPin[] {
  const here = pins.filter((pin) => normalizePathKey(pin.projectPath) === normalizePathKey(project.path));
  if (!canPin(target) || pinOf(here, target, agents)) return [...pins];
  return [
    ...pins,
    {
      // Not `randomUUID`: a browser that opened Iris over plain http has none.
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      projectPath: project.path,
      path: absoluteArtifactPath(target.path, target.base ?? null),
      agentId: target.agentId,
      agentName: agents.find((agent) => agent.id === target.agentId)?.name ?? '',
      pinnedAt: nowSecs,
    },
  ];
}

export function removePin(pins: readonly ProjectPin[], id: string): ProjectPin[] {
  return pins.filter((pin) => pin.id !== id);
}

/** `today`, `Dec 18`, or `Dec 18, 2025` for another year. Empty when the day is not known. */
export function pinDay(pinnedAt: number, now = new Date()): string {
  if (pinnedAt <= 0) return '';
  const day = new Date(pinnedAt * 1000);
  if (day.toDateString() === now.toDateString()) return 'today';
  const year = day.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return day.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year });
}

/** The agent a pin is read through, by its present name, and the day it was pinned. */
export function pinDetails(pin: ProjectPin, agents: readonly AgentConfig[], now = new Date()): string {
  const name = agents.find((agent) => agent.id === pin.agentId)?.name ?? pin.agentName;
  return [name, pinDay(pin.pinnedAt, now)].filter(Boolean).join(' · ');
}

const nameKey = (name: string) => name.normalize('NFC').toLowerCase();

/**
 * The ids of the pins whose file is gone. Only the names in the folders are read, once per
 * folder. A host that does not answer, or a folder that is refused or cut short, says nothing
 * about a file, so its pins are not in the result.
 */
export async function findGonePins(
  pins: readonly ProjectPin[],
  list: (agentId: string, folder: string) => Promise<DirListing>,
): Promise<Set<string>> {
  const folders = new Map<string, { agentId: string; folder: string; pins: ProjectPin[] }>();
  for (const pin of pins) {
    const folder = artifactDirname(pin.path);
    if (!folder) continue;
    const key = `${pin.agentId}\n${folder}`;
    const group = folders.get(key) ?? { agentId: pin.agentId, folder, pins: [] };
    group.pins.push(pin);
    folders.set(key, group);
  }
  const gone = new Set<string>();
  await Promise.all(
    [...folders.values()].map(async (group) => {
      const listing = await list(group.agentId, group.folder).catch(() => null);
      if (!listing || (listing.status !== 'missing' && (listing.status !== 'ok' || listing.truncated))) return;
      const names = new Set(listing.entries.filter((e) => e.kind === 'file').map((e) => nameKey(e.name)));
      for (const pin of group.pins) if (!names.has(nameKey(mediaBasename(pin.path)))) gone.add(pin.id);
    }),
  );
  return gone;
}
