/**
 * The colour a model is tinted with: a subtle translucent wash for a pill or row, its
 * hairline edge, the text ink on it, and the ring and glow of the working halo.
 *
 * A tint belongs to the lab that made the model, so it follows the model through a router
 * or a cloud exactly like its logo does (`modelDisplay.ts`). A model whose lab has no tint
 * of its own, or whose maker is not known, takes the Iris accent.
 *
 * This module holds no colour. Every value is a reference to a theme token
 * (`--model-tint-<id>-<part>` in `src/theme/dusk.css`), so a theme decides the colours and
 * a tint is right on whichever theme is active. Tests in `modelTint.test.ts`.
 */
import { describeModel, type LabId, type ModelDisplayInfo } from './modelDisplay';

export type ModelTintId = 'gemini' | 'claude' | 'openai' | 'grok' | 'accent';

/** The tint of every model that has none of its own. */
export const FALLBACK_TINT: ModelTintId = 'accent';

/** Every tint a theme must define, the fallback last. */
export const MODEL_TINT_IDS: readonly ModelTintId[] = ['gemini', 'claude', 'openai', 'grok', 'accent'];

/** Lab to its tint. This is the one table to change; a lab that is absent takes the accent. */
const LAB_TINT: Partial<Record<LabId, ModelTintId>> = {
  google: 'gemini',
  anthropic: 'claude',
  openai: 'openai',
  xai: 'grok',
};

/** The parts of a tint, and the suffix of the theme token and CSS property of each. */
const PARTS = {
  background: 'bg',
  edge: 'edge',
  ink: 'ink',
  halo: 'halo',
  glow: 'glow',
  mark: 'mark',
} as const;

type TintPart = keyof typeof PARTS;

export interface ModelTint {
  id: ModelTintId;
  /** Translucent wash behind a pill or row. */
  background: string;
  /** Hairline around that wash. */
  edge: string;
  /** Text on the wash. */
  ink: string;
  /** The orbiting ring of the working halo, and a selected outline. */
  halo: string;
  /** The soft glow around a working logo. */
  glow: string;
  /** The colour of a logo that has no colour of its own; `currentColor` leaves it alone. */
  mark: string;
}

function buildTint(id: ModelTintId): ModelTint {
  const part = (name: TintPart) => `var(--model-tint-${id}-${PARTS[name]})`;
  return {
    id,
    background: part('background'),
    edge: part('edge'),
    ink: part('ink'),
    halo: part('halo'),
    glow: part('glow'),
    mark: part('mark'),
  };
}

const TINTS = Object.fromEntries(MODEL_TINT_IDS.map((id) => [id, buildTint(id)])) as Record<
  ModelTintId,
  ModelTint
>;

/** The tint of a lab; the accent when the lab has none or is not known. */
export function labTint(lab: LabId | null | undefined): ModelTint {
  return TINTS[(lab && LAB_TINT[lab]) || FALLBACK_TINT];
}

/**
 * The tint of a model id. The lab is worked out as for the model's logo, so `info.provider`
 * only matters for an id that names no lab itself. An empty or unknown id takes the accent.
 */
export function modelTint(model: string | null | undefined, info: ModelDisplayInfo = {}): ModelTint {
  const id = model?.trim();
  return labTint(id ? describeModel(id, info).lab : null);
}

/**
 * A tint as inline CSS custom properties, for the `style` of a pill, row or pane:
 * `--model-tint-bg`, `-edge`, `-ink`, `-halo`, `-glow` and `-mark`. Everything inside that
 * element, including a `ModelLogo`, then draws in the tint through those properties.
 */
export function modelTintStyle(tint: ModelTint): string {
  return (Object.keys(PARTS) as TintPart[])
    .map((name) => `--model-tint-${PARTS[name]}:${tint[name]}`)
    .join(';');
}
