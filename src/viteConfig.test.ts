import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConfig } from 'vite';

// The config is read as Vite reads it; no server is started.
describe('vite.config.ts', () => {
  afterEach(() => vi.unstubAllEnvs());

  const headers = async (target: string) => {
    vi.stubEnv('VITE_IRIS_API_TARGET', target);
    vi.stubEnv('IRIS_API_TARGET', '');
    const { server, preview } = await resolveConfig({}, 'serve');
    return [server.headers, preview.headers];
  };

  it('forbids framing the interface when it serves a live server', async () => {
    for (const sent of await headers('http://127.0.0.1:8765')) {
      expect(sent).toMatchObject({
        'Content-Security-Policy': "frame-ancestors 'none'",
        'X-Frame-Options': 'DENY',
      });
    }
  });

  it('leaves Preview mode, which has only sample data, free to be embedded', async () => {
    for (const sent of await headers('')) {
      expect(sent).not.toHaveProperty('Content-Security-Policy');
      expect(sent).not.toHaveProperty('X-Frame-Options');
    }
  });
});
