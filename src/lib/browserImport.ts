/**
 * Import sign-ins: what the dialog shows and decides, as plain TypeScript.
 *
 * The cookies themselves never reach the interface. `browser_import.rs` reads them, keeps
 * them in memory, and sends a list of sites with counts; the dialog sends back the sites the
 * person chose, and only those are written to the Browser tab's cookie store.
 */

export type ImportSourceKind = 'chromium' | 'firefox';

/** A browser found on this computer; mirrors `Source` in `browser_import.rs`. */
export interface ImportSource {
  id: string;
  name: string;
  kind: ImportSourceKind;
  /** For a Chromium browser, the address of the page that holds its debugging switch. */
  debuggingAddress: string | null;
}

export interface ImportSources {
  available: boolean;
  /** Why not, when `available` is false. */
  reason: string | null;
  sources: ImportSource[];
}

/** Why a site is listed first. */
export type SiteLabel = 'banking' | 'email' | 'signIn';

export interface ImportSite {
  site: string;
  label: SiteLabel | null;
  /** How many cookies the site has. */
  cookies: number;
}

/** The site list of one read; mirrors `ImportListing`. */
export interface ImportListing {
  /** Names the cookies held for this list; sent back with the chosen sites. */
  token: number;
  sourceName: string;
  sites: ImportSite[];
  cookies: number;
  /** Cookies left out: expired, or tied to a container or to another site's frame. */
  skipped: number;
  /** Seconds the list stays valid before the held cookies are dropped. */
  validForSeconds: number;
}

export interface ImportSiteResult {
  site: string;
  /** Cookies that are in the Browser tab's store. */
  cookies: number;
  /** Cookies the Browser tab did not accept. */
  failed: number;
  /** Cookies Iris did not write: expired meanwhile, or session cookies with the tab closed. */
  skipped: number;
}

/** What an import did; mirrors `ImportSummary`. */
export interface ImportSummary {
  sites: ImportSiteResult[];
  cookies: number;
  failed: number;
  /** Written cookies that last only until the Browser tab's page closes. */
  sessionCookies: number;
  /** Cookies that expired while the site list was open and were not written. */
  expired: number;
  /** Session cookies that were not written because the Browser tab was not open. */
  needsOpenTab: number;
}

/** A rejected import command; mirrors `ImportError`. */
export interface ImportFailure {
  kind: string;
  message: string;
}

const LABEL_TEXT: Record<SiteLabel, string> = {
  banking: 'Banking',
  email: 'Email',
  signIn: 'Sign-in service',
};

export function siteLabelText(label: SiteLabel): string {
  return LABEL_TEXT[label];
}

function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The selection a new site list starts with: every site. */
export function allSites(sites: readonly ImportSite[]): Set<string> {
  return new Set(sites.map((entry) => entry.site));
}

/** The selection with `site` switched. A new set, so the interface sees the change. */
export function toggleSite(selection: ReadonlySet<string>, site: string): Set<string> {
  const next = new Set(selection);
  if (!next.delete(site)) next.add(site);
  return next;
}

/** The rows that match what was typed into the filter field, in list order. */
export function filterSites(sites: readonly ImportSite[], query: string): ImportSite[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...sites];
  return sites.filter(
    (entry) =>
      entry.site.includes(needle) ||
      (entry.label !== null && siteLabelText(entry.label).toLowerCase().includes(needle)),
  );
}

/**
 * The selection after "Select all" or "Select none" with a filter in the field: only the
 * rows on screen change, so a filter can be used to pick a group.
 */
export function selectShown(
  selection: ReadonlySet<string>,
  shown: readonly ImportSite[],
  selected: boolean,
): Set<string> {
  const next = new Set(selection);
  for (const entry of shown) {
    if (selected) next.add(entry.site);
    else next.delete(entry.site);
  }
  return next;
}

/** The chosen sites in list order. A name that is not in the list is never sent. */
export function chosenSites(sites: readonly ImportSite[], selection: ReadonlySet<string>): string[] {
  return sites.filter((entry) => selection.has(entry.site)).map((entry) => entry.site);
}

export function selectionText(selected: number, total: number): string {
  return `${selected} of ${plural(total, 'site')} selected`;
}

/** What was read, said before anything is copied. */
export function listingText(listing: ImportListing): string {
  return (
    `${plural(listing.cookies, 'cookie')} of ${plural(listing.sites.length, 'site')} ` +
    `${listing.cookies === 1 ? 'was' : 'were'} read from ${listing.sourceName}. Nothing has been copied yet.`
  );
}

/** Notes under the site list, for what the list does not contain. */
export function listingNotes(listing: ImportListing): string[] {
  const notes: string[] = [];
  if (listing.skipped > 0) {
    notes.push(
      `${plural(listing.skipped, 'cookie')} ${listing.skipped === 1 ? 'was' : 'were'} left out: expired, ` +
        "or tied to a container, a private window or another site's frame.",
    );
  }
  return notes;
}

/** The steps the dialog shows for a browser before anything is read. */
export function sourceSteps(source: ImportSource): string[] {
  if (source.kind === 'firefox') {
    return [
      "Iris reads Firefox's cookie file directly. There is nothing to switch on, and Firefox can stay open.",
      'Cookies of container tabs and private windows are not read.',
    ];
  }
  const address = source.debuggingAddress ?? 'chrome://inspect/#remote-debugging';
  return [
    `In ${source.name}, open ${address} and switch on "Allow remote debugging for this browser instance". ` +
      'This switch is yours: Iris does not turn it on.',
    'Come back here and choose Read sign-ins.',
    `${source.name} asks "Allow remote debugging?". Choose Allow. Iris connects once, asks for the cookie list and disconnects.`,
    `Afterwards, switch the setting off again in ${source.name}.`,
  ];
}

/** What the dialog says while it waits for the browser. */
export function waitingText(source: ImportSource): string {
  return source.kind === 'firefox'
    ? `Reading the cookie file of ${source.name}…`
    : `Waiting for ${source.name}. Accept its "Allow remote debugging?" prompt; Iris waits up to two minutes.`;
}

/** A rejected import command as `{ kind, message }`, whatever shape it arrived in. */
export function importFailure(err: unknown, fallback: string): ImportFailure {
  if (err && typeof err === 'object') {
    const { kind, message } = err as { kind?: unknown; message?: unknown };
    if (typeof message === 'string' && message.trim()) {
      return { kind: typeof kind === 'string' ? kind : 'error', message };
    }
  }
  if (typeof err === 'string' && err.trim()) return { kind: 'error', message: err };
  return { kind: 'error', message: fallback };
}

/** The first line of the result. It says what was copied, never that a site is signed in. */
export function summaryHeadline(summary: ImportSummary): string {
  const imported = summary.sites.filter((entry) => entry.cookies > 0).length;
  if (imported === 0) return 'No cookies were copied.';
  return (
    `${plural(summary.cookies, 'cookie')} of ${plural(imported, 'site')} ` +
    `${summary.cookies === 1 ? 'was' : 'were'} copied into the Browser tab.`
  );
}

/** A name for one read, so that cancelling can say which read it means. */
export function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `read-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function siteResultText(result: ImportSiteResult): string {
  const parts = [result.cookies > 0 ? `${plural(result.cookies, 'cookie')} copied` : 'Nothing copied'];
  if (result.failed > 0) parts.push(`${result.failed} not accepted`);
  if (result.skipped > 0) parts.push(`${result.skipped} left out`);
  return parts.join(', ');
}

/** What the person should know after an import. The first note is always shown. */
export function summaryNotes(summary: ImportSummary): string[] {
  const notes = [
    'Copied does not always mean signed in. Some sites tie a sign-in to the browser it was made in ' +
      'and will ask you to sign in again.',
    'A page that is already open in the Browser tab uses the copied cookies after you reload it.',
  ];
  if (summary.sessionCookies > 0) {
    notes.push(
      `${plural(summary.sessionCookies, 'cookie')} ${summary.sessionCookies === 1 ? 'lasts' : 'last'} only ` +
        'until the Browser tab is closed with the rail, as in the browser the import came from.',
    );
  }
  if (summary.needsOpenTab > 0) {
    notes.push(
      `${plural(summary.needsOpenTab, 'cookie')} that ${summary.needsOpenTab === 1 ? 'lasts' : 'last'} only ` +
        `until the browser closes ${summary.needsOpenTab === 1 ? 'was' : 'were'} left out, because the ` +
        `Browser tab is not open: there ${summary.needsOpenTab === 1 ? 'it' : 'they'} would be gone at once. ` +
        `Open the Browser tab and import again to copy ${summary.needsOpenTab === 1 ? 'it' : 'them'}.`,
    );
  }
  if (summary.expired > 0) {
    notes.push(
      `${plural(summary.expired, 'cookie')} expired while the site list was open and ` +
        `${summary.expired === 1 ? 'was' : 'were'} left out.`,
    );
  }
  if (summary.failed > 0) {
    notes.push(
      `${plural(summary.failed, 'cookie')} ${summary.failed === 1 ? 'was' : 'were'} not accepted by the Browser tab.`,
    );
  }
  return notes;
}
