/**
 * Build the static Preview demo bundle (e.g. for GitHub Pages under `/iris/`).
 * Respects caller overrides for `VITE_BASE_PATH` and `VITE_IRIS_FORCE_PREVIEW`.
 */
import { build } from 'vite';

process.env.VITE_BASE_PATH ??= '/iris/';
process.env.VITE_IRIS_FORCE_PREVIEW ??= '1';

await build();
