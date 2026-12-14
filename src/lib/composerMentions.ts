import { mount, unmount } from 'svelte';
import ModelMentionPill from './components/ModelMentionPill.svelte';
import type { SentTextSegment } from './modelMentions';

type Mention = Extract<SentTextSegment, { kind: 'mention' }>;

/** The plaintext editor keeps literal newlines and each noneditable pill contains
 * exactly its source token. Thus DOM ranges and draft offsets use the same units. */
export function draftSelection(el: HTMLElement) {
  const selection = el.ownerDocument.getSelection();
  if (!selection?.rangeCount || !el.contains(selection.getRangeAt(0).commonAncestorContainer)) {
    const end = draftText(el).length;
    return { start: end, end };
  }
  const range = selection.getRangeAt(0);
  const prefix = range.cloneRange();
  prefix.selectNodeContents(el);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  return { start, end: start + range.toString().length };
}

export function draftText(el: HTMLElement) {
  // Chromium keeps one extra newline to position the caret on a final blank line.
  return (el.textContent ?? '').replace(/\n\n$/, '\n');
}

export function placeDraftCaret(el: HTMLElement, offset: number) {
  const selection = el.ownerDocument.getSelection();
  for (const node of el.childNodes) {
    const length = node.textContent?.length ?? 0;
    if (offset <= length) {
      if (node.nodeType === Node.TEXT_NODE) selection?.collapse(node, offset);
      else selection?.collapse(el, Array.from(el.childNodes).indexOf(node) + Number(offset > 0));
      return;
    }
    offset -= length;
  }
  selection?.collapse(el, el.childNodes.length);
}

export function revealDraftCaret(el: HTMLElement) {
  const selection = el.ownerDocument.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed || !el.contains(selection.focusNode)) return;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (!rect.height) return;
  const box = el.getBoundingClientRect();
  if (rect.bottom > box.bottom - 4) el.scrollTop += rect.bottom - box.bottom + 4;
  else if (rect.top < box.top + 4) el.scrollTop += rect.top - box.top - 4;
}

/** Let the browser own ordinary edits, selection and undo. Rebuild only for a
 * changed mention or a draft supplied from outside the editor. */
export function draftRenderer() {
  let mounted: { node: HTMLElement; component: ReturnType<typeof mount>; mention: Mention }[] = [];
  function clear() {
    for (const item of mounted) void unmount(item.component);
    mounted = [];
  }

  function sync(el: HTMLElement, text: string, parts: SentTextSegment[]) {
    const mentions = parts.filter((p): p is Mention => p.kind === 'mention');
    if (text === draftText(el) && mentions.length === mounted.length &&
      mounted.every(({ node, mention }, i) => el.contains(node) &&
        mention.text === mentions[i].text && mention.provider === mentions[i].provider &&
        mention.model === mentions[i].model && mention.routeName === mentions[i].routeName)) return;
    clear();
    el.replaceChildren();
    for (const part of parts) {
      if (part.kind === 'text') {
        el.append(part.text);
        continue;
      }
      const node = document.createElement('span');
      node.contentEditable = 'false';
      const component = mount(ModelMentionPill, {
        target: node,
        props: {
          token: part.text, target: part.target, provider: part.provider,
          routeName: part.routeName, routeModel: part.routeName ? part.model : null,
        },
      });
      mounted.push({ node, component, mention: part });
      el.append(node);
    }
    if (text.endsWith('\n')) el.append('\n');
    return true;
  }
  return { sync, clear };
}
