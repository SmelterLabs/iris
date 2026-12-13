/**
 * The bundled logo set: one SVG per product, lab or provider, imported individually so only
 * the logos named here end up in the bundle. Nothing is fetched at run time.
 *
 * A logo is drawn in its official colours. A mark whose official form is black (with a white
 * variant for dark backgrounds) draws with `currentColor` instead, so it is the black mark on
 * a light theme and the white one on a dark theme. The few colours that are too dark to see
 * on a dark surface (`DARK_FILLS`) are drawn the same way on a dark theme only. Which logo a model or provider gets is
 * decided in `modelDisplay.ts`; this file only knows the drawings.
 * Source and licence: `src/assets/lab-icons/README.md`.
 */
import antigravityColor from '../assets/lab-icons/antigravity-color.svg?raw';
import arceeColor from '../assets/lab-icons/arcee-color.svg?raw';
import awsColor from '../assets/lab-icons/aws-color.svg?raw';
import azureColor from '../assets/lab-icons/azure-color.svg?raw';
import bedrockColor from '../assets/lab-icons/bedrock-color.svg?raw';
import cerebrasColor from '../assets/lab-icons/cerebras-color.svg?raw';
import claudeColor from '../assets/lab-icons/claude-color.svg?raw';
import commandcode from '../assets/lab-icons/commandcode.svg?raw';
import cohereColor from '../assets/lab-icons/cohere-color.svg?raw';
import deepinfraColor from '../assets/lab-icons/deepinfra-color.svg?raw';
import deepseekColor from '../assets/lab-icons/deepseek-color.svg?raw';
import fireworksColor from '../assets/lab-icons/fireworks-color.svg?raw';
import geminiColor from '../assets/lab-icons/gemini-color.svg?raw';
import gemmaColor from '../assets/lab-icons/gemma-color.svg?raw';
import githubcopilot from '../assets/lab-icons/githubcopilot.svg?raw';
import gmicloud from '../assets/lab-icons/gmicloud.svg?raw';
import googleColor from '../assets/lab-icons/google-color.svg?raw';
import grok from '../assets/lab-icons/grok.svg?raw';
import groq from '../assets/lab-icons/groq.svg?raw';
import huggingfaceColor from '../assets/lab-icons/huggingface-color.svg?raw';
import hunyuanColor from '../assets/lab-icons/hunyuan-color.svg?raw';
import kilocode from '../assets/lab-icons/kilocode.svg?raw';
import kimiColor from '../assets/lab-icons/kimi-color.svg?raw';
import lmstudio from '../assets/lab-icons/lmstudio.svg?raw';
import metaColor from '../assets/lab-icons/meta-color.svg?raw';
import microsoftColor from '../assets/lab-icons/microsoft-color.svg?raw';
import minimaxColor from '../assets/lab-icons/minimax-color.svg?raw';
import mistralColor from '../assets/lab-icons/mistral-color.svg?raw';
import moonshot from '../assets/lab-icons/moonshot.svg?raw';
import nebius from '../assets/lab-icons/nebius.svg?raw';
import nousresearch from '../assets/lab-icons/nousresearch.svg?raw';
import novaColor from '../assets/lab-icons/nova-color.svg?raw';
import novitaColor from '../assets/lab-icons/novita-color.svg?raw';
import nvidiaColor from '../assets/lab-icons/nvidia-color.svg?raw';
import ollama from '../assets/lab-icons/ollama.svg?raw';
import openai from '../assets/lab-icons/openai.svg?raw';
import opencode from '../assets/lab-icons/opencode.svg?raw';
import openrouter from '../assets/lab-icons/openrouter.svg?raw';
import perplexityColor from '../assets/lab-icons/perplexity-color.svg?raw';
import qwenColor from '../assets/lab-icons/qwen-color.svg?raw';
import sakanaColor from '../assets/lab-icons/sakana-color.svg?raw';
import stepfunColor from '../assets/lab-icons/stepfun-color.svg?raw';
import tencentColor from '../assets/lab-icons/tencent-color.svg?raw';
import togetherColor from '../assets/lab-icons/together-color.svg?raw';
import upstageColor from '../assets/lab-icons/upstage-color.svg?raw';
import vercel from '../assets/lab-icons/vercel.svg?raw';
import vertexaiColor from '../assets/lab-icons/vertexai-color.svg?raw';
import xiaomimimo from '../assets/lab-icons/xiaomimimo.svg?raw';
import zai from '../assets/lab-icons/zai.svg?raw';

/** Icon id to the SVG file it is drawn from. */
export const ICON_SOURCES = {
  // Model families and labs.
  claude: claudeColor,
  openai,
  antigravity: antigravityColor,
  google: googleColor,
  gemini: geminiColor,
  gemma: gemmaColor,
  grok,
  meta: metaColor,
  mistral: mistralColor,
  deepseek: deepseekColor,
  qwen: qwenColor,
  kimi: kimiColor,
  moonshot,
  zai,
  cohere: cohereColor,
  nova: novaColor,
  aws: awsColor,
  microsoft: microsoftColor,
  nvidia: nvidiaColor,
  perplexity: perplexityColor,
  minimax: minimaxColor,
  xiaomimimo,
  tencent: tencentColor,
  hunyuan: hunyuanColor,
  stepfun: stepfunColor,
  upstage: upstageColor,
  sakana: sakanaColor,
  nousresearch,
  // Providers and services.
  bedrock: bedrockColor,
  azure: azureColor,
  vertexai: vertexaiColor,
  openrouter,
  opencode,
  huggingface: huggingfaceColor,
  ollama,
  lmstudio,
  fireworks: fireworksColor,
  novita: novitaColor,
  vercel,
  kilocode,
  deepinfra: deepinfraColor,
  nebius,
  gmicloud,
  arcee: arceeColor,
  groq,
  together: togetherColor,
  cerebras: cerebrasColor,
  githubcopilot,
  commandcode,
} as const;

export type BrandIconId = keyof typeof ICON_SOURCES;
/** `generic` is the neutral mark for a model or provider whose maker is not known. */
export type IconId = BrandIconId | 'generic';

/**
 * Official colours that are too dark to see on a dark surface. A theme with a dark surface
 * sets `--logo-dark-fill: currentColor` and these parts are then drawn in the text colour,
 * like the black marks; on any other theme they keep the colour listed here.
 */
const DARK_FILLS: Partial<Record<BrandIconId, string[]>> = {
  fireworks: ['#5019C5'],
  deepinfra: ['#2A3275'],
};

export interface IconDrawing {
  /** Everything inside the outer `<svg>`, without its `<title>`. */
  body: string;
  /** The fill rule of the file's outer `<svg>`, when it sets one. */
  fillRule: 'evenodd' | 'nonzero' | null;
  /**
   * The drawing defines gradients, masks or filters by id. Each copy on a page needs its own
   * ids (`scopeSvgIds`), or a hidden copy could leave the visible ones unpainted.
   */
  hasIds: boolean;
  /** The logo has no colour of its own and is drawn entirely in the text colour. */
  ink: boolean;
}

/** A plain three-layer stack: Iris's own drawing, not a brand. */
const GENERIC: IconDrawing = {
  body:
    '<path d="M12 2.6 21.4 7.5 12 12.4 2.6 7.5 12 2.6zm0 2.26L6.93 7.5 12 10.14 17.07 7.5 12 4.86z"></path>' +
    '<path d="M4.72 10.9 2.6 12 12 16.9 21.4 12l-2.12-1.1L12 14.64 4.72 10.9z"></path>' +
    '<path d="M4.72 15.4 2.6 16.5 12 21.4l9.4-4.9-2.12-1.1L12 19.14 4.72 15.4z"></path>',
  fillRule: 'evenodd',
  hasIds: false,
  ink: true,
};

const drawings = new Map<IconId, IconDrawing>([['generic', GENERIC]]);

/** Everything inside the outer `<svg>` of a logo file, without its `<title>`. */
export function extractSvgBody(source: string): string {
  const open = source.indexOf('>', source.indexOf('<svg'));
  const close = source.lastIndexOf('</svg>');
  if (open === -1 || close === -1) return '';
  return source.slice(open + 1, close).replace(/<title>[^<]*<\/title>/g, '');
}

function parseDrawing(source: string, darkFills: string[] = []): IconDrawing {
  let body = extractSvgBody(source);
  const ink = !/(?:fill|stroke|stop-color)="(?!currentColor|none)[^"]*"/.test(body);
  for (const colour of darkFills) {
    body = body.split(`fill="${colour}"`).join(`style="fill:var(--logo-dark-fill,${colour})"`);
  }
  const root = /<svg[^>]*>/.exec(source)?.[0] ?? '';
  const rule = /\sfill-rule="(evenodd|nonzero)"/.exec(root)?.[1] ?? null;
  return { body, fillRule: rule as IconDrawing['fillRule'], hasIds: /\sid="/.test(body), ink };
}

/**
 * The drawable content of an icon, for a 24 by 24 `<svg>` whose `fill` is `currentColor`.
 * An id that is not in the set gets the neutral mark.
 */
export function iconDrawing(id: IconId): IconDrawing {
  const cached = drawings.get(id);
  if (cached) return cached;
  const source = (ICON_SOURCES as Record<string, string | undefined>)[id];
  const drawing = source ? parseDrawing(source, DARK_FILLS[id as BrandIconId]) : GENERIC;
  drawings.set(id, drawing);
  return drawing;
}

/**
 * Give every id a drawing defines, and every reference to one, a suffix, so two copies of
 * the same logo on a page do not share gradients, masks or filters.
 */
export function scopeSvgIds(body: string, suffix: string): string {
  return body.replace(/(\sid="|url\(#|href="#)([^")]+)/g, `$1$2-${suffix}`);
}

/**
 * True when the logo has no colour of its own and is drawn entirely in the text colour:
 * the black-or-white marks, and the neutral icon.
 */
export function isInkIcon(id: IconId): boolean {
  return iconDrawing(id).ink;
}

export function hasBrandIcon(id: string): id is BrandIconId {
  return Object.prototype.hasOwnProperty.call(ICON_SOURCES, id);
}
