/**
 * What the HTML in a reply or a Markdown file may do.
 *
 * Markdown lets its author write HTML, and Iris draws controls of its own into the same document:
 * code blocks with Copy, file links, media. The two are kept apart. The renderer in `markdown.ts`
 * never writes a control into the text; it puts it in `ReplySlots` and leaves a marker with a name
 * that nobody can guess. The whole text is then sanitized as if a stranger had written all of it,
 * and only afterwards do the controls take the place of their markers. A class name or a data
 * attribute in the text therefore never becomes a control, and no style in it leaves its own box.
 */
import DOMPurify, { type Config } from 'dompurify';
import { remoteAddress, remoteMediaButton, type RemoteMediaKind } from './remoteMedia.svelte';

export const SLOT = 'data-iris-slot';

type Slot =
  /** Takes the place of the marker. */
  | { html: string }
  /** Is added to the marker itself, whose content comes from the text. */
  | { attributes: Record<string, string>; before?: string };

/** The controls of one rendered text. */
export class ReplySlots {
  private readonly nonce = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  private readonly slots: Slot[] = [];

  private add(slot: Slot): string {
    this.slots.push(slot);
    return `${SLOT}="${this.nonce}-${this.slots.length - 1}"`;
  }

  /** A marker that `html` replaces. */
  place(html: string, tag: 'div' | 'span' = 'span'): string {
    return `<${tag} ${this.add({ html })}></${tag}>`;
  }

  /** The attribute that gives the element it is written on `attributes` once it is sanitized. */
  mark(attributes: Record<string, string>, before = ''): string {
    return this.add({ attributes, before });
  }

  get(name: string | null): Slot | undefined {
    if (!name?.startsWith(`${this.nonce}-`)) return undefined;
    return this.slots[Number(name.slice(this.nonce.length + 1))];
  }
}

const ALLOWED_URI_REGEXP = /^(?:(?:https?|mailto|file):|data:image\/(?:png|jpeg|jpg|gif|webp);base64,)/i;

/** Styles for the whole window, things that ask for input or go somewhere, and layers. */
const FORBID_TAGS = [
  'style', 'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'label', 'fieldset',
  'legend', 'datalist', 'output', 'map', 'area', 'dialog', 'slot', 'template', 'marquee',
];

/** All that the text may set on an element, besides `style`. Classes and data attributes are Iris's. */
const HTML_ATTRIBUTES = new Set(
  'alt cite controls href loop muted nowrap open reversed src title value'.split(' '),
);

/** Values without functions other than colours, escapes, addresses or negative lengths. */
const PLAIN_VALUE = /^(?:rgba?\(|hsla?\(|[\w#%.,\s)/]|-(?=[a-z]))+$/i;
const KEYWORD = /^[a-z]+(?:-[a-z]+)*$/i;
/** Up to 99px, and never growing with every level of nesting. */
const FONT_SIZE =
  /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|smaller|\d{1,2}(?:\.\d+)?(?:px|pt)|[0-5]?(?:\.\d+)?rem|0?\.\d+em|1em|\d{1,2}%|100%)$/i;
/**
 * Properties that only change how a piece of text or its own box looks, never where it is. `height`
 * is not one of them: what does not fit in the box is drawn over what follows it.
 */
const STYLE_VALUES: Record<string, RegExp> = {
  'font-family': /^[\w\s,'"-]+$/,
  'font-size': FONT_SIZE,
  'vertical-align': KEYWORD,
  display: /^(?:block|inline|inline-block|flex|inline-flex|grid|table|table-row|table-cell|list-item)$/i,
  float: /^(?:left|right|none)$/i,
  'line-height': /^(?:normal|[1-3](?:\.\d+)?|[1-3]\d\d%)$/i,
};
for (const name of (
  'color background background-color font-style font-weight font-variant letter-spacing text-align ' +
  'text-decoration text-decoration-color text-decoration-line text-decoration-style text-transform white-space ' +
  'border border-color border-style border-width border-top border-right border-bottom border-left border-radius ' +
  'border-collapse border-spacing padding padding-top padding-right padding-bottom padding-left margin margin-top ' +
  'margin-right margin-bottom margin-left width max-width min-width min-height list-style-type ' +
  'gap flex-wrap align-items justify-content'
).split(' ')) {
  STYLE_VALUES[name] = PLAIN_VALUE;
}

/** The part of a `style` attribute that is kept. */
export function plainStyle(style: string): string {
  return style
    .split(';')
    .flatMap((declaration) => {
      const colon = declaration.indexOf(':');
      if (colon < 0) return [];
      const name = declaration.slice(0, colon).trim().toLowerCase();
      const value = declaration.slice(colon + 1).replace(/!\s*important\s*$/i, '').trim();
      return Object.hasOwn(STYLE_VALUES, name) && STYLE_VALUES[name].test(value) ? [`${name}:${value}`] : [];
    })
    .join(';');
}

const HTML_NS = 'http://www.w3.org/1999/xhtml';

/** The slots of the text being sanitized; the hook below has no other way to see them. */
let current: ReplySlots | null = null;
let purifier: ReturnType<typeof DOMPurify> | null = null;
let codeSanitizer: ReturnType<typeof DOMPurify> | null = null;

const CODE_CLASS = /^(?!iris-)[a-z0-9_-]+$/i;
const CODE_CONFIG: Config = {
  ALLOWED_TAGS: ['span'],
  ALLOWED_ATTR: ['class'],
  ALLOW_DATA_ATTR: false,
};

function codePurifier() {
  if (codeSanitizer) return codeSanitizer;
  codeSanitizer = DOMPurify(window);
  codeSanitizer.addHook('uponSanitizeAttribute', (_node, data) => {
    if (data.attrName !== 'class') {
      data.keepAttr = false;
      return;
    }
    const safe = data.attrValue
      .split(/\s+/)
      .filter((token) => CODE_CLASS.test(token))
      .join(' ');
    data.attrValue = safe;
    if (!safe) data.keepAttr = false;
  });
  return codeSanitizer;
}

/**
 * Sanitizes syntax-highlighted code HTML before it enters a code block (either through a slot or
 * imperatively while an open fence streams). Only `<span class="...">` tokens without Iris control
 * classes survive; any other tag or attribute is removed by DOMPurify.
 */
export function sanitizeCodeHtml(html: string): string {
  if (!html.includes('<')) return html;
  if (typeof window === 'undefined') {
    return html
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }
  return codePurifier().sanitize(html, CODE_CONFIG) as string;
}

/** An instance of its own: Mermaid sanitizes with the shared one, which these rules would break. */
function replyPurifier() {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  purifier.addHook('uponSanitizeAttribute', (node, data) => {
    const { attrName: name, attrValue: value } = data;
    let keep: boolean;
    if (name === SLOT) {
      keep = current?.get(value) !== undefined;
    } else if (name === 'style') {
      data.attrValue = plainStyle(value);
      keep = data.attrValue !== '';
    } else if (node.namespaceURI === HTML_NS) {
      keep = HTML_ATTRIBUTES.has(name) || name.startsWith('aria-');
    } else {
      // Drawings and formulas: a link in one, and nothing that loads a file.
      keep = name === 'href' && node.localName === 'a';
    }
    if (!keep) data.keepAttr = false;
  });
  return purifier;
}

const CONFIG: Config & { RETURN_DOM: true } = {
  FORBID_TAGS,
  ADD_ATTR: [SLOT],
  ADD_URI_SAFE_ATTR: [SLOT],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP,
  RETURN_DOM: true,
};

/** Past this many nested elements browsers start to move content out of its place. */
const MAX_DEPTH = 100;

function tooDeep(root: Element): boolean {
  let level: Element[] = [root];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > MAX_DEPTH) return true;
    level = level.flatMap((element) => [...element.children]);
  }
  return false;
}

function unwrap(element: Element): void {
  element.replaceWith(...element.childNodes);
}

/** Tags that raise, lower or resize text; stacked, they carry it anywhere. */
const SHIFTING = 'sup, sub, big, small';

function flattenShifts(root: Element): void {
  for (const element of root.querySelectorAll(SHIFTING)) {
    if (element.parentElement?.closest(SHIFTING)?.parentElement?.closest(SHIFTING)) unwrap(element);
  }
}

/** Web links open outside the window that shows them. */
function openLinksOutside(root: Element): void {
  for (const link of root.querySelectorAll('a[href]')) {
    if (!/^https?:/i.test(link.getAttribute('href')!.trim())) continue;
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
}

/** Put the button in place of every element that would ask a server for a file. */
function holdRemoteMedia(root: Element): void {
  for (const element of root.querySelectorAll('img, audio, video')) {
    const kind = (element.localName === 'img' ? 'image' : element.localName) as RemoteMediaKind;
    const sources = [element, ...element.querySelectorAll('source')].map((el) => el.getAttribute('src') ?? '');
    const url = sources.map(remoteAddress).find((address) => address !== null);
    if (!url) continue;
    const attribute = (name: string) => element.getAttribute(name) ?? undefined;
    element.replaceWith(
      remoteMediaButton(root.ownerDocument, {
        kind,
        url,
        label: attribute('alt') || attribute('title'),
        title: attribute('title'),
      }),
    );
  }
  for (const element of root.querySelectorAll('[src]')) {
    if (!/^data:/i.test(element.getAttribute('src')!)) element.removeAttribute('src');
  }
}

/** Elements that change how what they contain reads, or where a click on it goes. */
const RESTYLING = new Set(['font', 'big', 'small', 'sup', 'sub', 'a']);

/**
 * A control looks the same wherever the text puts it: what surrounds it cannot shrink it, colour
 * it away or take its clicks.
 */
function standAlone(root: Element, control: Element): void {
  let outermostForeign: Element | null = null;
  for (let at = control.parentElement; at && at !== root; at = at.parentElement) {
    if (at.namespaceURI !== HTML_NS) outermostForeign = at;
  }
  outermostForeign?.after(control);
  const isCode = control.matches('.iris-code-block');
  let at: Element | null = control.parentElement;
  while (at && at !== root) {
    const parent: Element | null = at.parentElement;
    if (RESTYLING.has(at.localName) && (isCode || at.localName !== 'a')) unwrap(at);
    else at.removeAttribute('style');
    at = parent;
  }
}

function fillSlots(root: Element, slots: ReplySlots): void {
  for (const marker of root.querySelectorAll(`[${SLOT}]`)) {
    const slot = slots.get(marker.getAttribute(SLOT));
    marker.removeAttribute(SLOT);
    if (!slot) continue;
    const template = root.ownerDocument.createElement('template');
    if ('html' in slot) {
      template.innerHTML = slot.html;
      marker.replaceWith(template.content);
    } else {
      for (const [name, value] of Object.entries(slot.attributes)) marker.setAttribute(name, value);
      template.innerHTML = slot.before ?? '';
      marker.prepend(template.content);
    }
  }
}

/**
 * Sanitizes the HTML the Markdown renderer wrote for a text and puts its controls in place. Null
 * when the text is nested too deeply to be drawn as written. `follows` is for HTML that comes after
 * other HTML in the same document, which is read differently from the start of one.
 */
export function sanitizeReplyHtml(html: string, slots: ReplySlots, follows = false): string | null {
  current = slots;
  let root: Element;
  try {
    root = replyPurifier().sanitize(follows ? `<p>.</p>${html}` : html, CONFIG) as unknown as Element;
  } finally {
    current = null;
  }
  if (!root) return '';
  if (follows) root.firstElementChild!.remove();
  if (tooDeep(root)) return null;
  flattenShifts(root);
  openLinksOutside(root);
  holdRemoteMedia(root);
  fillSlots(root, slots);
  for (const control of root.querySelectorAll('.iris-code-block, [data-remote-media]')) standAlone(root, control);
  return root.innerHTML;
}

/** Elements whose content is not read as HTML, so that one left open swallows what follows it. */
const RAW_TEXT = /<(style|script|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)\b/gi;

/** One piece of HTML from the text. A tag it does not finish is shown instead of followed. */
export function closedHtml(raw: string): string {
  const lower = raw.toLowerCase();
  // Looked up once: searching again from every tag takes time that grows with their square.
  const lastEnds = new Map<string, number>();
  const closed = raw.replace(RAW_TEXT, (tag, tagName: string, at: number) => {
    const name = tagName.toLowerCase();
    const lastEnd = lastEnds.get(name) ?? lower.lastIndexOf(`</${name}`);
    lastEnds.set(name, lastEnd);
    return lastEnd >= at ? tag : `&lt;${tag.slice(1)}`;
  });
  const lastComment = closed.lastIndexOf('-->');
  return closed
    .replace(/<!--/g, (start, at: number) => (lastComment >= at + start.length ? start : '&lt;!--'))
    .replace(/<([^<>]*)$/, '&lt;$1');
}
