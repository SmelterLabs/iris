/**
 * A textarea doesn't expose line rectangles. For a middle edit, lay out the text through
 * the end of the current paragraph with the same typography, padding and available width.
 * Keep the rest of the word in the span since it can wrap the caret onto the next line.
 */
function wrappedLine(el: HTMLTextAreaElement, lineHeight: number, paddingTop: number): number {
  const mirror = el.ownerDocument.createElement('div');
  mirror.className = el.className;
  mirror.style.cssText = `
    position: absolute; top: 0; left: 0; visibility: hidden; overflow: hidden;
    height: 0; min-height: 0; width: ${el.clientWidth}px;
    white-space: pre-wrap; overflow-wrap: break-word;
  `;
  const pos = el.selectionStart;
  const end = el.value.indexOf('\n', pos);
  const marker = el.ownerDocument.createElement('span');
  marker.textContent = el.value.slice(pos, end < 0 ? undefined : end) || '\u200b';
  mirror.append(el.value.slice(0, pos), marker);
  el.after(mirror);
  try {
    const rect = marker.getClientRects()[0];
    const center = rect.top + rect.height / 2 - mirror.getBoundingClientRect().top;
    return Math.floor((center - paddingTop) / lineHeight);
  } finally {
    mirror.remove();
  }
}

/** Reveal just the edited line, keeping the composer's vertical padding at either edge. */
export function revealComposerLine(el: HTMLTextAreaElement): void {
  if (el.selectionStart !== el.selectionEnd || el.scrollHeight <= el.clientHeight) return;

  // Most typing is at the end. The native scroll extent already includes soft wraps,
  // a trailing blank line and padding, so this path needs no extra layout.
  if (el.selectionStart === el.value.length) {
    const bottom = el.scrollHeight - el.clientHeight;
    if (el.scrollTop < bottom) el.scrollTop = bottom;
    return;
  }

  const style = getComputedStyle(el);
  const height = parseFloat(style.lineHeight);
  const paddingTop = parseFloat(style.paddingTop);
  const line = wrappedLine(el, height, paddingTop);
  const top = Math.round(line * height);
  const bottom = Math.round((line + 1) * height + paddingTop + parseFloat(style.paddingBottom));
  if (el.scrollTop > top) el.scrollTop = top;
  else if (el.scrollTop + el.clientHeight < bottom) el.scrollTop = bottom - el.clientHeight;
}
