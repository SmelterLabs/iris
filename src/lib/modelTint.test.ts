import { describe, expect, it } from 'vitest';
import { LABS, type LabId } from './modelDisplay';
import {
  FALLBACK_TINT,
  MODEL_TINT_IDS,
  labTint,
  modelTint,
  modelTintStyle,
  type ModelTintId,
} from './modelTint';

const PARTS = ['bg', 'edge', 'ink', 'halo', 'glow', 'mark'];

async function readTheme(): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
    readFileSync: (path: URL, encoding: 'utf8') => string;
  };
  return fs.readFileSync(new URL('../theme/dusk.css', import.meta.url), 'utf8');
}

describe('modelTint', () => {
  it('tints the known families by the lab that made the model', () => {
    const rows: Array<[string, ModelTintId]> = [
      ['gemini-4-neon', 'gemini'],
      ['gemini-3.5-flash-lite', 'gemini'],
      ['gemma-4-27b-it', 'gemini'],
      ['claude-opus-5-5', 'claude'],
      ['claude-fable-5-2[1m]', 'claude'],
      ['gpt-6.2-sol', 'openai'],
      ['o4-mini', 'openai'],
      ['codex-mini-latest', 'openai'],
      ['grok-4.7', 'grok'],
    ];
    for (const [id, tint] of rows) expect([id, modelTint(id).id]).toEqual([id, tint]);
  });

  it('keeps the tint of a model that a router or a cloud offers', () => {
    const rows: Array<[string, string, ModelTintId]> = [
      ['google/gemini-4-neon', 'openrouter', 'gemini'],
      ['us.anthropic.claude-sonnet-5-5-v1:0', 'bedrock', 'claude'],
      ['openai/gpt-6.2-sol', 'ai-gateway', 'openai'],
      ['x-ai/grok-4.7', 'openrouter', 'grok'],
    ];
    for (const [id, provider, tint] of rows) {
      expect([id, modelTint(id, { provider }).id]).toEqual([id, tint]);
    }
    // An id that names no lab takes the lab of a provider that serves only its own models.
    expect(modelTint('fable-preview', { provider: 'anthropic' }).id).toBe('claude');
    expect(modelTint('fable-preview', { provider: 'openrouter' }).id).toBe(FALLBACK_TINT);
  });

  it('falls back to the Iris accent for every other model', () => {
    for (const id of ['deepseek-v4-pro', 'mistral-large-2512', 'big-pickle', '', '   ']) {
      expect([id, modelTint(id).id]).toEqual([id, 'accent']);
    }
    expect(modelTint(null).id).toBe('accent');
    expect(modelTint(undefined).id).toBe('accent');
    expect(labTint(null).id).toBe('accent');
    // Every lab resolves to a tint that exists.
    for (const lab of Object.keys(LABS) as LabId[]) {
      expect([lab, MODEL_TINT_IDS.includes(labTint(lab).id)]).toEqual([lab, true]);
    }
    expect(labTint('google').id).toBe('gemini');
    expect(labTint('anthropic').id).toBe('claude');
    expect(labTint('openai').id).toBe('openai');
    expect(labTint('xai').id).toBe('grok');
  });

  it('describes a tint as references to theme tokens, never as colours of its own', () => {
    expect(modelTint('gemini-4-neon')).toEqual({
      id: 'gemini',
      background: 'var(--model-tint-gemini-bg)',
      edge: 'var(--model-tint-gemini-edge)',
      ink: 'var(--model-tint-gemini-ink)',
      halo: 'var(--model-tint-gemini-halo)',
      glow: 'var(--model-tint-gemini-glow)',
      mark: 'var(--model-tint-gemini-mark)',
    });
    for (const id of MODEL_TINT_IDS) {
      const tint = labTint(
        ({ gemini: 'google', claude: 'anthropic', openai: 'openai', grok: 'xai', accent: null } as const)[id],
      );
      expect(tint.id).toBe(id);
      for (const value of [tint.background, tint.edge, tint.ink, tint.halo, tint.glow, tint.mark]) {
        expect(value).toMatch(new RegExp(`^var\\(--model-tint-${id}-[a-z]+\\)$`));
      }
    }
    // The same model gives the same object, so it is safe as a keyed or derived value.
    expect(modelTint('claude-opus-5-5')).toBe(modelTint('anthropic/claude-opus-5.5'));
  });

  it('writes a tint as the custom properties a tinted surface reads', () => {
    expect(modelTintStyle(modelTint('claude-opus-5-5'))).toBe(
      '--model-tint-bg:var(--model-tint-claude-bg);' +
        '--model-tint-edge:var(--model-tint-claude-edge);' +
        '--model-tint-ink:var(--model-tint-claude-ink);' +
        '--model-tint-halo:var(--model-tint-claude-halo);' +
        '--model-tint-glow:var(--model-tint-claude-glow);' +
        '--model-tint-mark:var(--model-tint-claude-mark)',
    );
  });

  it('finds every token of every tint in the theme, as a translucent wash and edge', async () => {
    const theme = await readTheme();
    const token = (name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(theme)?.[1].trim();
    for (const id of MODEL_TINT_IDS) {
      for (const part of PARTS) {
        const name = `--model-tint-${id}-${part}`;
        expect([name, Boolean(token(name))]).toEqual([name, true]);
      }
      for (const part of ['bg', 'edge']) {
        const alpha = Number(/\/ ([\d.]+)\)$/.exec(token(`--model-tint-${id}-${part}`) ?? '')?.[1]);
        expect([id, part, alpha > 0 && alpha <= 0.4]).toEqual([id, part, true]);
      }
    }
    expect(token('--model-halo-spark')).toBeTruthy();
    expect(token('--model-logo-shadow')).toBeTruthy();
  });
});
