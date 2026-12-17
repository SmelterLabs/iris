import { describe, expect, it } from 'vitest';
import { COMPACT_BELOW_HEIGHT, COMPACT_BELOW_WIDTH } from './compactViewport.svelte';

describe('compact viewport stylesheet contract', () => {
  it('declares the compact: variant with the rule the script uses', async () => {
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync(path: URL, encoding: 'utf8'): string;
    };
    const css = fs.readFileSync(new URL('../app.css', import.meta.url), 'utf8');
    expect(css.replace(/\s+/g, ' ')).toContain(
      `@custom-variant compact { @media (max-width: ${COMPACT_BELOW_WIDTH - 0.02}px), (max-height: ${COMPACT_BELOW_HEIGHT - 0.02}px) { @slot; } }`,
    );
  });
});
