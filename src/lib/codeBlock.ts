/**
 * The code of a code block, as it is on screen. Copy, "Send to terminal" and "Save as file" all
 * take it from here, so what they use is what the reader saw.
 */
export function codeBlockText(block: Element | null | undefined): string | null {
  return block?.querySelector(':scope > pre > code')?.textContent ?? null;
}
