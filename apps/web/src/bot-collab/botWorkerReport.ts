const TECHNICAL_SENTENCE =
  /\b[0-9a-f]{7,40}\b|\b(?:rebase[sd]?|cherry-pick|fast-forward|pre-commit|typecheck|lint|worktree|detached|git|sha|hook|commits?|branch|merge[sd]?|main)\b|变基|钩子|提交|分支|\bvp\s|\b[a-z]+:[a-z]+\b|[\w.-]+\/[\w./-]+|\.(?:tsx?|jsx?|json|md|mjs|css|rs|py)\b/i;

/**
 * The owner-facing words of a worker report. The worker writes its summary for the Bot, so
 * sentences about commits, SHAs, rebases or checks are dropped; what is left is the outcome.
 */
export function readableWorkerReport(
  ...sources: ReadonlyArray<string | null>
): ReadonlyArray<string> | null {
  for (const source of sources) {
    if (!source) continue;
    const sentences = source
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/[`*_#>]/g, "")
      .split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/)
      .map((part) => part.replace(/^[-•\d.)\s]+/, "").trim())
      .filter((part) => part.length > 0 && !TECHNICAL_SENTENCE.test(part));
    const picked: string[] = [];
    let length = 0;
    for (const sentence of sentences.slice(0, 3)) {
      if (picked.length > 0 && length + sentence.length > 220) break;
      picked.push(sentence);
      length += sentence.length;
    }
    if (picked.length > 0) return picked;
  }
  return null;
}
