/**
 * The bundled logo set: one monochrome SVG per lab or provider, imported individually so
 * only the logos named here end up in the bundle. Nothing is fetched at run time.
 * Source and licence: `src/assets/lab-icons/README.md`.
 */
import anthropic from '../assets/lab-icons/anthropic.svg?raw';
import arcee from '../assets/lab-icons/arcee.svg?raw';
import aws from '../assets/lab-icons/aws.svg?raw';
import cohere from '../assets/lab-icons/cohere.svg?raw';
import deepinfra from '../assets/lab-icons/deepinfra.svg?raw';
import deepseek from '../assets/lab-icons/deepseek.svg?raw';
import fireworks from '../assets/lab-icons/fireworks.svg?raw';
import gmicloud from '../assets/lab-icons/gmicloud.svg?raw';
import google from '../assets/lab-icons/google.svg?raw';
import huggingface from '../assets/lab-icons/huggingface.svg?raw';
import kilocode from '../assets/lab-icons/kilocode.svg?raw';
import lmstudio from '../assets/lab-icons/lmstudio.svg?raw';
import meta from '../assets/lab-icons/meta.svg?raw';
import microsoft from '../assets/lab-icons/microsoft.svg?raw';
import minimax from '../assets/lab-icons/minimax.svg?raw';
import mistral from '../assets/lab-icons/mistral.svg?raw';
import moonshot from '../assets/lab-icons/moonshot.svg?raw';
import nebius from '../assets/lab-icons/nebius.svg?raw';
import novita from '../assets/lab-icons/novita.svg?raw';
import nvidia from '../assets/lab-icons/nvidia.svg?raw';
import ollama from '../assets/lab-icons/ollama.svg?raw';
import openai from '../assets/lab-icons/openai.svg?raw';
import opencode from '../assets/lab-icons/opencode.svg?raw';
import openrouter from '../assets/lab-icons/openrouter.svg?raw';
import perplexity from '../assets/lab-icons/perplexity.svg?raw';
import qwen from '../assets/lab-icons/qwen.svg?raw';
import sakana from '../assets/lab-icons/sakana.svg?raw';
import stepfun from '../assets/lab-icons/stepfun.svg?raw';
import tencent from '../assets/lab-icons/tencent.svg?raw';
import upstage from '../assets/lab-icons/upstage.svg?raw';
import vercel from '../assets/lab-icons/vercel.svg?raw';
import xai from '../assets/lab-icons/xai.svg?raw';
import xiaomimimo from '../assets/lab-icons/xiaomimimo.svg?raw';
import zai from '../assets/lab-icons/zai.svg?raw';

/** Icon id to the SVG file it is drawn from. Lab ids first, then provider brands. */
export const ICON_SOURCES = {
  anthropic,
  openai,
  google,
  xai,
  meta,
  mistral,
  deepseek,
  qwen,
  moonshot,
  zhipu: zai,
  cohere,
  amazon: aws,
  microsoft,
  nvidia,
  perplexity,
  minimax,
  xiaomi: xiaomimimo,
  tencent,
  stepfun,
  upstage,
  sakana,
  openrouter,
  opencode,
  huggingface,
  ollama,
  lmstudio,
  fireworks,
  novita,
  vercel,
  kilocode,
  deepinfra,
  nebius,
  gmicloud,
  arcee,
} as const;

export type BrandIconId = keyof typeof ICON_SOURCES;
/** `generic` is the neutral mark for a model or provider whose maker is not known. */
export type IconId = BrandIconId | 'generic';

/** A plain three-layer stack: Iris's own drawing, not a brand. */
const GENERIC_BODY =
  '<path d="M12 2.6 21.4 7.5 12 12.4 2.6 7.5 12 2.6zm0 2.26L6.93 7.5 12 10.14 17.07 7.5 12 4.86z"></path>' +
  '<path d="M4.72 10.9 2.6 12 12 16.9 21.4 12l-2.12-1.1L12 14.64 4.72 10.9z"></path>' +
  '<path d="M4.72 15.4 2.6 16.5 12 21.4l9.4-4.9-2.12-1.1L12 19.14 4.72 15.4z"></path>';

const bodies = new Map<IconId, string>([['generic', GENERIC_BODY]]);

/** Everything inside the outer `<svg>` of a logo file, without its `<title>`. */
export function extractSvgBody(source: string): string {
  const open = source.indexOf('>', source.indexOf('<svg'));
  const close = source.lastIndexOf('</svg>');
  if (open === -1 || close === -1) return '';
  return source.slice(open + 1, close).replace(/<title>[^<]*<\/title>/g, '');
}

/**
 * The drawable content of an icon, for a 24 by 24 `<svg>` that fills with `currentColor`
 * and uses the even-odd fill rule. An id that is not in the set gets the neutral mark.
 */
export function iconBody(id: IconId): string {
  const cached = bodies.get(id);
  if (cached !== undefined) return cached;
  const source = (ICON_SOURCES as Record<string, string | undefined>)[id];
  const body = source ? extractSvgBody(source) : GENERIC_BODY;
  bodies.set(id, body);
  return body;
}

export function hasBrandIcon(id: string): id is BrandIconId {
  return Object.prototype.hasOwnProperty.call(ICON_SOURCES, id);
}
