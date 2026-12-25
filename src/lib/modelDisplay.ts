/**
 * How a model is shown: which lab made it and what it is called.
 *
 * This module is the single place that turns a model id into something to read. The raw id
 * stays the value used for every request, setting, favorite and comparison; only what is
 * displayed comes from here. Components render the result through `ModelLabel.svelte` and
 * never format a model id themselves.
 *
 * Plain TypeScript with no Svelte or DOM dependency; tests in `modelDisplay.test.ts`.
 */
import type { BrandIconId, IconId } from './labIcons';

export type LabId =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'xai'
  | 'meta'
  | 'mistral'
  | 'deepseek'
  | 'qwen'
  | 'moonshot'
  | 'zhipu'
  | 'cohere'
  | 'amazon'
  | 'microsoft'
  | 'nvidia'
  | 'perplexity'
  | 'minimax'
  | 'xiaomi'
  | 'tencent'
  | 'stepfun'
  | 'upstage'
  | 'sakana'
  | 'nous';

/** Lab id to the name read out by assistive technology. It is never shown as visible text. */
export const LABS: Record<LabId, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  xai: 'xAI',
  meta: 'Meta',
  mistral: 'Mistral AI',
  deepseek: 'DeepSeek',
  qwen: 'Alibaba Qwen',
  moonshot: 'Moonshot AI',
  zhipu: 'Z.ai',
  cohere: 'Cohere',
  amazon: 'Amazon',
  microsoft: 'Microsoft',
  nvidia: 'NVIDIA',
  perplexity: 'Perplexity',
  minimax: 'MiniMax',
  xiaomi: 'Xiaomi',
  tencent: 'Tencent',
  stepfun: 'StepFun',
  upstage: 'Upstage',
  sakana: 'Sakana AI',
  nous: 'Nous Research',
};

/** Leading word of a model id (letters only) to the lab that publishes that family. */
const FAMILY_LAB: Record<string, LabId> = {
  claude: 'anthropic',
  gpt: 'openai',
  chatgpt: 'openai',
  codex: 'openai',
  gemini: 'google',
  gemma: 'google',
  grok: 'xai',
  llama: 'meta',
  muse: 'meta',
  mistral: 'mistral',
  mixtral: 'mistral',
  codestral: 'mistral',
  devstral: 'mistral',
  magistral: 'mistral',
  ministral: 'mistral',
  pixtral: 'mistral',
  deepseek: 'deepseek',
  qwen: 'qwen',
  qwq: 'qwen',
  kimi: 'moonshot',
  moonshot: 'moonshot',
  glm: 'zhipu',
  command: 'cohere',
  aya: 'cohere',
  nova: 'amazon',
  titan: 'amazon',
  ergo: 'amazon',
  phi: 'microsoft',
  nemotron: 'nvidia',
  sonar: 'perplexity',
  minimax: 'minimax',
  abab: 'minimax',
  mimo: 'xiaomi',
  hy: 'tencent',
  hunyuan: 'tencent',
  step: 'stepfun',
  solar: 'upstage',
  fugu: 'sakana',
  hermes: 'nous',
};

/** Vendor segment of an id (`vendor/model`, `vendor:model`, `region.vendor.model`) to its lab. */
const VENDOR_LAB: Record<string, LabId> = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  'x-ai': 'xai',
  xai: 'xai',
  meta: 'meta',
  'meta-llama': 'meta',
  mistral: 'mistral',
  mistralai: 'mistral',
  deepseek: 'deepseek',
  'deepseek-ai': 'deepseek',
  qwen: 'qwen',
  alibaba: 'qwen',
  moonshot: 'moonshot',
  moonshotai: 'moonshot',
  'z-ai': 'zhipu',
  zai: 'zhipu',
  'zai-org': 'zhipu',
  zhipu: 'zhipu',
  zhipuai: 'zhipu',
  cohere: 'cohere',
  amazon: 'amazon',
  microsoft: 'microsoft',
  nvidia: 'nvidia',
  perplexity: 'perplexity',
  minimax: 'minimax',
  minimaxai: 'minimax',
  xiaomi: 'xiaomi',
  tencent: 'tencent',
  stepfun: 'stepfun',
  'stepfun-ai': 'stepfun',
  upstage: 'upstage',
  sakana: 'sakana',
  nousresearch: 'nous',
};

/**
 * Which logo a model gets. This is the one table to change.
 *
 * `family` is looked up first, by the leading word of the model id, and holds the families
 * that have a product logo of their own. `lab` is the logo of every other model of a lab.
 * The provider a model is offered through is never consulted, so a model bought through a
 * router or a cloud still shows its own logo.
 */
export const MODEL_ICONS: {
  family: Record<string, BrandIconId>;
  lab: Record<LabId, BrandIconId>;
} = {
  family: {
    claude: 'claude',
    gemini: 'gemini',
    gemma: 'gemma',
    grok: 'grok',
    kimi: 'kimi',
    nova: 'nova',
    hy: 'hunyuan',
    hunyuan: 'hunyuan',
  },
  lab: {
    // Claude is what Anthropic's models are known as; the lab's own mark is not used.
    anthropic: 'claude',
    openai: 'openai',
    google: 'google',
    xai: 'grok',
    meta: 'meta',
    mistral: 'mistral',
    deepseek: 'deepseek',
    qwen: 'qwen',
    moonshot: 'moonshot',
    zhipu: 'zai',
    cohere: 'cohere',
    amazon: 'aws',
    microsoft: 'microsoft',
    nvidia: 'nvidia',
    perplexity: 'perplexity',
    minimax: 'minimax',
    xiaomi: 'xiaomimimo',
    tencent: 'tencent',
    stepfun: 'stepfun',
    upstage: 'upstage',
    sakana: 'sakana',
    nous: 'nousresearch',
  },
};

/** Words in front of `provider:model` that route a request and say nothing about the lab. */
const ROUTING_PREFIXES = new Set([
  'openrouter',
  'bedrock',
  'vertex',
  'vertex_ai',
  'azure',
  'github',
  'copilot',
  'ollama',
  'groq',
  'together',
  'fireworks',
  'huggingface',
  'litellm',
  'custom',
  'nous',
]);

/** Company names that are not part of a model's name when an id starts with them. */
const COMPANY_TOKENS = new Set([
  'anthropic',
  'openai',
  'google',
  'amazon',
  'meta',
  'microsoft',
  'nvidia',
  'xai',
]);

const BEDROCK_RE =
  /^(?:(us|eu|apac|global|us-gov|jp|au|ca)\.)?(anthropic|amazon|meta|mistral|cohere|deepseek|openai|qwen|nvidia|google|minimax|moonshot|zai|xai|ai21|writer|stability)\.(.+)$/i;

/** Exact casing for brand names and acronyms. Every other word is simply capitalised. */
const WORDS: Record<string, string> = {
  gpt: 'GPT',
  chatgpt: 'ChatGPT',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  qwq: 'QwQ',
  grok: 'Grok',
  kimi: 'Kimi',
  llama: 'Llama',
  minimax: 'MiniMax',
  mimo: 'MiMo',
  flashx: 'FlashX',
  oss: 'OSS',
  vl: 'VL',
  ai: 'AI',
  api: 'API',
  tts: 'TTS',
  ocr: 'OCR',
  hd: 'HD',
  xl: 'XL',
  xs: 'XS',
  us: 'US',
  eu: 'EU',
  fp8: 'FP8',
  fp16: 'FP16',
};

const SPLIT_VARIANT_RE =
  /^(pro|mini|max|plus|flash|ultra|lite|nano|turbo|large|small|medium)(\d+(?:\.\d+)?)$/;

/** Families whose official name joins the family and the version with a hyphen. */
function joinsWithHyphen(first: string, second: string): boolean {
  if (first === 'GPT' || first === 'ChatGPT' || first === 'GLM' || first === 'Phi') {
    return /^\d/.test(second);
  }
  return first === 'DeepSeek' && /^[VR]\d/.test(second);
}

/**
 * Official names the rules above cannot produce, keyed by the id without routing prefix,
 * date stamp or tags. Keep this short: an entry belongs here only when the rules get a real
 * model wrong.
 */
const NAME_OVERRIDES: Record<string, string> = {
  'gpt-oss-120b': 'gpt-oss-120b',
  'gpt-oss-20b': 'gpt-oss-20b',
  'command-r': 'Command R',
  'command-r-plus': 'Command R+',
  'command-a': 'Command A',
};

export interface ModelDisplayInfo {
  /** Provider slug the model is offered through, when the caller knows it. */
  provider?: string | null;
  /** A name the gateway or provider supplies for the model; preferred when it is usable. */
  displayName?: string | null;
}

export interface ModelDisplay {
  /** The raw id, exactly as given. */
  id: string;
  /** null when the maker is not known; the neutral icon is shown then. */
  lab: LabId | null;
  labName: string | null;
  /** Icon to draw: the logo of the model's family, else of its lab, else `generic`. */
  icon: IconId;
  /** The readable name, without any disambiguator. */
  name: string;
  /** Date stamp or `latest` that was dropped from the name, formatted for display. */
  stamp: string | null;
  /** Routing or vendor prefix that was dropped from the name (`openrouter/anthropic`, `us`). */
  via: string | null;
}

interface ParsedId {
  vendors: string[];
  region: string | null;
  tokens: string[];
  /** Context window and tag suffixes, shown after the name (`[1m]`, `:free`). */
  extras: string[];
  stamp: string | null;
}

function isoDate(year: string, month: string, day: string): string {
  return `${year}-${month}-${day}`;
}

/** A single token that is a date or build stamp, formatted; null when it is not one. */
function stampOf(token: string): string | null {
  if (token === 'latest') return 'latest';
  let m = /^(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(token);
  if (m) return isoDate(m[1], m[2], m[3]);
  m = /^(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(token);
  if (m) return isoDate(m[1], m[2], m[3]);
  m = /^(2[3-9])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(token);
  if (m) return isoDate(`20${m[1]}`, m[2], m[3]);
  m = /^(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(token);
  if (m) return `${m[1]}-${m[2]}`;
  m = /^(2[3-9])(0[1-9]|1[0-2])$/.exec(token);
  if (m) return `20${m[1]}-${m[2]}`;
  return null;
}

/** Remove date stamps (never the first token); the first one found is reported. */
function takeStamps(tokens: string[]): { tokens: string[]; stamp: string | null } {
  const kept: string[] = [];
  let stamp: string | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (i === 0) {
      kept.push(t);
      continue;
    }
    // A date written as three tokens: 2025-01-31.
    if (
      /^20\d{2}$/.test(t) &&
      /^(0[1-9]|1[0-2])$/.test(tokens[i + 1] ?? '') &&
      /^(0[1-9]|[12]\d|3[01])$/.test(tokens[i + 2] ?? '')
    ) {
      stamp ??= isoDate(t, tokens[i + 1], tokens[i + 2]);
      i += 2;
      continue;
    }
    const single = stampOf(t);
    if (single) {
      stamp ??= single;
      continue;
    }
    kept.push(t);
  }
  return { tokens: kept, stamp };
}

/** Longest model id that is taken apart; the patterns below are slow on longer ones. */
const MAX_MODEL_ID_CHARS = 512;

function parseModelId(id: string): ParsedId {
  const extras: string[] = [];
  let stamp: string | null = null;
  const noteSuffix = (suffix: string) => {
    const value = suffix.trim();
    if (!value) return;
    const asStamp = stampOf(value.toLowerCase());
    if (asStamp) stamp ??= asStamp;
    else extras.push(value);
  };

  let rest = id.slice(0, MAX_MODEL_ID_CHARS).trim().replace(/\[([^\]]*)\]/g, (_match, inner: string) => {
    if (inner.trim()) extras.push(inner.trim());
    return '';
  });

  const at = rest.lastIndexOf('@');
  if (at > 0) {
    noteSuffix(rest.slice(at + 1));
    rest = rest.slice(0, at);
  }
  // Bedrock revision suffix: `...-v1:0`.
  rest = rest.replace(/-v\d+:\d+$/i, '');

  const vendors: string[] = [];
  // `provider:model`, possibly more than once.
  for (;;) {
    const colon = rest.indexOf(':');
    if (colon <= 0 || colon === rest.length - 1) break;
    const left = rest.slice(0, colon).toLowerCase();
    if (!ROUTING_PREFIXES.has(left) && !(left in VENDOR_LAB)) break;
    vendors.push(left);
    rest = rest.slice(colon + 1);
  }
  // `model:tag`.
  const tagAt = rest.lastIndexOf(':');
  if (tagAt > 0 && tagAt > rest.lastIndexOf('/')) {
    noteSuffix(rest.slice(tagAt + 1));
    rest = rest.slice(0, tagAt);
  }

  const segments = rest.split('/').filter(Boolean);
  let model = segments.pop() ?? '';
  for (const segment of segments) {
    const vendor = segment.toLowerCase();
    if (vendor !== 'models' && vendor !== 'accounts') vendors.push(vendor);
  }

  let region: string | null = null;
  const bedrock = BEDROCK_RE.exec(model);
  if (bedrock) {
    region = bedrock[1]?.toLowerCase() ?? null;
    vendors.push(bedrock[2].toLowerCase());
    model = bedrock[3];
  }

  const split = takeStamps(
    model
      .toLowerCase()
      .split(/[-_\s]+/)
      .filter(Boolean),
  );
  const tokens = split.tokens;
  stamp ??= split.stamp;
  if (tokens.length > 1 && COMPANY_TOKENS.has(tokens[0])) {
    vendors.push(tokens.shift() as string);
  }
  return { vendors, region, tokens, extras, stamp };
}

/** The leading word of a model id, letters only: the key of the family tables. */
function familyWord(token: string | undefined): string | null {
  return token ? (/^[a-z]+/.exec(token)?.[0] ?? null) : null;
}

function familyLab(token: string | undefined): LabId | null {
  if (!token) return null;
  if (/^o[1-9]\d?$/.test(token)) return 'openai';
  const word = familyWord(token);
  return word ? (FAMILY_LAB[word] ?? null) : null;
}

/**
 * The logo of a model: its family's when the family has one, else its lab's. A family logo
 * is only used for the lab that publishes the family, so another lab's model that merely
 * starts with the same word keeps its own lab's logo.
 */
function modelIcon(token: string | undefined, lab: LabId | null): IconId {
  if (!lab) return 'generic';
  const word = familyWord(token);
  if (word && FAMILY_LAB[word] === lab) {
    const icon = MODEL_ICONS.family[word];
    if (icon) return icon;
  }
  return MODEL_ICONS.lab[lab];
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** `4`, `5` to `4.5`: two short digit groups in a row are one version number. */
function joinVersions(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (/^\d{1,2}$/.test(t) && next !== undefined && /^\d{1,2}$/.test(next)) {
      out.push(`${t}.${next}`);
      i += 1;
    } else {
      out.push(t);
    }
  }
  return out;
}

function formatToken(token: string): string {
  const known = WORDS[token];
  if (known) return known;
  // Versions and plain numbers stay as written.
  if (/^\d+(\.\d+)*$/.test(token)) return token;
  // GPT-4o: the letter is part of the official name and stays lower case.
  if (/^\d+(\.\d+)?o$/.test(token)) return token;
  // Sizes and context windows: 120b, 900k, 1m; and version letters: 4.5v.
  if (/^\d+(\.\d+)?[a-z]$/.test(token)) return token.toUpperCase();
  // One letter and a number: K3.1, M3, V4, R1, A12B.
  if (/^[a-z]\d+(\.\d+)?[a-z]?$/.test(token)) return token.toUpperCase();
  const variant = SPLIT_VARIANT_RE.exec(token);
  if (variant) return `${capitalise(variant[1])} ${variant[2]}`;
  // A family written together with its version: qwen3.8, llama3.2, gpt4o, hy3.
  const fused = /^([a-z]+)(\d.*)$/.exec(token);
  if (fused) {
    const family = WORDS[fused[1]] ?? capitalise(fused[1]);
    if (fused[1] === 'gpt' || fused[1] === 'chatgpt' || fused[1] === 'glm') {
      return `${family}-${formatToken(fused[2])}`;
    }
    if (fused[1] === 'llama') return `${family} ${fused[2]}`;
    return `${family}${fused[2]}`;
  }
  return capitalise(token);
}

function formatTokens(tokens: string[], lab: LabId | null): string[] {
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const next = tokens[i + 1];
    // o-series: o3, o4-mini keep their official lower-case, hyphenated form.
    if (i === 0 && /^o[1-9]\d?$/.test(t)) {
      if (next === 'mini' || next === 'pro' || next === 'preview') {
        parts.push(`${t}-${next}`);
        i += 1;
      } else {
        parts.push(t);
      }
      continue;
    }
    if (t === 'non' && next) {
      parts.push(`Non-${formatToken(next)}`);
      i += 1;
      continue;
    }
    if (t === 'multi' && next === 'agent') {
      parts.push('Multi-Agent');
      i += 1;
      continue;
    }
    if (lab === 'google' && t === 'flash' && next === 'lite') {
      parts.push('Flash-Lite');
      i += 1;
      continue;
    }
    parts.push(formatToken(t));
  }
  if (parts.length > 1 && joinsWithHyphen(parts[0], parts[1])) {
    parts.splice(0, 2, `${parts[0]}-${parts[1]}`);
  }
  return parts;
}

/** Whether a name supplied by the gateway is fit to show as is. */
function usableSuppliedName(name: string, id: string): boolean {
  if (!name || name.length > 48) return false;
  if (name.toLowerCase() === id.toLowerCase()) return false;
  return !/[/\\[\]@]|\s{2,}/.test(name) && /\s|[A-Z]/.test(name);
}

function cleanSuppliedName(name: string, lab: LabId | null): string {
  let out = name.trim();
  // "Lab: Model" as some catalogues write it.
  const colon = out.indexOf(': ');
  if (colon > 0 && colon < 24) out = out.slice(colon + 2).trim();
  if (lab === 'anthropic') out = out.replace(/^claude\s+/i, '');
  return out;
}

const cache = new Map<string, ModelDisplay>();
const reportedUnknown = new Set<string>();

function reportUnknown(id: string): void {
  if (!import.meta.env?.DEV || import.meta.env.MODE === 'test') return;
  if (reportedUnknown.has(id)) return;
  reportedUnknown.add(id);
  console.debug(
    `[modelDisplay] no lab known for model id "${id}"; showing the neutral icon. ` +
      'Extend FAMILY_LAB or VENDOR_LAB in src/lib/modelDisplay.ts if it has one.',
  );
}

/**
 * The lab, icon and readable name of a model id.
 *
 * The lab comes from the vendor segment of the id when it names a lab, then from the model
 * family, then from a provider that only serves its own models. A name supplied in `info`
 * wins over the derived one when it is usable.
 */
export function describeModel(id: string, info: ModelDisplayInfo = {}): ModelDisplay {
  const provider = info.provider ?? '';
  const supplied = info.displayName?.trim() ?? '';
  const key = `${id}\u0000${provider}\u0000${supplied}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const parsed = parseModelId(id);
  let lab: LabId | null = null;
  for (let i = parsed.vendors.length - 1; i >= 0 && !lab; i -= 1) {
    lab = VENDOR_LAB[parsed.vendors[i]] ?? null;
  }
  lab ??= familyLab(parsed.tokens[0]);
  lab ??= provider ? firstPartyLab(provider) : null;

  let name: string;
  if (supplied && usableSuppliedName(supplied, id)) {
    name = cleanSuppliedName(supplied, lab);
  } else {
    let tokens = parsed.tokens;
    const override = NAME_OVERRIDES[tokens.join('-')];
    let parts: string[];
    if (override) {
      parts = [override];
    } else {
      const isClaude = tokens[0] === 'claude' && tokens.length > 1;
      if (isClaude) tokens = tokens.slice(1);
      tokens = joinVersions(tokens);
      // Older ids put the version first (claude-3-5-haiku); the tier leads in every name.
      if (isClaude && /^\d/.test(tokens[0]) && /^[a-z]+$/.test(tokens[1] ?? '')) {
        tokens = [tokens[1], tokens[0], ...tokens.slice(2)];
      }
      parts = formatTokens(tokens, lab);
    }
    for (const extra of parsed.extras) {
      parts.push(
        ...extra
          .toLowerCase()
          .split(/[-_\s]+/)
          .filter(Boolean)
          .map(formatToken),
      );
    }
    name = parts.join(' ').trim() || id.trim();
  }

  const viaParts = [...parsed.vendors, ...(parsed.region ? [parsed.region] : [])];
  const display: ModelDisplay = {
    id,
    lab,
    labName: lab ? LABS[lab] : null,
    icon: modelIcon(parsed.tokens[0], lab),
    name,
    stamp: parsed.stamp,
    via: viaParts.length > 0 ? viaParts.join('/') : null,
  };
  if (!lab && id.trim()) reportUnknown(id);
  cache.set(key, display);
  return display;
}

/** Just the readable name, for sentences where an icon cannot go. */
export function modelDisplayName(id: string, info: ModelDisplayInfo = {}): string {
  return describeModel(id, info).name;
}

/** What assistive technology reads for a model: the lab, then the name. */
export function modelAccessibleName(id: string, info: ModelDisplayInfo = {}): string {
  const display = describeModel(id, info);
  return display.labName ? `${display.labName} ${display.name}` : display.name;
}

/** Tooltip text: the raw id, and the provider when it is known. */
export function modelTooltip(id: string, providerName?: string | null): string {
  return providerName ? `${id} · ${providerName}` : id;
}

// --- Lists: no two different models may read the same ---

export interface ModelRef {
  model: string;
  /** Provider slug. */
  provider?: string | null;
  /** Provider name as the gateway gives it; used for a provider tag. */
  providerName?: string | null;
  displayName?: string | null;
}

export interface ModelLabelText extends ModelDisplay {
  /** The smallest addition that tells this entry apart from another with the same name. */
  tag: string | null;
  /** Name and tag together, for places that take one string. */
  label: string;
}

function refKey(ref: ModelRef): string {
  return `${ref.provider ?? ''}\u0000${ref.model}`;
}

/** True when the values tell every entry apart; at most one entry may have none. */
function separates(values: Array<string | null>): boolean {
  const seen = new Set<string>();
  for (const value of values) {
    const key = value ?? '';
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/**
 * Readable labels for the models of one list. Entries that would read the same get the
 * first of these that tells all of them apart: the date stamp, the provider, the routing
 * prefix, and as a last resort the raw id. An entry without that detail (the undated one
 * next to a dated one) stays plain. The result is parallel to `refs`.
 */
export function labelModels(refs: ModelRef[]): ModelLabelText[] {
  const displays = refs.map((ref) =>
    describeModel(ref.model, { provider: ref.provider, displayName: ref.displayName }),
  );
  const tags = new Map<string, string | null>();
  const groups = new Map<string, number[]>();
  refs.forEach((ref, index) => {
    const key = refKey(ref);
    if (tags.has(key)) return;
    tags.set(key, null);
    const name = displays[index].name.toLowerCase();
    groups.set(name, [...(groups.get(name) ?? []), index]);
  });

  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const candidates: Array<Array<string | null>> = [
      members.map((i) => displays[i].stamp),
      members.map((i) => refs[i].providerName?.trim() || refs[i].provider?.trim() || null),
      members.map((i) => displays[i].via),
      members.map((i) => refs[i].model),
    ];
    const chosen = candidates.find(separates) ?? candidates[candidates.length - 1];
    members.forEach((index, position) => tags.set(refKey(refs[index]), chosen[position]));
  }

  return refs.map((ref, index) => {
    const tag = tags.get(refKey(ref)) ?? null;
    const display = displays[index];
    return { ...display, tag, label: tag ? `${display.name} (${tag})` : display.name };
  });
}

/** Labels of a list of ids from one provider, keyed by raw id. */
export function labelModelIds(
  ids: string[],
  provider?: string | null,
): Map<string, ModelLabelText> {
  const labels = labelModels(ids.map((model) => ({ model, provider })));
  return new Map(ids.map((id, index) => [id, labels[index]]));
}

// --- Search ---

/** Lower-case text a search runs against: the raw id, the readable name and the lab. */
export function modelSearchText(id: string, info: ModelDisplayInfo = {}): string {
  const display = describeModel(id, info);
  return `${id} ${display.name} ${display.labName ?? ''}`.toLowerCase();
}

/** True when every word of the query occurs in the raw id, the readable name or the lab. */
export function modelMatchesSearch(id: string, query: string, info: ModelDisplayInfo = {}): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const text = modelSearchText(id, info);
  return terms.every((term) => text.includes(term));
}

// --- Providers ---

interface ProviderRule {
  match: RegExp;
  /** The lab behind the provider. Its logo and name are used unless `icon` says otherwise. */
  lab?: LabId;
  /** A logo of the provider's own: a service that is not a lab, or a product of one. */
  icon?: BrandIconId;
  /** The provider serves only its lab's own models, so an unrecognised id is theirs too. */
  firstParty?: true;
}

/**
 * Provider slug to the lab or service behind it. The first matching rule wins. A rule with
 * a lab shows the logo its models show (`MODEL_ICONS`), so a group header and its rows match.
 */
const PROVIDERS: ProviderRule[] = [
  { match: /^(anthropic|claude)([-_:].*)?$/, lab: 'anthropic', firstParty: true },
  { match: /^openai([-_:].*)?$/, lab: 'openai', firstParty: true },
  // The Gemini sparkle, as on the Gemini model rows; Antigravity keeps its own mark.
  { match: /^(gemini|google)([-_:].*)?$/, lab: 'google', icon: 'gemini', firstParty: true },
  { match: /^antigravity([-_:].*)?$/, icon: 'antigravity' },
  { match: /^vertex([-_:].*)?$/, icon: 'vertexai' },
  { match: /^xai([-_:].*)?$/, lab: 'xai', firstParty: true },
  { match: /^meta([-_:].*)?$/, lab: 'meta', firstParty: true },
  { match: /^mistral([-_:].*)?$/, lab: 'mistral', firstParty: true },
  { match: /^deepseek([-_:].*)?$/, lab: 'deepseek', firstParty: true },
  { match: /^(alibaba|qwen|dashscope)([-_:].*)?$/, lab: 'qwen' },
  { match: /^(kimi|moonshot)([-_:].*)?$/, lab: 'moonshot', icon: 'kimi', firstParty: true },
  { match: /^(zai|zhipu)([-_:].*)?$/, lab: 'zhipu', firstParty: true },
  { match: /^cohere([-_:].*)?$/, lab: 'cohere', firstParty: true },
  { match: /^bedrock([-_:].*)?$/, icon: 'bedrock' },
  { match: /^(aws|amazon)([-_:].*)?$/, lab: 'amazon' },
  { match: /^azure([-_:].*)?$/, icon: 'azure' },
  { match: /^microsoft([-_:].*)?$/, lab: 'microsoft' },
  { match: /^nvidia([-_:].*)?$/, lab: 'nvidia' },
  { match: /^perplexity([-_:].*)?$/, lab: 'perplexity', firstParty: true },
  { match: /^minimax([-_:].*)?$/, lab: 'minimax', firstParty: true },
  { match: /^xiaomi([-_:].*)?$/, lab: 'xiaomi', firstParty: true },
  { match: /^tencent([-_:].*)?$/, lab: 'tencent' },
  { match: /^stepfun([-_:].*)?$/, lab: 'stepfun', firstParty: true },
  { match: /^upstage([-_:].*)?$/, lab: 'upstage', firstParty: true },
  { match: /^nous([-_:].*)?$/, lab: 'nous' },
  { match: /^openrouter([-_:].*)?$/, icon: 'openrouter' },
  { match: /^opencode([-_:].*)?$/, icon: 'opencode' },
  { match: /^huggingface([-_:].*)?$/, icon: 'huggingface' },
  { match: /^ollama([-_:].*)?$/, icon: 'ollama' },
  { match: /^lmstudio([-_:].*)?$/, icon: 'lmstudio' },
  { match: /^fireworks([-_:].*)?$/, icon: 'fireworks' },
  { match: /^novita([-_:].*)?$/, icon: 'novita' },
  { match: /^(ai-gateway|vercel)([-_:].*)?$/, icon: 'vercel' },
  { match: /^kilocode([-_:].*)?$/, icon: 'kilocode' },
  { match: /^deepinfra([-_:].*)?$/, icon: 'deepinfra' },
  { match: /^nebius([-_:].*)?$/, icon: 'nebius' },
  { match: /^gmi([-_:].*)?$/, icon: 'gmicloud' },
  { match: /^arcee([-_:].*)?$/, icon: 'arcee' },
  { match: /^groq([-_:].*)?$/, icon: 'groq' },
  { match: /^together([-_:].*)?$/, icon: 'together' },
  { match: /^cerebras([-_:].*)?$/, icon: 'cerebras' },
  { match: /^(copilot|github-copilot)([-_:].*)?$/, icon: 'githubcopilot' },
  { match: /^commandcode([-_:].*)?$/, icon: 'commandcode' },
];

/** Names of the logos that belong to a service and not to a lab, for assistive technology. */
const SERVICE_NAMES: Partial<Record<BrandIconId, string>> = {
  antigravity: 'Google Antigravity',
  vertexai: 'Google Vertex AI',
  bedrock: 'Amazon Bedrock',
  azure: 'Microsoft Azure',
  openrouter: 'OpenRouter',
  opencode: 'OpenCode',
  huggingface: 'Hugging Face',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  fireworks: 'Fireworks AI',
  novita: 'Novita AI',
  vercel: 'Vercel',
  kilocode: 'Kilo Code',
  deepinfra: 'DeepInfra',
  nebius: 'Nebius',
  gmicloud: 'GMI Cloud',
  arcee: 'Arcee AI',
  groq: 'Groq',
  together: 'Together AI',
  cerebras: 'Cerebras',
  githubcopilot: 'GitHub Copilot',
  commandcode: 'Command Code',
};

function providerRule(slug: string): ProviderRule | null {
  const normalised = slug.trim().toLowerCase();
  return PROVIDERS.find((rule) => rule.match.test(normalised)) ?? null;
}

function firstPartyLab(slug: string): LabId | null {
  const rule = providerRule(slug);
  return rule?.firstParty && rule.lab ? rule.lab : null;
}

export interface ProviderDisplay {
  icon: IconId;
  /** Whose logo it is, for assistive technology; null for the neutral icon. */
  iconLabel: string | null;
}

/**
 * The logo of a provider group. A provider Iris has no rule for (a custom endpoint, for
 * example) takes the logo of its models' lab when they all share one, and the neutral icon
 * otherwise.
 */
export function describeProvider(slug: string, models: readonly string[] = []): ProviderDisplay {
  const rule = providerRule(slug);
  if (rule) {
    const icon = rule.icon ?? (rule.lab ? MODEL_ICONS.lab[rule.lab] : 'generic');
    const label = rule.lab ? LABS[rule.lab] : (SERVICE_NAMES[icon as BrandIconId] ?? null);
    return { icon, iconLabel: label };
  }
  let lab: LabId | null = null;
  let icon: IconId = 'generic';
  for (const model of models) {
    const display = describeModel(model);
    if (!display.lab || (lab && display.lab !== lab)) return { icon: 'generic', iconLabel: null };
    // Models of one lab with different logos (Gemini and Gemma) share the lab's logo.
    icon = lab && display.icon !== icon ? MODEL_ICONS.lab[lab] : display.icon;
    lab = display.lab;
  }
  return lab ? { icon, iconLabel: LABS[lab] } : { icon: 'generic', iconLabel: null };
}
