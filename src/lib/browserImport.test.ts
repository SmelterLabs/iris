import { describe, expect, it } from 'vitest';
import {
  allSites,
  chosenSites,
  filterSites,
  importFailure,
  listingNotes,
  listingText,
  selectShown,
  selectionText,
  siteLabelText,
  siteResultText,
  sourceSteps,
  summaryHeadline,
  summaryNotes,
  toggleSite,
  waitingText,
  type ImportListing,
  type ImportSite,
  type ImportSource,
} from './browserImport';

const SITES: ImportSite[] = [
  { site: 'harbor-bank.example', label: 'banking', cookies: 4 },
  { site: 'postbox.example', label: 'email', cookies: 2 },
  { site: 'one-login.example', label: 'signIn', cookies: 1 },
  { site: 'maple-forum.example', label: null, cookies: 7 },
  { site: 'zebra-news.example', label: null, cookies: 3 },
];

const LISTING: ImportListing = {
  token: 3,
  sourceName: 'Demo Browser',
  sites: SITES,
  cookies: 17,
  skipped: 0,
  validForSeconds: 600,
};

const CHROMIUM: ImportSource = {
  id: 'demo',
  name: 'Demo Browser',
  kind: 'chromium',
  debuggingAddress: 'demo://inspect/#remote-debugging',
};
const FIREFOX: ImportSource = { id: 'firefox-0a1b2c3d4e5f6071', name: 'Firefox', kind: 'firefox', debuggingAddress: null };

describe('the site selection', () => {
  it('starts with every site selected', () => {
    const selection = allSites(SITES);
    expect(selection.size).toBe(SITES.length);
    expect(chosenSites(SITES, selection)).toEqual(SITES.map((entry) => entry.site));
  });

  it('switches one site without touching the set it was given', () => {
    const before = allSites(SITES);
    const without = toggleSite(before, 'postbox.example');
    expect(without.has('postbox.example')).toBe(false);
    expect(before.has('postbox.example')).toBe(true);
    expect(toggleSite(without, 'postbox.example').has('postbox.example')).toBe(true);
  });

  it('sends the chosen sites in list order and never a name that is not in the list', () => {
    const selection = new Set(['zebra-news.example', 'harbor-bank.example', 'not-in-the-list.example']);
    expect(chosenSites(SITES, selection)).toEqual(['harbor-bank.example', 'zebra-news.example']);
    expect(chosenSites(SITES, new Set())).toEqual([]);
  });

  it('filters by site name and by label', () => {
    expect(filterSites(SITES, '  MAPLE ').map((entry) => entry.site)).toEqual(['maple-forum.example']);
    expect(filterSites(SITES, 'banking').map((entry) => entry.site)).toEqual(['harbor-bank.example']);
    expect(filterSites(SITES, 'sign-in').map((entry) => entry.site)).toEqual(['one-login.example']);
    expect(filterSites(SITES, '')).toEqual(SITES);
    expect(filterSites(SITES, 'nothing-like-this')).toEqual([]);
  });

  it('selects all or none of the rows on screen only', () => {
    const shown = filterSites(SITES, 'example').slice(0, 2);
    const none = selectShown(allSites(SITES), shown, false);
    expect(chosenSites(SITES, none)).toEqual(['one-login.example', 'maple-forum.example', 'zebra-news.example']);
    const back = selectShown(new Set<string>(), shown, true);
    expect(chosenSites(SITES, back)).toEqual(['harbor-bank.example', 'postbox.example']);
  });

  it('says how many are selected', () => {
    expect(selectionText(2, 5)).toBe('2 of 5 sites selected');
    expect(selectionText(1, 1)).toBe('1 of 1 site selected');
  });
});

describe('what the dialog says', () => {
  it('names each label', () => {
    expect(siteLabelText('banking')).toBe('Banking');
    expect(siteLabelText('email')).toBe('Email');
    expect(siteLabelText('signIn')).toBe('Sign-in service');
  });

  it('tells the person to use the debugging switch themselves for a Chromium browser', () => {
    const steps = sourceSteps(CHROMIUM);
    expect(steps).toHaveLength(4);
    expect(steps[0]).toContain('demo://inspect/#remote-debugging');
    expect(steps[0]).toContain('Allow remote debugging');
    expect(steps[0]).toContain('Iris does not turn it on');
    expect(steps[1]).toContain('all cookies before you choose sites');
    expect(steps[1]).toContain('without another prompt');
    expect(steps[2]).toContain('Choose Allow');
    expect(steps[2]).toContain('connects once');
    expect(steps[3]).toContain('switch the setting off again');
  });

  it('has no debugging step for Firefox', () => {
    const steps = sourceSteps(FIREFOX).join(' ');
    expect(steps).toContain('nothing to switch on');
    expect(steps).not.toContain('remote debugging');
  });

  it('says what it waits for', () => {
    expect(waitingText(CHROMIUM)).toContain('Choose Allow if the browser asks');
    expect(waitingText(FIREFOX)).toBe('Reading the cookie file of Firefox…');
  });

  it('says what was read and that nothing was copied yet', () => {
    expect(listingText(LISTING)).toBe(
      '17 cookies of 5 sites were read from Demo Browser. Nothing has been copied yet.',
    );
    expect(listingText({ ...LISTING, cookies: 1, sites: SITES.slice(0, 1) })).toBe(
      '1 cookie of 1 site was read from Demo Browser. Nothing has been copied yet.',
    );
  });

  it('mentions cookies that were left out of the list', () => {
    expect(listingNotes(LISTING)).toEqual([]);
    const notes = listingNotes({ ...LISTING, skipped: 3 });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('3 cookies were left out');
  });

  it('reads a rejected command in any shape', () => {
    expect(importFailure({ kind: 'declined', message: 'Refused.' }, 'x')).toEqual({
      kind: 'declined',
      message: 'Refused.',
    });
    expect(importFailure('Plain text.', 'x')).toEqual({ kind: 'error', message: 'Plain text.' });
    expect(importFailure({ message: '  ' }, 'Fallback.')).toEqual({ kind: 'error', message: 'Fallback.' });
    expect(importFailure(undefined, 'Fallback.')).toEqual({ kind: 'error', message: 'Fallback.' });
  });
});

describe('the result', () => {
  const summary = {
    sites: [
      { site: 'maple-forum.example', cookies: 7, failed: 0, skipped: 0 },
      { site: 'harbor-bank.example', cookies: 3, failed: 1, skipped: 0 },
    ],
    cookies: 10,
    failed: 1,
    sessionCookies: 2,
    expired: 0,
    needsOpenTab: 0,
  };

  it('says which sites were copied, not that they are signed in', () => {
    expect(summaryHeadline(summary)).toBe('10 cookies of 2 sites were copied into the Browser tab.');
    const notes = summaryNotes(summary);
    expect(notes[0]).toContain('Copied does not always mean signed in');
    expect(notes[0]).toContain('tie a sign-in to the browser it was made in');
    expect([summaryHeadline(summary), ...notes].join(' ')).not.toMatch(/you are (now )?signed in/i);
  });

  it('counts per site and mentions what the Browser tab did not accept', () => {
    expect(siteResultText(summary.sites[0])).toBe('7 cookies copied');
    expect(siteResultText(summary.sites[1])).toBe('3 cookies copied, 1 not accepted');
    const notes = summaryNotes(summary);
    expect(notes.some((note) => note.includes('2 cookies last only until the Browser tab is closed'))).toBe(true);
    expect(notes.some((note) => note.includes('1 cookie was not accepted'))).toBe(true);
  });

  it('keeps the notes short when there is nothing special to say', () => {
    const plain = {
      sites: [{ site: 'maple-forum.example', cookies: 1, failed: 0, skipped: 0 }],
      cookies: 1,
      failed: 0,
      sessionCookies: 0,
      expired: 0,
      needsOpenTab: 0,
    };
    expect(summaryHeadline(plain)).toBe('1 cookie of 1 site was copied into the Browser tab.');
    expect(summaryNotes(plain)).toHaveLength(2);
  });

  it('says so when nothing was copied', () => {
    const none = {
      sites: [{ site: 'maple-forum.example', cookies: 0, failed: 2, skipped: 0 }],
      cookies: 0,
      failed: 2,
      sessionCookies: 0,
      expired: 0,
      needsOpenTab: 0,
    };
    expect(summaryHeadline(none)).toBe('No cookies were copied.');
  });

  it('does not count a site as copied when all its cookies were left out', () => {
    const held = {
      sites: [
        { site: 'maple-forum.example', cookies: 2, failed: 0, skipped: 1 },
        { site: 'zebra-news.example', cookies: 0, failed: 0, skipped: 2 },
      ],
      cookies: 2,
      failed: 0,
      sessionCookies: 0,
      expired: 1,
      needsOpenTab: 2,
    };
    expect(summaryHeadline(held)).toBe('2 cookies of 1 site were copied into the Browser tab.');
    expect(siteResultText(held.sites[0])).toBe('2 cookies copied, 1 left out');
    expect(siteResultText(held.sites[1])).toBe('Nothing copied, 2 left out');
    const notes = summaryNotes(held);
    expect(notes.some((note) => note.includes('2 cookies that last only until the browser closes were left out'))).toBe(true);
    expect(notes.some((note) => note.includes('Open the Browser tab and import again'))).toBe(true);
    expect(notes.some((note) => note.includes('1 cookie had expired, or was about to, by the time of the import and was left out'))).toBe(true);
  });
});
