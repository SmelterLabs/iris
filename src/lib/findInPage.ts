import { squash } from './messageSearch';

const HIGHLIGHT = 'iris-search-hit';

/** Every place below `root` that shows `phrase`, whatever elements and spaces it runs across. */
export function rangesOf(root: HTMLElement, phrase: string): Range[] {
  const needle = squash(phrase);
  if (!needle) return [];
  let text = '';
  const at: { node: Text; offset: number }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    for (let offset = 0; offset < node.data.length; offset += 1) {
      const char = squash(node.data[offset]);
      // A few letters have a longer lower-case form; each part points at the same letter.
      for (const part of char) {
        text += part;
        for (let unit = 0; unit < part.length; unit += 1) at.push({ node, offset });
      }
    }
  }
  const ranges: Range[] = [];
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) {
    const range = document.createRange();
    const [start, end] = [at[i], at[i + needle.length - 1]];
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset + 1);
    ranges.push(range);
  }
  return ranges;
}

/** Colour the ranges where the webview can (`::highlight` in glass.css); returns the undo. */
export function highlightRanges(ranges: Range[]): () => void {
  if (ranges.length === 0 || typeof Highlight === 'undefined' || !CSS.highlights) return () => {};
  const highlight = new Highlight(...ranges);
  CSS.highlights.set(HIGHLIGHT, highlight);
  return () => {
    if (CSS.highlights.get(HIGHLIGHT) === highlight) CSS.highlights.delete(HIGHLIGHT);
  };
}
