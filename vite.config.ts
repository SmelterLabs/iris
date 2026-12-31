import { defineConfig, loadEnv } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { normalizeBasePath } from './src/lib/publicAsset.ts';

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ mode }) => {
  // Optional: send /api (commands and the /api/events stream) of the dev server to a running
  // iris-web, e.g. VITE_IRIS_API_TARGET=http://127.0.0.1:8765. Unset, the browser page finds
  // no API at this origin and runs in standalone Preview mode on sample data.
  const env = { ...loadEnv(mode, process.cwd(), ['VITE_BASE_PATH', 'VITE_IRIS_', 'IRIS_API_']), ...process.env };
  const apiTarget = (env.VITE_IRIS_API_TARGET || env.IRIS_API_TARGET || '').trim();
  const base = normalizeBasePath(env.VITE_BASE_PATH);

  return {
    base,
    plugins: [tailwindcss(), svelte()],
    // Component tests mount Svelte in jsdom, which needs Svelte's browser build.
    resolve: process.env.VITEST ? { conditions: ['browser'] } : undefined,
    test: { setupFiles: ['./src/testSetup.ts'] },
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: 'ws',
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        ignored: ['**/src-tauri/**'],
      },
      // `xfwd` passes on the address the page was opened at, which the server compares with
      // the page a command comes from.
      proxy: apiTarget ? { '/api': { target: apiTarget, changeOrigin: true, xfwd: true } } : undefined,
      // A page that can reach a real server must not be shown in a frame, as `forbid_framing`
      // in web_server.rs has it for the server's own pages. Preview mode has nothing to protect
      // and may be embedded. `vite preview` takes these over.
      headers: apiTarget
        ? { 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' }
        : undefined,
    },
    envPrefix: ['VITE_', 'TAURI_ENV_*'],
  };
});
