/**
 * Pictures, audio and video from the web wait for a click.
 *
 * Asking a server for a picture tells it the address, and the text of a reply decides that
 * address. So nothing from the web is requested because a reply is on screen: a button names the
 * server, and only a click on it loads the file. Files that reach Iris through a gateway (media
 * slots) and pictures of a project are not affected; they are never requested by address.
 */
import { SvelteSet } from 'svelte/reactivity';

export type RemoteMediaKind = 'image' | 'audio' | 'video';

export interface RemoteMedia {
  kind: RemoteMediaKind;
  /** Absolute `http(s)` address (`remoteAddress`). */
  url: string;
  /** What the reply calls it: alternative text or a file name. */
  label?: string;
  title?: string;
}

const BUTTON = '[data-remote-media]';
/** Characters of a server's name on the button. Its end is what says whose server it is. */
const HOST_MAX = 40;
const TITLE_MAX = 400;
const ALLOWED_MAX = 500;

/** Addresses the user loaded, kept until the app closes: drawing the reply again keeps them. */
const allowed = new SvelteSet<string>();

/** The absolute web address `raw` stands for, or null when it is not one. */
export function remoteAddress(raw: string): string | null {
  // As a browser reads it: tabs and line breaks inside an address do not count.
  const address = raw.replace(/[\t\n\r]/g, '').trim();
  try {
    const url = new URL(address.startsWith('//') ? `https:${address}` : address);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** The server that a request for `url` goes to. */
export function remoteHost(url: string): string {
  const host = new URL(url).host;
  return host.length > HOST_MAX ? `…${host.slice(1 - HOST_MAX)}` : host;
}

export function remoteLoadLabel(url: string, kind: RemoteMediaKind = 'image'): string {
  return `Load ${kind} from ${remoteHost(url)}`;
}

/** The address of a picture that still waits for a click; null when it may be shown. */
export function heldAddress(source: string): string | null {
  const url = remoteAddress(source);
  return url && !allowed.has(url) ? url : null;
}

/** Remember that the user asked for `url`. */
export function allowRemote(url: string): void {
  if (allowed.size >= ALLOWED_MAX) {
    const oldest = allowed.values().next().value;
    if (oldest !== undefined) allowed.delete(oldest);
  }
  allowed.add(url);
}

/** The button that stands in for a file from the web, in the document `doc`. */
export function remoteMediaButton(doc: Document, media: RemoteMedia): HTMLButtonElement {
  const button = doc.createElement('button');
  button.setAttribute('type', 'button');
  button.className = 'iris-media-file-btn';
  button.title = media.url.length > TITLE_MAX ? `${media.url.slice(0, TITLE_MAX)}…` : media.url;
  button.dataset.remoteMedia = media.kind;
  button.dataset.remoteUrl = media.url;
  if (media.label) button.dataset.remoteLabel = media.label;
  if (media.title) button.dataset.remoteTitle = media.title;
  const name = doc.createElement('span');
  name.className = 'iris-media-name';
  name.textContent = remoteLoadLabel(media.url, media.kind);
  button.append(name);
  if (media.label) {
    const label = doc.createElement('span');
    label.className = 'iris-media-reason';
    label.textContent = `· ${media.label.length > 80 ? `${media.label.slice(0, 79)}…` : media.label}`;
    button.append(label);
  }
  return button;
}

/** The element that loads the file a button stands for. */
function loadedElement(button: HTMLElement, url: string): HTMLElement {
  const { remoteMedia: kind, remoteLabel: label = '', remoteTitle } = button.dataset;
  if (kind === 'audio' || kind === 'video') {
    const card = document.createElement('span');
    card.className = `iris-media-block iris-media-${kind}-card`;
    const caption = document.createElement('span');
    caption.className = 'iris-media-caption';
    caption.textContent = label;
    const player = document.createElement(kind);
    player.controls = true;
    player.preload = 'metadata';
    player.src = url;
    card.append(...(kind === 'audio' ? [caption, player] : [player, caption]));
    return card;
  }
  const img = document.createElement('img');
  img.className = 'iris-md-img';
  img.alt = label || 'Image';
  img.referrerPolicy = 'no-referrer';
  img.dataset.mediaPreviewUrl = url;
  if (remoteTitle) img.title = remoteTitle;
  img.src = url;
  return img;
}

/** Replace the buttons of files the user already loaded. Reactive: read inside an effect. */
export function showAllowedMedia(root: ParentNode): void {
  for (const button of root.querySelectorAll<HTMLElement>(BUTTON)) {
    const url = button.dataset.remoteUrl;
    if (url && allowed.has(url)) button.replaceWith(loadedElement(button, url));
  }
}

/** A click inside rendered Markdown. True when it was on such a button, which then loads. */
export function loadClickedMedia(event: MouseEvent): boolean {
  const button = event.target instanceof Element ? event.target.closest<HTMLElement>(BUTTON) : null;
  const url = button?.dataset.remoteUrl;
  if (!button || !url) return false;
  // A picture inside a link: the first click loads it, the next one follows the link.
  event.preventDefault();
  allowRemote(url);
  if (button.isConnected) button.replaceWith(loadedElement(button, url));
  return true;
}
