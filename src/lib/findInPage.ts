import { squash } from './messageSearch';

const HIGHLIGHT = 'iris-search-hit';

/** Matches the non-ASCII code units of JS `/\s/` so the cursor needs no per-character regex. */
function isNonAsciiSpace(code: number): boolean {
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** Every place below `root` that shows `phrase`, whatever elements and spaces it runs across. */
export function rangesOf(root: HTMLElement, phrase: string): Range[] {
  const needle = squash(phrase);
  if (!needle) return [];

  const nodes: Text[] = [];
  const ends: number[] = [];
  const parts: string[] = [];
  let total = 0;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const data = node.data;
    if (!data) continue;
    const squashed = squash(data);
    if (!squashed) continue;
    total += squashed.length;
    nodes.push(node);
    ends.push(total);
    parts.push(squashed);
  }

  if (total < needle.length) return [];
  const text = parts.length === 1 ? parts[0] : parts.join('');
  let hit = text.indexOf(needle);
  if (hit === -1) return [];

  // Map matched squashed indices back to (Text, UTF-16 offset) lazily with a single forward
  // cursor. Because hits are strictly increasing, each matched Text node is scanned at most once.
  let nodeIdx = -1;
  let nodeStart = 0;
  let rawIdx = 0;
  let curRaw = 0;
  let curSqEnd = 0;
  let curData = '';

  const locate = (pos: number): void => {
    if (nodeIdx === -1 || pos >= ends[nodeIdx]) {
      if (nodeIdx + 1 < ends.length && pos < ends[nodeIdx + 1]) {
        nodeIdx += 1;
      } else {
        let lo = nodeIdx + 1;
        let hi = ends.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (ends[mid] <= pos) lo = mid + 1;
          else hi = mid;
        }
        nodeIdx = lo;
      }
      nodeStart = nodeIdx === 0 ? 0 : ends[nodeIdx - 1];
      curData = nodes[nodeIdx].data;
      rawIdx = 0;
      curRaw = 0;
      curSqEnd = 0;
    }

    const localPos = pos - nodeStart;
    while (curSqEnd <= localPos && rawIdx < curData.length) {
      const code = curData.charCodeAt(rawIdx);
      if (code < 128) {
        if (code !== 32 && (code < 9 || code > 13)) {
          curRaw = rawIdx;
          curSqEnd += 1;
        }
      } else if (!isNonAsciiSpace(code)) {
        curRaw = rawIdx;
        // A few letters (e.g. U+0130 'İ') expand to multiple UTF-16 code units in lower-case;
        // every expanded unit maps back to the same source offset.
        curSqEnd += code === 0x0130 ? 2 : curData[rawIdx].toLowerCase().length;
      }
      rawIdx += 1;
    }
  };

  const ranges: Range[] = [];
  for (; hit !== -1; hit = text.indexOf(needle, hit + needle.length)) {
    const range = document.createRange();
    locate(hit);
    range.setStart(nodes[nodeIdx], curRaw);
    locate(hit + needle.length - 1);
    range.setEnd(nodes[nodeIdx], curRaw + 1);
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
