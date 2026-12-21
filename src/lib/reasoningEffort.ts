/**
 * Reasoning effort: the levels that exist, the levels each model offers and the level in
 * effect for a model. Plain TypeScript, no Svelte or DOM dependency.
 *
 * A level always belongs to a model. Which levels a model offers is answered in one place,
 * `effortLevelsFor`: the gateway's own answer first, then what is known about the model's
 * family, then the full range. A level chosen on one model is fitted to the model it is used
 * with next (`effortInEffect`), so what is shown is what is sent.
 */

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Every level, weakest first. `none` turns reasoning off. The value is what the gateway receives. */
export const EFFORT_LADDER: readonly ReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** `label` for tight controls, `name` for tooltips and assistive technology. */
const EFFORT_TEXT: Record<ReasoningEffort, { label: string; name: string }> = {
  none: { label: 'Off', name: 'Off' },
  minimal: { label: 'Min', name: 'Minimal' },
  low: { label: 'Low', name: 'Low' },
  medium: { label: 'Med', name: 'Medium' },
  high: { label: 'High', name: 'High' },
  xhigh: { label: 'XHigh', name: 'Extra high' },
  max: { label: 'Max', name: 'Max' },
};

/** The level asked for while nothing else was chosen, fitted to the model like any other. */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium';

/** The level a stored or reported value names, or nothing when it names none. */
export function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const wanted = value.trim().toLowerCase();
  return EFFORT_LADDER.find((level) => level === wanted);
}

/** The level a value names, else the default level. */
export function resolveReasoningEffort(value: unknown): ReasoningEffort {
  return parseReasoningEffort(value) ?? DEFAULT_REASONING_EFFORT;
}

/* ------------------------------------------------------------------ levels of a model */

/** Where the levels of a model come from. `generic` means nothing is known about the model. */
export type EffortSource = 'gateway' | 'family' | 'generic';

export interface ModelEfforts {
  /** Weakest first. Empty when the model has no reasoning control at all. */
  levels: ReasoningEffort[];
  source: EffortSource;
}

/** What a gateway may say about one model in `capabilities` of `GET /api/model/options`. */
interface ModelCapabilities {
  reasoning?: unknown;
  reasoning_efforts?: unknown;
  can_disable_reasoning?: unknown;
}

/** The range offered while nothing is known: a level a model lacks is mapped down by the gateway. */
const GENERIC_LEVELS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Levels by model family, first match wins. `test` sees the bare id: lower case, without a
 * vendor path, a region or vendor dot prefix, a bracket suffix or a `:tag`, and with version
 * dots written as hyphens (`claude-opus-4-6`, `gpt-6-2-sol`, `grok-4-6`).
 *
 * The table follows what Hermes sends on the wire, and a rule that takes levels away names the
 * generations it was checked against. A newer member of a family therefore falls through to
 * the family's widest set, or to the full range, and is never capped by this table: the
 * gateway runs a level a model lacks at the nearest lower one.
 */
const FAMILY_LEVELS: ReadonlyArray<{ test: RegExp; levels: readonly ReasoningEffort[] }> = [
  // Claude before adaptive thinking: a thinking budget per level, and no thinking when off.
  {
    test: /^claude-(3|(opus|sonnet)-4-[015](-|$)|(opus|sonnet)-4(-20\d\d|$)|haiku-4-5)/,
    levels: ['none', 'low', 'medium', 'high', 'xhigh'],
  },
  // The first adaptive generation has no extra-high level.
  { test: /^claude-(opus|sonnet)-4-6/, levels: ['none', 'low', 'medium', 'high', 'max'] },
  // Families whose thinking cannot be turned off.
  {
    test: /^claude-(fable|mythos|(opus|sonnet)-5-[56])/,
    levels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  { test: /^claude-/, levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },

  // GPT generations whose thinking cannot be turned off.
  { test: /^gpt-(6-astra|6-2-|6-1-sol)/, levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  {
    test: /^gpt-(5-6|6-sol|6-luna|daybreak)/,
    levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  },
  // Generations that stop at extra high.
  {
    test: /^(gpt-[1-4]|gpt-5(-[0-5](-|$)|$|-(?!\d))|gpt-6-3-astra|gpt-6-1-terra|codex|chatgpt|o\d)/,
    levels: ['none', 'low', 'medium', 'high', 'xhigh'],
  },
  { test: /^gpt-/, levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },

  // Gemini 4 always thinks; its first two models stop at high.
  { test: /^gemini-4-(argon|carbon)/, levels: ['low', 'medium', 'high'] },
  { test: /^gemini-4-/, levels: ['low', 'medium', 'high', 'xhigh'] },
  // Gemini 2.5 takes a thinking budget Iris does not choose: thinking is on or off.
  { test: /^gemini-2-5-/, levels: ['none', 'medium'] },
  { test: /^gemini-3.*pro/, levels: ['low', 'high'] },
  { test: /^gemini-3/, levels: ['low', 'medium', 'high'] },

  { test: /^grok-4-6(-|$)/, levels: ['low', 'medium', 'high', 'xhigh'] },
  {
    test: /^grok-([1-3]|4(-(3|5|7|20)(-|$)|$|-(?!\d))|composer)/,
    levels: ['low', 'medium', 'high'],
  },

  { test: /^deepseek-/, levels: ['none', 'low', 'medium', 'high', 'max'] },

  { test: /^glm-5-3/, levels: ['low', 'medium', 'high', 'max'] },
  { test: /^glm-5-2/, levels: ['none', 'high', 'max'] },
  // GLM before 5.2 only switches thinking on or off.
  { test: /^glm-(4|5(-[01])?(v|$|-(?!\d)))/, levels: ['none', 'medium'] },

  { test: /(^|[^a-z0-9])k3([^a-z0-9]|$)/, levels: ['none', 'low', 'high', 'max'] },
  { test: /^kimi-k2/, levels: ['none', 'low', 'medium', 'high'] },

  { test: /^muse-/, levels: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
];

/** The id a family rule is tested against. */
function bareModelId(model: string): string {
  const id = model.trim().toLowerCase();
  return id
    .slice(id.lastIndexOf('/') + 1)
    .replace(/\[[^\]]*\]$/, '')
    .replace(/:.*$/, '')
    .replace(/^([a-z0-9-]+\.)+(?=[a-z])/, '')
    .replace(/(\d)\.(?=\d)/g, '$1-');
}

function inLadderOrder(levels: Iterable<ReasoningEffort>): ReasoningEffort[] {
  const wanted = new Set(levels);
  return EFFORT_LADDER.filter((level) => wanted.has(level));
}

/**
 * The levels a model offers.
 *
 * `capabilities` is the gateway's entry for this model, when it has one. It decides first:
 * `reasoning: false` means there is no control, and a `reasoning_efforts` list is used as
 * given. Otherwise the model's family decides, then the full range. `can_disable_reasoning`
 * adds or removes Off for a family or generic answer, never for the gateway's own list.
 */
export function effortLevelsFor(model: string, capabilities?: unknown): ModelEfforts {
  const caps: ModelCapabilities =
    capabilities && typeof capabilities === 'object' ? (capabilities as ModelCapabilities) : {};
  if (caps.reasoning === false) return { levels: [], source: 'gateway' };

  if (Array.isArray(caps.reasoning_efforts)) {
    const declared = caps.reasoning_efforts.flatMap((value) => parseReasoningEffort(value) ?? []);
    if (declared.length > 0) return { levels: inLadderOrder(declared), source: 'gateway' };
  }

  const bare = bareModelId(model);
  const family = FAMILY_LEVELS.find((rule) => rule.test.test(bare));
  const levels = new Set(family?.levels ?? GENERIC_LEVELS);
  if (caps.can_disable_reasoning === false) levels.delete('none');
  if (caps.can_disable_reasoning === true) levels.add('none');
  return { levels: inLadderOrder(levels), source: family ? 'family' : 'generic' };
}

/**
 * The level a model runs at when `wanted` is asked for: that level when the model offers it,
 * else the nearest weaker one, else the weakest it has. Off is only ever the answer when Off
 * was asked for and exists. Null when the model has no levels.
 */
export function effortInEffect(
  levels: readonly ReasoningEffort[],
  wanted: unknown,
): ReasoningEffort | null {
  const level = resolveReasoningEffort(wanted);
  if (levels.includes(level)) return level;
  const enabled = levels.filter((lvl) => lvl !== 'none');
  if (enabled.length === 0) return levels[0] ?? null;
  const rank = EFFORT_LADDER.indexOf(level);
  const weaker = enabled.filter((lvl) => EFFORT_LADDER.indexOf(lvl) < rank);
  return weaker[weaker.length - 1] ?? enabled[0];
}

/**
 * How a level reads among the levels of its model. A model that only switches reasoning on
 * or off has one level besides Off, which reads "On" whatever it is sent as.
 */
export function effortText(
  level: ReasoningEffort,
  levels: readonly ReasoningEffort[] = EFFORT_LADDER,
): { label: string; name: string } {
  const onOff = level !== 'none' && levels.filter((lvl) => lvl !== 'none').length === 1;
  return onOff ? { label: 'On', name: 'On' } : EFFORT_TEXT[level];
}
