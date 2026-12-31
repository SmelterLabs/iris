/**
 * Normalize `VITE_BASE_PATH` for Vite's `base` option:
 * - unset / empty / `'/'` -> `'/'` (default for desktop and root-mounted `iris-web`)
 * - `'.'` / `'./'` -> `'./'` (relative asset URLs)
 * - any subpath (e.g. `'/iris'`, `'iris'`, `'/iris/'`) -> `'/iris/'`
 */
export function normalizeBasePath(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '/') return '/';
  if (trimmed === '.' || trimmed === './') return './';
  const stripped = trimmed.replace(/^\/+|\/+$/g, '');
  return stripped ? `/${stripped}/` : '/';
}

/**
 * Resolve a static asset from `public/` against Vite's configured `BASE_URL` so
 * assets load cleanly both at `/` and when hosted under a subpath like `/iris/`.
 */
export function publicAssetUrl(
  path: string,
  base: string = import.meta.env.BASE_URL ?? '/',
): string {
  const trimmed = base.trim() || '/';
  const normalizedBase = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  const normalizedPath = path.replace(/^\/+/, '');
  return `${normalizedBase}${normalizedPath}`;
}
