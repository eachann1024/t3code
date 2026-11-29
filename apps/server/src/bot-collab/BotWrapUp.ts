import type { BotItemRecord, BotTaskRecord } from "./types.ts";

/**
 * Folds a Bot's conversation by Item: runs of closed Items become one result card each; open Items,
 * unowned runs and the latest turns stay word for word. The rebuild is a fresh-context run, so the
 * old runs stay readable in the thread but never reach the provider again.
 */

/** Below this many foldable tokens a rebuild costs a cold prompt cache for little saving. */
export const WRAP_UP_FOLD_MIN_TOKENS = 20_000;
/** The latest runs always stay word for word. */
const WRAP_UP_RECENT_RUNS = 4;
/** Message ids the wrap-up sends, so its own turns never count as work or trigger another wrap-up. */
export const WRAP_UP_PROMPT_MESSAGE_PREFIX = "bot-msg:wrap-up:";
export const WRAP_UP_REBUILD_MESSAGE_PREFIX = "bot-msg:wrap-up-rebuild:";
const CONTINUE_ITEM_MESSAGE_PREFIX = "bot-msg:continue-item:";
const MAX_VERBATIM_MESSAGE_CHARS = 6_000;
const MAX_CARD_LINE_CHARS = 400;

export type WrapUpMode = "full" | "soft";
export type WrapUpReason =
  | "last_item_closed"
  | "memory_upkeep"
  | "context_threshold"
  | "context_busy"
  | "manual";

export interface WrapUpRunInput {
  readonly id: string;
  readonly ordinal: number;
  readonly requestedAtMs: number;
  readonly userMessageId: string;
  readonly senderThreadId: string | null;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>;
  /** Characters of everything the run put into context: messages and tool activity. */
  readonly chars: number;
}

export interface WrapUpCardInput {
  readonly itemId: string;
  readonly conclusion?: string | undefined;
  readonly leftovers?: string | undefined;
  readonly keyResults?: ReadonlyArray<string> | undefined;
}

export interface WrapUpResultCard {
  readonly itemId: string;
  readonly number: number;
  readonly title: string;
  readonly state: "done" | "dropped";
  readonly conclusion: string;
  readonly commits: ReadonlyArray<string>;
  readonly changedFiles: ReadonlyArray<string>;
  readonly leftovers: string | null;
  readonly keyResults: ReadonlyArray<string>;
  /** Where the folded original lives in the Bot's own thread. */
  readonly runIds: ReadonlyArray<string>;
  readonly fromOrdinal: number | null;
  readonly toOrdinal: number | null;
  readonly foldedTokens: number;
}

export interface WrapUpFoldPlan {
  readonly cards: ReadonlyArray<WrapUpResultCard>;
  readonly keptOpen: ReadonlyArray<{
    readonly item: BotItemRecord;
    readonly runs: ReadonlyArray<WrapUpRunInput>;
  }>;
  readonly keptLoose: ReadonlyArray<WrapUpRunInput>;
  readonly recent: ReadonlyArray<WrapUpRunInput>;
  readonly foldableTokens: number;
}

const estimateTokens = (chars: number) => Math.ceil(chars / 4);

const isOpen = (item: BotItemRecord) => item.state !== "done" && item.state !== "dropped";

const clipLine = (text: string, max = MAX_CARD_LINE_CHARS) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/** Commit hashes a worker reported in its result, or the Bot wrote in the close note. */
function extractCommitHashes(...texts: ReadonlyArray<string | null | undefined>) {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(/(?<![0-9a-zA-Z])[0-9a-f]{7,40}(?![0-9a-zA-Z])/g)) {
      // A pure number is a count, not a hash.
      if (/[a-f]/.test(match[0])) found.add(match[0].slice(0, 10));
    }
  }
  return [...found].slice(0, 12);
}

/** The Items a run belongs to, from structured links only. */
function itemsForRun(input: {
  readonly run: WrapUpRunInput;
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly taskByWorkerThreadId: ReadonlyMap<string, BotTaskRecord>;
}): ReadonlyArray<BotItemRecord> {
  const { run, items } = input;
  if (run.userMessageId.startsWith(CONTINUE_ITEM_MESSAGE_PREFIX)) {
    const itemId = run.userMessageId.slice(CONTINUE_ITEM_MESSAGE_PREFIX.length).split(":")[0];
    const item = items.find((candidate) => candidate.id === itemId);
    if (item) return [item];
  }
  if (run.senderThreadId !== null) {
    const task = input.taskByWorkerThreadId.get(run.senderThreadId);
    if (task) {
      const linked = items.filter(
        (item) => item.workerTaskId === task.id || (item.workerTaskIds?.includes(task.id) ?? false),
      );
      if (linked.length > 0) return linked;
    }
  }
  return items.filter((item) => {
    const start = Date.parse(item.createdAt);
    const end = item.closedAt === null ? Number.POSITIVE_INFINITY : Date.parse(item.closedAt);
    return run.requestedAtMs >= start - 60_000 && run.requestedAtMs <= end;
  });
}

export function planFold(input: {
  readonly runs: ReadonlyArray<WrapUpRunInput>;
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly cardInputs: ReadonlyArray<WrapUpCardInput>;
}): WrapUpFoldPlan {
  const taskByWorkerThreadId = new Map<string, BotTaskRecord>();
  for (const task of input.tasks) {
    if (task.workerThreadId) taskByWorkerThreadId.set(task.workerThreadId, task);
  }
  const ordered = input.runs.toSorted((a, b) => a.ordinal - b.ordinal);
  const recent = ordered.slice(-WRAP_UP_RECENT_RUNS);
  const older = ordered.slice(0, Math.max(0, ordered.length - WRAP_UP_RECENT_RUNS));

  const closedRuns = new Map<string, Array<WrapUpRunInput>>();
  const openRuns = new Map<string, Array<WrapUpRunInput>>();
  const keptLoose: Array<WrapUpRunInput> = [];
  for (const run of older) {
    const owners = itemsForRun({ run, items: input.items, taskByWorkerThreadId });
    const open = owners.filter(isOpen);
    if (open.length > 0) {
      // Open work keeps its whole trail, even where a closed Item overlaps it.
      for (const item of open) openRuns.set(item.id, [...(openRuns.get(item.id) ?? []), run]);
    } else if (owners.length > 0) {
      // A run shared by closed Items folds into the one that opened last before it.
      const owner = owners.toSorted(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
      )[0]!;
      closedRuns.set(owner.id, [...(closedRuns.get(owner.id) ?? []), run]);
    } else {
      keptLoose.push(run);
    }
  }

  const cardInputById = new Map(input.cardInputs.map((card) => [card.itemId, card]));
  const tasksByItem = (item: BotItemRecord) => {
    const ids = new Set(item.workerTaskIds ?? (item.workerTaskId ? [item.workerTaskId] : []));
    return input.tasks.filter((task) => ids.has(task.id));
  };
  const cards: Array<WrapUpResultCard> = [];
  let foldableTokens = 0;
  for (const item of input.items) {
    const runs = closedRuns.get(item.id);
    if (!runs || runs.length === 0 || isOpen(item)) continue;
    const tasks = tasksByItem(item);
    const extra = cardInputById.get(item.id);
    const tokens = estimateTokens(runs.reduce((sum, run) => sum + run.chars, 0));
    foldableTokens += tokens;
    const conclusion =
      extra?.conclusion?.trim() ||
      item.closeNote?.trim() ||
      tasks.map((task) => task.summary ?? "").find((summary) => summary.trim()) ||
      (item.state === "dropped" ? "Dropped." : "Done.");
    cards.push({
      itemId: item.id,
      number: item.number,
      title: item.title,
      state: item.state === "dropped" ? "dropped" : "done",
      conclusion: clipLine(conclusion, 600),
      commits: extractCommitHashes(
        ...tasks.map((task) => task.mergedCommitSha ?? null),
        item.closeNote,
        ...tasks.flatMap((task) => [task.summary, task.result]),
      ),
      changedFiles: [...new Set(tasks.flatMap((task) => task.changedFiles))].slice(0, 30),
      leftovers: extra?.leftovers?.trim() ? clipLine(extra.leftovers) : null,
      keyResults: (extra?.keyResults ?? [])
        .map((line) => clipLine(line))
        .filter(Boolean)
        .slice(0, 8),
      runIds: runs.map((run) => run.id),
      fromOrdinal: runs[0]?.ordinal ?? null,
      toOrdinal: runs.at(-1)?.ordinal ?? null,
      foldedTokens: tokens,
    });
  }
  return {
    cards: cards.toSorted((a, b) => a.number - b.number),
    keptOpen: input.items
      .filter((item) => isOpen(item) && (openRuns.get(item.id)?.length ?? 0) > 0)
      .map((item) => ({ item, runs: openRuns.get(item.id)! })),
    keptLoose,
    recent,
    foldableTokens,
  };
}

function renderRun(run: WrapUpRunInput): string {
  return run.messages
    .filter((message) => message.text.trim().length > 0)
    .map((message) => {
      const who = message.role === "assistant" ? "You" : "Owner/system";
      const text =
        message.text.length > MAX_VERBATIM_MESSAGE_CHARS
          ? `${message.text.slice(0, MAX_VERBATIM_MESSAGE_CHARS)}\n…(cut; full text in the thread)`
          : message.text;
      return `**${who}:** ${text}`;
    })
    .join("\n\n");
}

function renderCard(card: WrapUpResultCard): string {
  const lines = [
    `### #${card.number} ${card.title} (${card.state})`,
    `- Conclusion: ${card.conclusion}`,
    card.commits.length > 0 ? `- Commits: ${card.commits.join(", ")}` : null,
    card.changedFiles.length > 0 ? `- Files: ${card.changedFiles.join(", ")}` : null,
    card.leftovers ? `- Leftovers: ${card.leftovers}` : null,
    ...card.keyResults.map((line) => `- Key: ${line}`),
    card.fromOrdinal !== null
      ? `- Original: turns ${card.fromOrdinal}–${card.toOrdinal} of this thread (${card.runIds.length} turns, ~${card.foldedTokens} tokens)`
      : null,
  ];
  return lines.filter((line): line is string => line !== null).join("\n");
}

/** The prompt of the fresh-context run that replaces the Bot's conversation. */
export function buildRebuildPrompt(input: {
  readonly botName: string;
  readonly threadId: string;
  readonly nowIso: string;
  readonly plan: WrapUpFoldPlan;
  readonly openItems: ReadonlyArray<BotItemRecord>;
  readonly activeTasks: ReadonlyArray<BotTaskRecord>;
  readonly recentCommits: ReadonlyArray<string>;
  readonly next: string | null;
}): string {
  const { plan } = input;
  const sections: Array<string> = [
    `[Context rebuilt · ${input.nowIso}]`,
    `You are "${input.botName}". T3 folded the finished Items of this conversation into result cards to keep it small. Nothing was deleted: every earlier turn is still in this thread (threadId: ${input.threadId}); read it with \`t3_thread_read\` or search it when a card is not enough.`,
    "",
    "## Finished Items (result cards)",
    plan.cards.length === 0 ? "(none folded)" : plan.cards.map(renderCard).join("\n\n"),
    "",
    "## Open Items",
    input.openItems.length === 0
      ? "(none)"
      : input.openItems
          .map((item) => {
            const head = `### #${item.number} ${item.title} (${item.state}${item.waitingReason ? `; waiting on: ${item.waitingReason}` : ""}${item.workerTaskId ? `; worker task ${item.workerTaskId}` : ""})`;
            const trail = plan.keptOpen.find((entry) => entry.item.id === item.id);
            return trail ? `${head}\n\n${trail.runs.map(renderRun).join("\n\n")}` : head;
          })
          .join("\n\n"),
  ];
  if (input.activeTasks.length > 0) {
    sections.push(
      "",
      "## Workers still running",
      ...input.activeTasks.map((task) => `- ${task.id} (${task.status}): ${task.title}`),
    );
  }
  if (plan.keptLoose.length > 0) {
    sections.push("", "## Other earlier conversation (verbatim)", ...plan.keptLoose.map(renderRun));
  }
  if (input.recentCommits.length > 0) {
    sections.push("", "## Recent commits", ...input.recentCommits.map((line) => `- ${line}`));
  }
  if (input.next?.trim()) sections.push("", "## Next", input.next.trim());
  sections.push(
    "",
    "## Latest turns (verbatim)",
    plan.recent.length === 0 ? "(none)" : plan.recent.map(renderRun).join("\n\n"),
    "",
    'Nothing to do now: reply only "OK" and wait for your owner.',
  );
  return sections.join("\n");
}

/** Asks the Bot to do the steps only it can judge, then call `bot_wrap_up` for the code checks. */
export function buildWrapUpPrompt(input: {
  readonly mode: WrapUpMode;
  readonly reason: WrapUpReason;
  readonly nowIso: string;
}): string {
  const head = `[Wrap-up · ${input.reason} · ${input.nowIso}]`;
  if (input.mode === "soft") {
    return [
      head,
      "Your context is nearly full while workers still run. Do not start new work and do not touch open Items.",
      "1. Save to memory (`bot_memory`) any lasting preference or decision your owner stated that is not saved yet.",
      '2. Call `bot_wrap_up` with `{ mode: "soft", memorySaved: true, next: <one or two lines on what you are waiting for> }`.',
      "Keep your reply to one short line.",
    ].join("\n");
  }
  return [
    head,
    "Wrap up before your conversation is folded. Go in order and stop at the first step you cannot finish:",
    "1. Acceptance: `bot_wrap_up` automatically verifies every finished worker's recorded merge commit SHA on the target branch and pre-commit hook exit status (and post-merge check/install runs automatically per repo config when a repo's batch drains). Check `bot_status` only if you want to inspect the current desktop running/staged/main SHA or open failures.",
    "2. No patch may be left unapplied.",
    "3. Each repository you are responsible for has no uncommitted change, or an Item in `waiting` whose reason names the repository and why.",
    "4. Clean finished workers with `bot_cleanup`.",
    "5. Close settled Items with a one- or two-line conclusion (`bot_item` close `note`); every open Item needs a running worker or a waiting reason.",
    "6. Save your owner's new preferences and decisions with `bot_memory`.",
    '7. Call `bot_wrap_up` with `{ mode: "full", memorySaved: true, repos: [<absolute repo paths you are responsible for>], cards: [{ itemId, leftovers?, keyResults? }] (only to add what the close note lacks), next: <what comes next> }`. It verifies steps 1–5 from recorded receipts in code and folds the conversation once this turn ends.',
    "If it reports a failure, fix what you can and call it once more; otherwise tell your owner in one line what blocks the wrap-up.",
  ].join("\n");
}

/** Plain helpers, so Effect code never calls the throwing JSON globals itself. */
export const jsonLength = (value: unknown): number => {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
};

export const encodePayload = (value: unknown): string => JSON.stringify(value);

export const parseJsonObject = (raw: string | null): Record<string, unknown> | null => {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};
