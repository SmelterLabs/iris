import { describe, expect, it } from 'vitest';
import manifestRaw from '../../public/manifest.webmanifest?raw';
import { publicAssetUrl } from './publicAsset';

describe('publicAssetUrl and subpath manifest', () => {
  it('joins public asset paths against root, subpath, and relative bases', () => {
    expect(publicAssetUrl('iris-icon.png', '/')).toBe('/iris-icon.png');
    expect(publicAssetUrl('/iris-icon.png', '/')).toBe('/iris-icon.png');
    expect(publicAssetUrl('iris-icon.png', '/iris/')).toBe('/iris/iris-icon.png');
    expect(publicAssetUrl('/iris-icon.png', '/iris')).toBe('/iris/iris-icon.png');
    expect(publicAssetUrl('sw.js', './')).toBe('./sw.js');
    expect(publicAssetUrl('icons/icon-192.png', '/iris/')).toBe('/iris/icons/icon-192.png');
  });

  it('uses subpath-safe relative URLs in manifest.webmanifest', () => {
    const manifest = JSON.parse(manifestRaw) as {
      start_url: string;
      scope: string;
      icons: Array<{ src: string }>;
    };
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith('/')).toBe(false);
    }

    // Resolving against both root and a subpath lands on the matching icon URLs.
    expect(new URL(manifest.start_url, 'https://example.test/manifest.webmanifest').pathname).toBe('/');
    expect(new URL(manifest.icons[0].src, 'https://example.test/manifest.webmanifest').pathname).toBe(
      '/icons/icon-192.png',
    );
    expect(new URL(manifest.start_url, 'https://example.test/iris/manifest.webmanifest').pathname).toBe('/iris/');
    expect(new URL(manifest.icons[0].src, 'https://example.test/iris/manifest.webmanifest').pathname).toBe(
      '/iris/icons/icon-192.png',
    );
  });
});
