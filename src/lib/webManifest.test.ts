import { describe, expect, it } from 'vitest';
import page from '../../index.html?raw';

describe('the web app manifest link', () => {
  // A browser fetches a manifest without cookies unless the link asks for credentials. A
  // server with device pairing answers only a request that carries the device's cookie, so
  // without this attribute a paired phone gets the pairing page instead of the manifest and
  // cannot install Iris as an app.
  it('asks the browser to send the paired device cookie', () => {
    const links = [...page.matchAll(/<link\b[^>]*\brel="manifest"[^>]*>/g)].map(([tag]) => tag);
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('href="/manifest.webmanifest"');
    expect(links[0]).toContain('crossorigin="use-credentials"');
  });
});
