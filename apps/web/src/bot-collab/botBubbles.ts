const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s/;
const HEADING = /^\s{0,3}#{1,6}\s/;

/**
 * A Bot's reply cut at paragraph breaks, one short bubble each. Fenced code keeps its blank lines,
 * a list stays whole, and a line that introduces what follows ("…:") stays with it.
 */
export function splitBotBubbles(text: string): ReadonlyArray<string> {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0] ?? null;
    if (marker !== null) fence = fence === null ? marker : fence === marker ? null : fence;
    if (fence === null && marker === null && line.trim() === "") {
      if (current.length > 0) blocks.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current.join("\n"));

  const bubbles: string[] = [];
  let joinNext = false;
  for (const block of blocks) {
    const previous = bubbles.at(-1);
    const continuesList =
      previous !== undefined &&
      LIST_ITEM.test(block) &&
      LIST_ITEM.test(previous.split("\n").at(-1) ?? "");
    if (previous !== undefined && (joinNext || continuesList)) {
      bubbles[bubbles.length - 1] = `${previous}\n\n${block}`;
    } else {
      bubbles.push(block);
    }
    const lastLine = block.split("\n").at(-1)?.trimEnd() ?? "";
    joinNext = HEADING.test(block) && !block.includes("\n") ? true : /[:：]$/.test(lastLine);
  }
  return bubbles.length > 0 ? bubbles : [text];
}
