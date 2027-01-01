/**
 * Browser sandboxes: the remote browsers a user runs themselves (noVNC, Kasm, a browser in
 * Docker, any self-hosted remote browser) and opens in the Sandbox tab of the right rail.
 *
 * Plain TypeScript with no Svelte or DOM dependency so it can be unit tested. The address
 * rules repeat the ones in `src-tauri/src/sandboxes.rs` so an error shows next to its field
 * before a round trip; Rust stays authoritative.
 */
import type { SandboxConfig, SandboxDisplayMode } from './types';

export type { SandboxConfig, SandboxDisplayMode };

export const MAX_SANDBOX_NAME_CHARS = 60;
export const MAX_SANDBOX_DESCRIPTION_CHARS = 200;
export const MAX_SANDBOX_URL_CHARS = 2048;
export const MAX_SANDBOX_AGENT_TOOLS = 20;
export const MAX_SANDBOX_AGENT_TOOL_CHARS = 100;

/** What the create and update commands take. */
export interface SandboxInput {
  name: string;
  url: string;
  description: string | null;
  /** Null keeps the saved mode when editing. */
  displayMode: SandboxDisplayMode | null;
  /** Left out or null keeps the saved list when editing. */
  agentTools?: string[] | null;
  /** Left out or null keeps the saved list when editing. */
  releaseTools?: string[] | null;
}

export type SandboxProbeOutcome = 'reachable' | 'server_error' | 'unreachable' | 'invalid_url';

export type FrameReason =
  | 'no_restriction'
  | 'frame_ancestors_allows'
  | 'x_frame_options_deny'
  | 'x_frame_options_same_origin'
  | 'frame_ancestors_none'
  | 'frame_ancestors_self'
  | 'frame_ancestors_other'
  | 'untrusted_certificate'
  | 'mixed_content';

/** Result of the connection test, as Rust reports it. */
export interface SandboxProbeResult {
  outcome: SandboxProbeOutcome;
  /** Plain-language result, ready to show. */
  message: string;
  displayMode: SandboxDisplayMode | null;
  reason: FrameReason | null;
  httpStatus: number | null;
  latencyMs: number | null;
  /** The normalized address that was tested. */
  url: string | null;
}

export type SandboxTone = 'ok' | 'warn' | 'err' | 'dim';

// --- Address rules --------------------------------------------------------------------------

const NEEDS_SCHEME = 'Enter a full address that starts with http:// or https://.';

/** The error for a sandbox address, or null when it is acceptable. */
export function sandboxUrlError(raw: string): string | null {
  const text = raw.trim();
  if (!text) return 'Enter the sandbox address, for example https://sandbox.example.com/.';
  if (text.length > MAX_SANDBOX_URL_CHARS) {
    return `Use an address of at most ${MAX_SANDBOX_URL_CHARS} characters.`;
  }
  if (/\s/.test(text)) return 'The address cannot contain spaces.';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return NEEDS_SCHEME;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return NEEDS_SCHEME;
  if (!url.hostname) return 'The address is missing a host name.';
  if (url.username || url.password) {
    return 'Do not put a user name or password in the address. Sign in inside the sandbox instead.';
  }
  for (const key of url.searchParams.keys()) {
    if (['password', 'passwd', 'pwd'].includes(key.toLowerCase())) {
      return 'Do not put a password in the address: it would be saved in the config file. Sign in inside the sandbox instead.';
    }
  }
  return null;
}

/**
 * A sandbox address that is safe to load in a frame or hand to a window, or null. Used as a
 * last check right before an address is put on screen, whatever the saved value is.
 */
export function safeSandboxUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || sandboxUrlError(raw)) return null;
  return new URL(raw.trim()).toString();
}

// --- Form -----------------------------------------------------------------------------------

export interface SandboxForm {
  name: string;
  url: string;
  description: string;
  displayMode: SandboxDisplayMode;
  /** The agent tools of this sandbox as typed: names separated by commas or new lines. */
  agentTools: string;
  /** The tools that give this sandbox back, typed the same way. */
  releaseTools: string;
}

export type SandboxFieldErrors = Partial<
  Record<'name' | 'url' | 'description' | 'agentTools' | 'releaseTools', string>
>;

export function emptySandboxForm(): SandboxForm {
  return {
    name: '',
    url: '',
    description: '',
    displayMode: 'embedded',
    agentTools: '',
    releaseTools: '',
  };
}

/** The tool names typed into the form, trimmed, without blanks or repeats. */
export function parseAgentTools(raw: string): string[] {
  const tools: string[] = [];
  for (const part of raw.split(/[,\n]/)) {
    const tool = part.trim();
    if (tool && !tools.some((seen) => seen.toLowerCase() === tool.toLowerCase())) tools.push(tool);
  }
  return tools;
}

export function sandboxFormFrom(sandbox: SandboxConfig): SandboxForm {
  return {
    name: sandbox.name,
    url: sandbox.url,
    description: sandbox.description ?? '',
    displayMode: sandbox.displayMode === 'window' ? 'window' : 'embedded',
    agentTools: (sandbox.agentTools ?? []).join(', '),
    releaseTools: (sandbox.releaseTools ?? []).join(', '),
  };
}

export function sandboxNameError(
  raw: string,
  sandboxes: readonly Pick<SandboxConfig, 'id' | 'name'>[],
  editingId: string | null,
): string | null {
  const name = raw.trim();
  if (!name) return 'Enter a name.';
  if (name.length > MAX_SANDBOX_NAME_CHARS) {
    return `Use a name of at most ${MAX_SANDBOX_NAME_CHARS} characters.`;
  }
  const taken = sandboxes.some(
    (other) => other.id !== editingId && other.name.trim().toLowerCase() === name.toLowerCase(),
  );
  return taken ? 'Another sandbox already uses this name.' : null;
}

export function validateSandboxForm(
  form: SandboxForm,
  sandboxes: readonly Pick<SandboxConfig, 'id' | 'name'>[],
  editingId: string | null,
): SandboxFieldErrors {
  const errors: SandboxFieldErrors = {};
  const name = sandboxNameError(form.name, sandboxes, editingId);
  if (name) errors.name = name;
  const url = sandboxUrlError(form.url);
  if (url) errors.url = url;
  if (form.description.trim().length > MAX_SANDBOX_DESCRIPTION_CHARS) {
    errors.description = `Use a description of at most ${MAX_SANDBOX_DESCRIPTION_CHARS} characters.`;
  }
  for (const field of ['agentTools', 'releaseTools'] as const) {
    const tools = parseAgentTools(form[field]);
    if (tools.length > MAX_SANDBOX_AGENT_TOOLS) {
      errors[field] = `List at most ${MAX_SANDBOX_AGENT_TOOLS} tool names.`;
    } else if (tools.some((tool) => tool.length > MAX_SANDBOX_AGENT_TOOL_CHARS)) {
      errors[field] = `Use tool names of at most ${MAX_SANDBOX_AGENT_TOOL_CHARS} characters.`;
    }
  }
  return errors;
}

export function toSandboxInput(form: SandboxForm): SandboxInput {
  return {
    name: form.name.trim(),
    url: form.url.trim(),
    description: form.description.trim() || null,
    displayMode: form.displayMode,
    agentTools: parseAgentTools(form.agentTools),
    releaseTools: parseAgentTools(form.releaseTools),
  };
}

// --- Quick-start templates ------------------------------------------------------------------

export interface SandboxTemplate {
  id: 'vps-novnc' | 'kasm' | 'local-docker' | 'custom';
  /** Title of the card. */
  title: string;
  /** One line under the title. */
  summary: string;
  /** Values the card fills in. The address is a pattern to edit, never a real server. */
  name: string;
  url: string;
  description: string;
  /** Shown under the address field after the card is chosen. */
  urlHint: string;
}

/** The starter cards of the guided setup, in display order. */
export const SANDBOX_TEMPLATES: readonly SandboxTemplate[] = [
  {
    id: 'vps-novnc',
    title: 'Self-hosted VPS / noVNC',
    summary: 'A browser desktop on your own server, reached through noVNC.',
    name: 'VPS Browser',
    url: 'https://sandbox.example.com/vnc.html',
    description: 'Persistent browser on my server',
    urlHint:
      'Replace sandbox.example.com with the address of your server. noVNC usually serves its page at /vnc.html.',
  },
  {
    id: 'kasm',
    title: 'Kasm Workspaces',
    summary: 'A workspace from your Kasm server.',
    name: 'Kasm Workspace',
    url: 'https://kasm.example.com/',
    description: 'Kasm browser workspace',
    urlHint: 'Replace kasm.example.com with the address of your Kasm server.',
  },
  {
    id: 'local-docker',
    title: 'Local Docker Browser',
    summary: 'A browser in a Docker container on this computer.',
    name: 'Local Docker Browser',
    url: 'http://localhost:6901',
    description: 'Browser in Docker on this computer',
    urlHint:
      'Port 6901 is the one in the example command under “Don\'t have one yet?”. Change it if your container publishes another port.',
  },
  {
    id: 'custom',
    title: 'Custom URL',
    summary: 'Any other remote browser you can open at a web address.',
    name: '',
    url: 'https://',
    description: '',
    urlHint: 'Enter the address you would type into a browser to open your sandbox.',
  },
];

export function sandboxTemplate(id: string): SandboxTemplate | undefined {
  return SANDBOX_TEMPLATES.find((template) => template.id === id);
}

/** The form a starter card produces. A name already taken gets a number. */
export function formFromTemplate(
  template: SandboxTemplate,
  sandboxes: readonly Pick<SandboxConfig, 'name'>[] = [],
): SandboxForm {
  let name = template.name;
  if (name) {
    const taken = new Set(sandboxes.map((sandbox) => sandbox.name.trim().toLowerCase()));
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${template.name} ${n}`;
  }
  return {
    name,
    url: template.url,
    description: template.description,
    displayMode: 'embedded',
    agentTools: '',
    releaseTools: '',
  };
}

/**
 * One command that starts a persistent Chromium in Docker on this computer, from the
 * documented options of the LinuxServer.io Chromium image:
 *
 * - `-v iris-browser-config:/config` keeps the browser profile (logins, cookies) in a named
 *   volume, so it survives restarts and image updates.
 * - `-p 127.0.0.1:6901:3000` publishes the image's HTTP port on this computer only, at the
 *   address the Local Docker Browser card fills in. The image has no sign-in of its own.
 * - `-p 127.0.0.1:6902:3001` publishes its HTTPS port (self-signed certificate) as well.
 */
export const DOCKER_EXAMPLE_COMMAND =
  'docker run -d --name=iris-browser -e PUID=1000 -e PGID=1000 -e TZ=Etc/UTC ' +
  '-p 127.0.0.1:6901:3000 -p 127.0.0.1:6902:3001 -v iris-browser-config:/config ' +
  '--shm-size="1gb" --restart unless-stopped lscr.io/linuxserver/chromium:latest';

export const DOCKER_EXAMPLE_URL = 'http://localhost:6901';
export const DOCKER_EXAMPLE_HTTPS_URL = 'https://localhost:6902';

// --- Connection test ------------------------------------------------------------------------

/** Heading and tone for a connection test result. The full sentence is `result.message`. */
export function describeProbe(result: SandboxProbeResult): { tone: SandboxTone; title: string } {
  switch (result.outcome) {
    case 'reachable':
      return result.displayMode === 'window'
        ? { tone: 'warn', title: 'Reachable. Opens in its own window' }
        : { tone: 'ok', title: 'Reachable. Shows inside the rail' };
    case 'server_error':
      return { tone: 'err', title: 'Answered with an error' };
    case 'unreachable':
      return { tone: 'err', title: 'Not reachable' };
    default:
      return { tone: 'err', title: 'Address not valid' };
  }
}

/** Whether a test result belongs to the address now in the form. */
export function probeMatchesUrl(result: SandboxProbeResult | null, rawUrl: string): boolean {
  if (!result?.url) return false;
  return safeSandboxUrl(rawUrl) === result.url;
}

export function displayModeLabel(mode: SandboxDisplayMode): string {
  return mode === 'window' ? 'Opens in its own window' : 'Shows inside the rail';
}

// --- Opening and closing for an agent -------------------------------------------------------

/** Lower case, with every run of other characters turned into one space. */
function toolWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * What the tool names in the settings are looked for in: the name of the called tool. A
 * gateway that runs on-demand tools through a wrapper tool reports the wrapper's name and puts
 * the real tool in the preview ("Sandbox - remote browser click"), so for the wrapper the
 * preview is read as well. The preview of any other tool is free text (a shell command, a
 * search) and is never matched. For a wrapper call that carries several tools, gateways name
 * the first one only ("Sandbox - remote browser click +2"); the others cannot be seen here.
 */
function calledTool(tool: string, preview: string): string[] {
  const name = toolWords(tool);
  return name === 'tool call' ? [name, toolWords(preview)] : [name];
}

/**
 * Whether one of the tool names, or parts of them, in `entries` occurs in the call.
 * Punctuation and case do not count: `remote_browser` matches `mcp__sandbox__remote_browser_click`.
 */
function matchesTools(entries: readonly string[] | undefined, called: readonly string[]): boolean {
  return (entries ?? []).some((raw) => {
    const wanted = toolWords(raw);
    return wanted !== '' && called.some((text) => text.includes(wanted));
  });
}

/** The sandboxes an agent's tool call gives back (`releaseTools`), once it has succeeded. */
export function sandboxesReleasedBy(
  sandboxes: readonly SandboxConfig[],
  tool: string,
  preview: string,
): SandboxConfig[] {
  const called = calledTool(tool, preview);
  return sandboxes.filter((sandbox) => matchesTools(sandbox.releaseTools, called));
}

/**
 * The sandbox an agent's tool call works in (`agentTools`), or null. A call that gives a
 * sandbox back is never work in one, even when it matches both lists.
 */
export function sandboxForTool(
  sandboxes: readonly SandboxConfig[],
  tool: string,
  preview: string,
): SandboxConfig | null {
  if (sandboxesReleasedBy(sandboxes, tool, preview).length > 0) return null;
  const called = calledTool(tool, preview);
  return sandboxes.find((sandbox) => matchesTools(sandbox.agentTools, called)) ?? null;
}

let requestedSandboxId: string | null = null;
let showRequested: ((id: string) => void) | null = null;

/**
 * Ask the Sandbox tab to show this sandbox, connected. A tab that is mounted switches at
 * once; otherwise the request waits for the next time the tab opens.
 *
 * With `onlyIfMounted` nothing waits: a caller that has already recorded the selection for
 * the tab to read when it mounts (the app, per chat session) must not leave a request behind
 * that a later mount, possibly for another session, would pick up.
 */
export function showSandbox(id: string, options: { onlyIfMounted?: boolean } = {}): void {
  if (showRequested) showRequested(id);
  else if (!options.onlyIfMounted) requestedSandboxId = id;
}

/**
 * Called by the Sandbox tab when it mounts. `handler` gets a request that was waiting, then
 * every later one, until the returned function is called.
 */
export function onShowSandbox(handler: (id: string) => void): () => void {
  showRequested = handler;
  if (requestedSandboxId) handler(requestedSandboxId);
  requestedSandboxId = null;
  return () => {
    if (showRequested === handler) showRequested = null;
  };
}

// --- Sandbox tab ----------------------------------------------------------------------------

/** The sandbox the tab shows: the selected one if it still exists, else the first. */
export function pickSandbox(
  sandboxes: readonly SandboxConfig[],
  selectedId: string | null,
): SandboxConfig | null {
  return sandboxes.find((sandbox) => sandbox.id === selectedId) ?? sandboxes[0] ?? null;
}

export type Reachability = 'unknown' | 'checking' | 'reachable' | 'unreachable';

export function reachabilityOf(result: SandboxProbeResult | null, checking: boolean): Reachability {
  if (!result) return checking ? 'checking' : 'unknown';
  return result.outcome === 'reachable' ? 'reachable' : 'unreachable';
}

export function describeReachability(state: Reachability): { tone: SandboxTone; label: string } {
  switch (state) {
    case 'reachable':
      return { tone: 'ok', label: 'Reachable' };
    case 'unreachable':
      return { tone: 'err', label: 'Not reachable' };
    case 'checking':
      return { tone: 'dim', label: 'Checking…' };
    default:
      return { tone: 'dim', label: 'Not checked yet' };
  }
}

/**
 * What the Sandbox tab shows for a sandbox.
 *
 * - `frame`: the embedded frame.
 * - `window`: the sandbox opens in its own window; the tab explains why and offers the button.
 * - `blocked`: saved as embedded, but the last test says the page refuses to be framed.
 * - `unreachable`: nothing answered; the tab says so and offers Try again.
 * - `checking`: the first test has not finished. No frame is mounted before it has.
 * - `disconnected`: the user disconnected; nothing is loaded.
 * - `invalid`: the saved address is not an http:// or https:// address.
 */
export type SandboxView =
  | 'frame'
  | 'window'
  | 'blocked'
  | 'unreachable'
  | 'checking'
  | 'disconnected'
  | 'invalid';

export function sandboxView(
  sandbox: Pick<SandboxConfig, 'url' | 'displayMode'>,
  connected: boolean,
  probe: SandboxProbeResult | null,
): SandboxView {
  if (!safeSandboxUrl(sandbox.url)) return 'invalid';
  if (sandbox.displayMode === 'window') return 'window';
  if (!connected) return 'disconnected';
  if (!probe) return 'checking';
  if (probe.outcome !== 'reachable') return 'unreachable';
  return probe.displayMode === 'window' ? 'blocked' : 'frame';
}

/** Seconds between reachability checks while the Sandbox tab is on screen. */
export const REACHABILITY_POLL_MS = 30_000;
