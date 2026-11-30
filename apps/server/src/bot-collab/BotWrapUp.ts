import {
  BOT_WRAP_UP_BUSY_PERCENT,
  ContextHandoffId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";

import type { BotItemRecord, BotRecord, BotTaskRecord } from "./types.ts";

/**
 * Folds a Bot's conversation by Item: runs of closed Items become one result card each; open Items,
 * unowned runs and the latest turns stay in the handoff. Original turns stay readable in the
 * thread. Automatic folds supply the handoff when the next real turn starts.
 */

/** Below this many foldable tokens a rebuild costs a cold prompt cache for little saving. */
export const WRAP_UP_FOLD_MIN_TOKENS = 20_000;
/** The latest runs always stay word for word. */
const WRAP_UP_RECENT_RUNS = 4;
/** Message ids the wrap-up sends, so its own turns never count as work or trigger another wrap-up. */
export const WRAP_UP_PROMPT_MESSAGE_PREFIX = "bot-msg:wrap-up:";
export const WRAP_UP_REBUILD_MESSAGE_PREFIX = "bot-msg:wrap-up-rebuild:";
const WRAP_UP_HANDOFF_PREFIX = "bot-wrap-up:";

export const wrapUpHandoffId = (recordId: string, runId: string) =>
  ContextHandoffId.make(`${WRAP_UP_HANDOFF_PREFIX}${recordId}:${runId}`);

export const wrapUpRecordId = (handoffId: ContextHandoffId | null): string | null =>
  handoffId?.startsWith(WRAP_UP_HANDOFF_PREFIX)
    ? (handoffId.slice(WRAP_UP_HANDOFF_PREFIX.length).split(":", 1)[0] ?? null)
    : null;
const CONTINUE_ITEM_MESSAGE_PREFIX = "bot-msg:continue-item:";
const MAX_VERBATIM_MESSAGE_CHARS = 2_000;
/** A rebuild or handoff stays flat: a few one-line cards, never an earlier handoff's text. */
const MAX_REBUILD_CARDS = 8;
const MAX_CARD_CONCLUSION_CHARS = 80;
/** Word-for-word turns (latest, and open or unowned work) are each capped, newest first. */
const MAX_RECENT_SECTION_CHARS = 6_000;
const MAX_KEPT_SECTION_CHARS = 5_000;
/** What a single turn is cut to when even the newest one alone would overspend its section. */
const MAX_TIGHT_MESSAGE_CHARS = 700;
const MAX_HANDOFF_HISTORY_CHARS = 9_000;
const MAX_HANDOFF_ACTIVITY_ITEMS = 12;
const MAX_RECENT_COMMIT_LINES = 6;
const MAX_ACTIVITY_REFS = 6;
const MAX_CARD_LINE_CHARS = 400;
const MAX_SUMMARY_CHARS = 800;

export type WrapUpMode = "full" | "soft";
export type WrapUpReason =
  | "last_item_closed"
  | "item_closed"
  | "memory_upkeep"
  | "context_threshold"
  | "context_busy"
  | "manual";

export interface WrapUpRunInput {
  readonly id: string;
  readonly ordinal: number;
  readonly userMessageId: string;
  readonly senderThreadId: string | null;
  readonly previousHandoff?: string | undefined;
  /** Whether the turn ended normally; a failed or interrupted turn may hold something unfinished. */
  readonly completed: boolean;
  /** The prompt came from the owner, so the turn must have answered it before it can fold. */
  readonly ownerPrompt: boolean;
  /** The turn produced a written reply. */
  readonly replied: boolean;
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly text: string;
    /** Readable references (name, type, id) of the files and images the message carried. */
    readonly attachments: ReadonlyArray<string>;
  }>;
  /** Readable references of the run's tool activity (commands, edits, searches) with item ids. */
  readonly activity: ReadonlyArray<string>;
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
  /** Older turns that belong to no Item, answered and ended, folded to a reference only. */
  readonly looseFolded: ReadonlyArray<WrapUpRunInput>;
  readonly recent: ReadonlyArray<WrapUpRunInput>;
  readonly foldableTokens: number;
}

export interface WrapUpLooseRuns {
  readonly runIds: ReadonlyArray<string>;
  readonly fromOrdinal: number;
  readonly toOrdinal: number;
  readonly foldedTokens: number;
}

const estimateTokens = (chars: number) => Math.ceil(chars / 4);

const isOpen = (item: BotItemRecord) => item.state !== "done" && item.state !== "dropped";

const clipLine = (text: string, max = MAX_CARD_LINE_CHARS) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/** A readable reference to one tool step of a kept turn; messages and reasoning are not tools. */
export function describeActivityItem(item: OrchestrationV2TurnItem): string | null {
  const ref = (label: string) => `${clipLine(label, 120)} [item ${item.id}]`;
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "notification":
    case "checkpoint":
      return null;
    case "command_execution":
      return ref(
        `ran \`${item.input}\`${item.exitCode !== undefined && item.exitCode !== 0 ? ` (exit ${item.exitCode})` : ""}`,
      );
    case "file_change":
      return ref(`edited ${item.fileName}`);
    case "file_search":
      return ref(`searched files${item.pattern ? ` for ${item.pattern}` : ""}`);
    case "web_search":
      return ref(
        `searched the web${item.patterns?.length ? ` for ${item.patterns.join(", ")}` : ""}`,
      );
    default:
      return ref(item.title ? `${item.type}: ${item.title}` : item.type);
  }
}

/**
 * Commit hashes: the recorded merge commits as they are, plus hashes a worker or the Bot wrote in
 * prose. A prose hash must stand alone, so the hex inside `bottask_55f1945d…`, UUIDs or file names
 * is never taken, and it must hold a digit so words such as "defaced" are not commits.
 */
function extractCommitHashes(
  trusted: ReadonlyArray<string | null | undefined>,
  texts: ReadonlyArray<string | null | undefined>,
) {
  const found = new Set<string>();
  for (const sha of trusted) {
    if (sha && /^[0-9a-f]{7,40}$/i.test(sha.trim()))
      found.add(sha.trim().toLowerCase().slice(0, 10));
  }
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(
      /(?<![0-9a-zA-Z_\-./])[0-9a-f]{7,40}(?![0-9a-zA-Z_-]|\.[0-9a-zA-Z])/g,
    )) {
      if (/[a-f]/.test(match[0]) && /[0-9]/.test(match[0])) found.add(match[0].slice(0, 10));
    }
  }
  return [...found].slice(0, 12);
}

/**
 * The Items a run belongs to, from persisted links only: a continue-Item prompt, a recorded
 * Item/run link (Item tools, dispatch), or a worker's message about a task linked to the Item.
 * A run with none stays word for word; timing alone never folds it.
 */
function itemsForRun(input: {
  readonly run: WrapUpRunInput;
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly taskIdsByWorkerThreadId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly linkedItemIdsByRun: ReadonlyMap<string, ReadonlySet<string>>;
}): ReadonlyArray<BotItemRecord> {
  const { run, items } = input;
  const ids = new Set(input.linkedItemIdsByRun.get(run.id) ?? []);
  if (run.userMessageId.startsWith(CONTINUE_ITEM_MESSAGE_PREFIX)) {
    const itemId = run.userMessageId.slice(CONTINUE_ITEM_MESSAGE_PREFIX.length).split(":")[0];
    if (itemId) ids.add(itemId);
  }
  const taskIds =
    run.senderThreadId === null ? undefined : input.taskIdsByWorkerThreadId.get(run.senderThreadId);
  return items.filter(
    (item) => ids.has(item.id) || itemWorkerTaskIds(item).some((id) => taskIds?.has(id)),
  );
}

export function planFold(input: {
  readonly runs: ReadonlyArray<WrapUpRunInput>;
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly itemRunLinks: ReadonlyArray<{ readonly itemId: string; readonly runId: string }>;
  readonly cardInputs: ReadonlyArray<WrapUpCardInput>;
  /** Also fold older turns that belong to no Item; only when nothing of the Bot is in flight. */
  readonly foldLoose?: boolean | undefined;
}): WrapUpFoldPlan {
  const taskIdsByWorkerThreadId = new Map<string, Set<string>>();
  for (const task of input.tasks) {
    if (task.workerThreadId === null) continue;
    const ids = taskIdsByWorkerThreadId.get(task.workerThreadId) ?? new Set<string>();
    ids.add(task.id);
    taskIdsByWorkerThreadId.set(task.workerThreadId, ids);
  }
  const linkedItemIdsByRun = new Map<string, Set<string>>();
  for (const link of input.itemRunLinks) {
    const ids = linkedItemIdsByRun.get(link.runId) ?? new Set<string>();
    ids.add(link.itemId);
    linkedItemIdsByRun.set(link.runId, ids);
  }
  // An earlier rebuild is never carried: its cards are rebuilt from the Items, its turns are in the thread.
  const ordered = input.runs
    .filter((run) => !run.userMessageId.startsWith(WRAP_UP_REBUILD_MESSAGE_PREFIX))
    .toSorted((a, b) => a.ordinal - b.ordinal);
  const recent = ordered.slice(-WRAP_UP_RECENT_RUNS);
  const older = ordered.slice(0, Math.max(0, ordered.length - WRAP_UP_RECENT_RUNS));

  const closedRuns = new Map<string, Array<WrapUpRunInput>>();
  const openRuns = new Map<string, Array<WrapUpRunInput>>();
  const keptLoose: Array<WrapUpRunInput> = [];
  const looseFolded: Array<WrapUpRunInput> = [];
  for (const run of older) {
    const owners = itemsForRun({
      run,
      items: input.items,
      taskIdsByWorkerThreadId,
      linkedItemIdsByRun,
    });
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
    } else if (input.foldLoose === true && isLooseFoldable(run)) {
      looseFolded.push(run);
    } else {
      keptLoose.push(run);
    }
  }

  const cardInputById = new Map(input.cardInputs.map((card) => [card.itemId, card]));
  const tasksByItem = (item: BotItemRecord) => {
    const ids = new Set(itemWorkerTaskIds(item));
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
        tasks.map((task) => task.mergedCommitSha),
        [item.closeNote, ...tasks.flatMap((task) => [task.summary, task.result])],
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
    looseFolded,
    recent,
    foldableTokens:
      foldableTokens + estimateTokens(looseFolded.reduce((sum, run) => sum + run.chars, 0)),
  };
}

/** An owner's message that got no reply, or a turn that did not end normally, is never folded away. */
const isLooseFoldable = (run: WrapUpRunInput) => run.completed && (!run.ownerPrompt || run.replied);

const looseRunsOf = (plan: WrapUpFoldPlan): WrapUpLooseRuns | undefined => {
  const runs = plan.looseFolded;
  if (runs.length === 0) return undefined;
  return {
    runIds: runs.map((run) => run.id),
    fromOrdinal: runs[0]!.ordinal,
    toOrdinal: runs.at(-1)!.ordinal,
    foldedTokens: estimateTokens(runs.reduce((sum, run) => sum + run.chars, 0)),
  };
};

const clipMessage = (text: string, max: number, messageId: string) =>
  text.length > max
    ? `${text.slice(0, max)}\n…(cut at ${max} of ${text.length} characters; read message ${messageId} in full with \`t3_thread_read\`)`
    : text;

/** A kept turn: its text plus references to everything the text alone does not carry. */
function renderRun(run: WrapUpRunInput, messageMax = MAX_VERBATIM_MESSAGE_CHARS): string {
  const head = `#### Turn ${run.ordinal} · run ${run.id}`;
  const parts = run.messages
    .filter((message) => message.text.trim().length > 0 || message.attachments.length > 0)
    .map((message) => {
      const who = message.role === "assistant" ? "You" : "Owner/system";
      const files =
        message.attachments.length > 0 ? `\n(Attachments: ${message.attachments.join("; ")})` : "";
      // A wrap-up prompt only repeats steps T3 already knows; its outcome is in the turn's reply.
      const body = message.id.startsWith(WRAP_UP_PROMPT_MESSAGE_PREFIX)
        ? `${message.text.split("\n")[0] ?? ""} (steps omitted)`
        : clipMessage(message.text, messageMax, message.id);
      return `**${who}**: ${body}${files}`;
    });
  if (run.activity.length > 0) {
    const shown = run.activity.slice(0, MAX_ACTIVITY_REFS);
    const more = run.activity.length - shown.length;
    parts.push(
      `_Tool activity (full input and output in the thread): ${shown.join("; ")}${more > 0 ? `; +${more} more` : ""}_`,
    );
  }
  return [head, ...parts].join("\n\n");
}

/** Turns newest first until the budget is spent; older ones are only counted, they stay in the thread. */
function renderRunsWithin(runs: ReadonlyArray<WrapUpRunInput>, budget: number): Array<string> {
  const shown: Array<string> = [];
  let used = 0;
  let index = runs.length;
  while (index > 0) {
    let text = renderRun(runs[index - 1]!);
    if (shown.length === 0 && text.length > budget) {
      text = renderRun(runs[index - 1]!, MAX_TIGHT_MESSAGE_CHARS);
    }
    if (shown.length > 0 && used + text.length > budget) break;
    shown.unshift(text);
    used += text.length;
    index -= 1;
  }
  if (index > 0) {
    shown.unshift(
      `(${index} earlier turn${index === 1 ? "" : "s"} not shown: turns ${runs[0]!.ordinal}–${runs[index - 1]!.ordinal}; read with \`t3_thread_read\`)`,
    );
  }
  return shown;
}

/** One line per finished Item: number, title, a short conclusion and at most one commit. */
function renderCardLine(input: {
  readonly item: BotItemRecord;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly cardInput: WrapUpCardInput | undefined;
}): string {
  const { item, tasks } = input;
  // T3's automatic close note only lists the worker summaries, which are the better line.
  const closeNote = item.closeNote
    ?.replace(/^Closed automatically: every linked worker finished\.\s*/, "")
    .replace(/bottask_[0-9a-f]+ \w+: /g, "")
    .trim();
  const conclusion =
    input.cardInput?.conclusion?.trim() ||
    closeNote ||
    tasks.map((task) => task.summary ?? "").find((summary) => summary.trim()) ||
    (item.state === "dropped" ? "Dropped." : "Done.");
  const commit = extractCommitHashes(
    tasks.map((task) => task.mergedCommitSha),
    [item.closeNote],
  )[0];
  return `- #${item.number} ${clipLine(item.title, 60)}${item.state === "dropped" ? " (dropped)" : ""}: ${clipLine(conclusion, MAX_CARD_CONCLUSION_CHARS)}${commit ? ` (${commit})` : ""}`;
}

/** The newest finished Items as one-line cards, from the Items themselves; older ones are only counted. */
function flatCardLines(input: {
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly cardInputs: ReadonlyArray<WrapUpCardInput>;
}): { readonly lines: ReadonlyArray<string>; readonly older: number } {
  const closed = input.items
    .filter((item) => !isOpen(item))
    .toSorted((a, b) => a.number - b.number);
  const shown = closed.slice(-MAX_REBUILD_CARDS);
  const cardInputById = new Map(input.cardInputs.map((card) => [card.itemId, card]));
  return {
    lines: shown.map((item) => {
      const ids = new Set(itemWorkerTaskIds(item));
      return renderCardLine({
        item,
        tasks: input.tasks.filter((task) => ids.has(task.id)),
        cardInput: cardInputById.get(item.id),
      });
    }),
    older: closed.length - shown.length,
  };
}

const olderCardsLine = (older: number) =>
  `(${older} earlier finished Item${older === 1 ? "" : "s"}: read with \`t3_thread_read\` or \`bot_item\` list)`;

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

/** What the worker model reads to write the summary: only what code already knows about the folded Items. */
function buildFoldSummaryPrompt(input: {
  readonly cards: ReadonlyArray<WrapUpResultCard>;
  readonly commits: ReadonlyArray<string>;
  readonly next: string | null;
}): string {
  const items = input.cards.map((card) =>
    [
      `#${card.number} ${clipLine(card.title, 120)} (${card.state})`,
      `Conclusion: ${clipLine(card.conclusion, 600)}`,
      card.commits.length > 0 ? `Commits: ${card.commits.join(", ")}` : null,
      card.leftovers ? `Leftovers: ${card.leftovers}` : null,
      ...card.keyResults.map((line) => `Key result: ${line}`),
    ]
      .filter((line): line is string => line !== null)
      .join("\n"),
  );
  return [
    "You write the wrap-up note of an assistant that just finished a batch of work items. The note replaces the detailed conversation, so a reader who sees nothing else must know what happened.",
    "Write 2 to 5 short sentences of plain prose: what was done, how it ended, and what is left over (say so if nothing is). Name item numbers and commit hashes only where they help. No headings, lists or markdown. Write in the language the conclusions are written in.",
    "",
    "<finished_items>",
    items.join("\n\n"),
    "</finished_items>",
    ...(input.commits.length > 0
      ? [
          "<recent_commits>",
          input.commits
            .slice(0, MAX_RECENT_COMMIT_LINES)
            .map((line) => clipLine(line, 120))
            .join("\n"),
          "</recent_commits>",
        ]
      : []),
    ...(input.next ? [`<next>${clipLine(input.next, 300)}</next>`] : []),
  ].join("\n");
}

export const clipSummary = (text: string) => {
  const flat = text
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return flat.length <= MAX_SUMMARY_CHARS ? flat : `${flat.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
};

export function wrapUpUserText(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "context" | "attachments">,
): string {
  const text = projectComposerContextForProvider({
    text: message.text,
    records: message.context?.records ?? [],
  });
  if (message.attachments.length === 0) return text;
  const files = message.attachments.map((attachment) => `${attachment.name} (${attachment.id})`);
  return `${text}\nAttachments: ${files.join(", ")}`;
}

/** Thread, run and provider ids repeat on every line and cost more than the text; an item id shows only where it is needed. */
const renderHandoffMessage = (message: OrchestrationV2HistoricalMessage) =>
  `[Historical ${message.role === "user" ? "owner/system" : "you"}${message.kind === "user_message" || message.kind === "assistant_message" ? "" : `; ${message.kind}`}]\n${message.text}`;

/** The newest items within a character budget; tool steps are the first to go. */
function capHandoffHistory(history: ReadonlyArray<OrchestrationV2HistoricalMessage>) {
  const activityIndexes = history.flatMap((message, index) =>
    message.kind !== "user_message" &&
    message.kind !== "assistant_message" &&
    message.kind !== "proposed_plan" &&
    message.kind !== "error"
      ? [index]
      : [],
  );
  const droppedActivity = new Set(activityIndexes.slice(0, -MAX_HANDOFF_ACTIVITY_ITEMS));
  const kept: Array<OrchestrationV2HistoricalMessage> = [];
  let used = 0;
  let omitted = droppedActivity.size;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    if (droppedActivity.has(index)) continue;
    const text =
      message.text.length > MAX_VERBATIM_MESSAGE_CHARS
        ? `${message.text.slice(0, MAX_VERBATIM_MESSAGE_CHARS)}\n…(cut at ${MAX_VERBATIM_MESSAGE_CHARS} of ${message.text.length} characters; read item ${message.itemId} in full with \`t3_thread_read\`)`
        : message.text;
    if (kept.length > 0 && used + text.length > MAX_HANDOFF_HISTORY_CHARS) {
      omitted += index + 1 - [...droppedActivity].filter((dropped) => dropped <= index).length;
      break;
    }
    kept.unshift({ ...message, text });
    used += text.length;
  }
  return { messages: kept, omitted };
}

export function renderFoldedItemContext(
  payload: WrapUpPayload,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): string {
  const prompts = new Map(
    messages.flatMap((message) =>
      message.role === "user" && message.nodeId !== null
        ? [[message.nodeId, message] as const]
        : [],
    ),
  );
  const history: Array<OrchestrationV2HistoricalMessage> = [];
  for (const item of items) {
    // An earlier handoff is never carried: the cards are rebuilt from the Items.
    if (item.type === "handoff") continue;
    if (
      item.type === "user_message" ||
      item.type === "assistant_message" ||
      item.type === "proposed_plan" ||
      item.type === "error"
    ) {
      const source = item.type === "user_message" ? { ...item, text: wrapUpUserText(item) } : item;
      const message = historicalMessage(source);
      if (message !== null) history.push(message);
      continue;
    }
    const prompt =
      item.type === "notification" && item.nodeId !== null ? prompts.get(item.nodeId) : undefined;
    const text = prompt !== undefined ? wrapUpUserText(prompt) : describeActivityItem(item);
    if (text == null) continue;
    history.push({
      role: prompt === undefined ? "assistant" : "user",
      text,
      threadId: item.threadId,
      runId: item.runId,
      itemId: item.id,
      providerThreadId: item.providerThreadId ?? null,
      status: item.status ?? "completed",
      kind: item.type,
    });
  }
  const capped = capHandoffHistory(history);
  const cards = [
    ...(payload.summary ? ["Summary of the folded work", payload.summary] : []),
    "Finished Items (original turns are still available with `t3_thread_read`)",
    payload.cardLines !== undefined
      ? [
          ...payload.cardLines,
          ...((payload.olderCards ?? 0) > 0 ? [olderCardsLine(payload.olderCards ?? 0)] : []),
        ].join("\n")
      : payload.cards.map(renderCard).join("\n\n"),
    ...(capped.omitted > 0
      ? [`(${capped.omitted} earlier turn items not shown; read them with \`t3_thread_read\`)`]
      : []),
    ...(payload.looseRuns
      ? [
          `(Turns ${payload.looseRuns.fromOrdinal}–${payload.looseRuns.toOrdinal} that belong to no Item were folded, ${payload.looseRuns.runIds.length} turns, ~${payload.looseRuns.foldedTokens} tokens; read them with \`t3_thread_read\`)`,
        ]
      : []),
    ...(payload.commits.length > 0
      ? [
          "Recent commits",
          payload.commits
            .slice(0, MAX_RECENT_COMMIT_LINES)
            .map((line) => clipLine(line, 120))
            .join("\n"),
        ]
      : []),
  ].join("\n\n");
  return [cards, ...capped.messages.map(renderHandoffMessage)].join("\n\n");
}

/** The prompt of the fresh-context run that replaces the Bot's conversation. */
export function buildRebuildPrompt(input: {
  readonly botName: string;
  readonly threadId: string;
  readonly nowIso: string;
  readonly plan: WrapUpFoldPlan;
  /** Every Item the Bot has, so the cards come from the Items and never from an earlier rebuild. */
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly cardInputs: ReadonlyArray<WrapUpCardInput>;
  readonly openItems: ReadonlyArray<BotItemRecord>;
  readonly activeTasks: ReadonlyArray<BotTaskRecord>;
  readonly recentCommits: ReadonlyArray<string>;
  readonly next: string | null;
  /** The worker model's short note on the folded work, when it wrote one. */
  readonly summary?: string | null | undefined;
}): string {
  const { plan } = input;
  const cards = flatCardLines(input);
  const sections: Array<string> = [
    `[Context rebuilt · ${input.nowIso}]`,
    `You are "${input.botName}". T3 folded the finished Items of this conversation. Nothing was deleted: every earlier turn, tool call and attachment is still in this thread (threadId: ${input.threadId}); read it with \`t3_thread_read\` when a line below is not enough.`,
    ...(input.summary ? ["", "## Summary of the folded work", input.summary] : []),
    "",
    "## Finished Items",
    cards.lines.length === 0 ? "(none)" : cards.lines.join("\n"),
  ];
  if (cards.older > 0) sections.push(olderCardsLine(cards.older));
  sections.push(
    "",
    "## Open Items",
    input.openItems.length === 0
      ? "(none)"
      : input.openItems
          .map(
            (item) =>
              `### #${item.number} ${item.title} (${item.state}${item.waitingReason ? `; waiting on: ${item.waitingReason}` : ""}${item.workerTaskId ? `; worker task ${item.workerTaskId}` : ""})`,
          )
          .join("\n"),
  );
  const keptRuns = [
    ...new Map(
      [...plan.keptOpen.flatMap((entry) => entry.runs), ...plan.keptLoose].map((run) => [
        run.id,
        run,
      ]),
    ).values(),
  ]
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .filter((run) => !plan.recent.some((recent) => recent.id === run.id));
  if (keptRuns.length > 0) {
    sections.push(
      "",
      "## Earlier turns of open or unfiled work (verbatim)",
      ...renderRunsWithin(keptRuns, MAX_KEPT_SECTION_CHARS),
    );
  }
  if (input.activeTasks.length > 0) {
    sections.push(
      "",
      "## Workers still running",
      ...input.activeTasks.map((task) => `- ${task.id} (${task.status}): ${task.title}`),
    );
  }
  if (input.recentCommits.length > 0) {
    sections.push(
      "",
      "## Recent commits",
      ...input.recentCommits
        .slice(0, MAX_RECENT_COMMIT_LINES)
        .map((line) => `- ${clipLine(line, 120)}`),
    );
  }
  if (input.next?.trim()) sections.push("", "## Next", clipLine(input.next, 600));
  sections.push(
    "",
    "## Latest turns (verbatim)",
    ...(plan.recent.length === 0
      ? ["(none)"]
      : renderRunsWithin(plan.recent, MAX_RECENT_SECTION_CHARS)),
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
    "Wrap up before your conversation is folded. Go in order:",
    "1. Acceptance: `bot_wrap_up` automatically verifies every finished worker's recorded merge commit SHA on the target branch and pre-commit hook exit status (and post-merge check/install runs automatically per repo config when a repo's batch drains). Check `bot_status` only if you want to inspect the current desktop running/staged/main SHA or open failures.",
    "2. No patch may be left unapplied.",
    "3. Each repository you or your workers touched has no uncommitted change, or an Item in `waiting` whose reason names the repository (its absolute path or folder name) and a changed file or the worker task id that holds the change. Your workers' repositories are checked automatically.",
    "4. Close settled Items with a one- or two-line conclusion (`bot_item` close `note`); every open Item needs a running worker or a waiting reason.",
    "5. Save your owner's new preferences and decisions with `bot_memory`.",
    '6. Call `bot_wrap_up` with `{ mode: "full", memorySaved: true, repos: [<absolute paths of other repos you are responsible for>], cards: [{ itemId, leftovers?, keyResults? }] (only to add what the close note lacks), next: <what comes next> }`. It verifies steps 1–5 from recorded receipts in code, reports every blocker at once (a check it cannot run counts as a blocker), cleans finished worker folders only when nothing blocks, and folds the conversation once this turn and any queued messages have ended.',
    "If it reports blockers, fix what you can and call it once more; otherwise tell your owner in one line what blocks the wrap-up.",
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

const parseJsonObject = (raw: string | null): Record<string, unknown> | null => {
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

export type WrapUpTrigger = "tool" | "auto";

export type WrapUpBlockerKind =
  | "idle"
  | "accept"
  | "merge"
  | "workspace"
  | "items"
  | "memory"
  | "history"
  | "workers";

export interface WrapUpBlocker {
  readonly kind: WrapUpBlockerKind;
  readonly message: string;
}

export interface WrapUpStep {
  readonly step: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface WrapUpRebuildRequest {
  readonly cards: ReadonlyArray<WrapUpCardInput>;
  readonly next: string | null;
  readonly repos: ReadonlyArray<string>;
  readonly attempts: number;
}

export interface WrapUpPayload {
  readonly mode: WrapUpMode;
  readonly reason: WrapUpReason;
  readonly cards: ReadonlyArray<WrapUpResultCard>;
  /** Older turns without an Item, kept only as a reference. */
  readonly looseRuns?: WrapUpLooseRuns | undefined;
  readonly foldableTokens: number;
  readonly beforeTokens: number | null;
  readonly afterTokens: number | null;
  readonly maxTokens: number | null;
  readonly estimated?: boolean | undefined;
  readonly commits: ReadonlyArray<string>;
  readonly openItemIds: ReadonlyArray<string>;
  readonly heads: Readonly<Record<string, string>>;
  /** The ref each head was read from, so the patrol checks that ref and not today's HEAD. */
  readonly headRefs?: Readonly<Record<string, string>> | undefined;
  readonly throughOrdinal?: number | undefined;
  /** A few sentences from the worker model on what the folded Items did; absent when it could not write one. */
  readonly summary?: string | undefined;
  /** The flat one-line cards of the newest finished Items, as the handoff carries them. */
  readonly cardLines?: ReadonlyArray<string> | undefined;
  readonly olderCards?: number | undefined;
  readonly request?: WrapUpRebuildRequest | undefined;
  readonly error: string | null;
}

export function readWrapUpPayload(detail: string | null): WrapUpPayload | null {
  return parseJsonObject(detail) as WrapUpPayload | null;
}

export interface WrapUpRepoScan {
  readonly roots: ReadonlyArray<string>;
  readonly unreadable: ReadonlyArray<string>;
  readonly targetRefByRoot: Readonly<Record<string, string>>;
}

export interface WrapUpInput {
  readonly botId: string;
  readonly mode: WrapUpMode;
  readonly memorySaved: boolean;
  readonly repos: ReadonlyArray<string>;
  readonly cards?: ReadonlyArray<WrapUpCardInput> | undefined;
  readonly next?: string | null | undefined;
  readonly trigger: WrapUpTrigger;
  /** Automatic runs only: run the repository and Item checks and report their blockers. */
  readonly inspect?: boolean | undefined;
  readonly foldLoose?: boolean | undefined;
  readonly reason?: WrapUpReason | undefined;
}

export interface WrapUpResult {
  readonly ok: boolean;
  readonly blockers: ReadonlyArray<WrapUpBlocker>;
  readonly steps: ReadonlyArray<WrapUpStep>;
  readonly fold: { readonly payload: WrapUpPayload; readonly now: string } | null;
  readonly message: string;
}

export interface WrapUpDeps {
  readonly nowMs: () => Effect.Effect<number>;
  readonly nowIso: () => Effect.Effect<string>;
  readonly getBot: (botId: string) => Effect.Effect<BotRecord | null>;
  readonly listTasksByCoordinator: (
    coordinatorThreadId: string,
  ) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
  readonly listItemsByBot: (botId: string) => Effect.Effect<ReadonlyArray<BotItemRecord>>;
  readonly activeTasksForBot: (bot: BotRecord) => Effect.Effect<ReadonlyArray<BotTaskRecord>>;
  readonly latestCompletedWrapUp: (botId: string) => Effect.Effect<{
    readonly createdAt: string;
    readonly next: string | null;
  } | null>;
  readonly repoRootsFor: (
    bot: BotRecord,
    extra: ReadonlyArray<string>,
  ) => Effect.Effect<WrapUpRepoScan>;
  readonly repoRootOfWorktree: (worktreePath: string) => Effect.Effect<string | null>;
  readonly gitIsAncestor: (
    cwd: string,
    commit: string,
    ref: string,
  ) => Effect.Effect<boolean | null>;
  readonly gitStatusPorcelain: (root: string) => Effect.Effect<string | null>;
  readonly readDirectory: (path: string) => Effect.Effect<ReadonlyArray<string> | null>;
  readonly pathBasename: (path: string) => string;
  readonly cleanupWorkerTask: (
    taskId: string,
  ) => Effect.Effect<
    | { readonly ok: true; readonly cleaned: boolean; readonly reason: string | null }
    | { readonly ok: false; readonly detail: string }
  >;
  readonly readFoldInputs: (bot: BotRecord) => Effect.Effect<{
    readonly runs: ReadonlyArray<WrapUpRunInput>;
    readonly items: ReadonlyArray<BotItemRecord>;
    readonly tasks: ReadonlyArray<BotTaskRecord>;
    readonly itemRunLinks: ReadonlyArray<{ readonly itemId: string; readonly runId: string }>;
  } | null>;
  readonly readContextUsage: (threadId: string) => Effect.Effect<{
    readonly used: number;
    readonly max: number | null;
    readonly percent: number | null;
    readonly estimated: boolean;
  } | null>;
  readonly requestedReasonForBot: (botId: string) => WrapUpReason | null;
  /** Asks the worker model for a short summary of what is about to fold; null when it cannot. */
  readonly summarizeFold?:
    | ((bot: BotRecord, prompt: string) => Effect.Effect<string | null>)
    | undefined;
  readonly recentCommitsFor: (
    roots: ReadonlyArray<string>,
    targetRefByRoot: Readonly<Record<string, string>>,
    sinceIso: string | null,
  ) => Effect.Effect<{
    readonly lines: ReadonlyArray<string>;
    readonly heads: Readonly<Record<string, string>>;
    readonly headRefs: Readonly<Record<string, string>>;
    readonly unreadable: ReadonlyArray<string>;
  }>;
}

const ACTIVE_TASK_STATUSES = new Set<BotTaskRecord["status"]>([
  "queued",
  "running",
  "waiting_reply",
  "waiting_gate",
  "stuck",
]);

const itemWorkerTaskIds = (item: BotItemRecord): ReadonlyArray<string> =>
  item.workerTaskIds && item.workerTaskIds.length > 0
    ? item.workerTaskIds
    : item.workerTaskId
      ? [item.workerTaskId]
      : [];

/** Whether a fold is worth a cold prompt cache now: a closing wrap-up always folds, the rest wait for enough tokens. */
export function foldWorthIt(input: {
  readonly reason: WrapUpReason;
  readonly foldableTokens: number;
  readonly cards: number;
  readonly looseRuns?: number | undefined;
  readonly percent: number | null;
}): boolean {
  if ((input.percent ?? 0) >= BOT_WRAP_UP_BUSY_PERCENT) return true;
  if (input.reason === "manual" || input.reason === "last_item_closed") return input.cards > 0;
  return (
    input.cards + (input.looseRuns ?? 0) > 0 && input.foldableTokens >= WRAP_UP_FOLD_MIN_TOKENS
  );
}

export function formatWrapUpBlockedPrompt(
  blockers: ReadonlyArray<WrapUpBlocker>,
  nowIso: string,
): string {
  return [
    `[Wrap-up blocked · ${nowIso}]`,
    "Auto wrap-up found the following issue(s) (the context cleanup itself went ahead); fix what you can and call `bot_wrap_up` to check again (or tell your owner in one short line what blocks it):",
    ...blockers.map((blocker, index) => `${index + 1}. ${blocker.message}`),
  ].join("\n");
}

/**
 * Every wrap-up check runs so all blockers come back at once; a check that cannot run is a
 * blocker, never a pass. Worker folders are reclaimed only after every check passes.
 */
const collectBlockers = Effect.fn("BotWrapUp.collectBlockers")(function* (
  deps: WrapUpDeps,
  input: WrapUpInput,
) {
  const bot = yield* deps.getBot(input.botId);
  if (!bot || bot.deletedAt !== null) {
    return {
      bot: null,
      blockers: [
        { kind: "items", message: `Bot ${input.botId} was not found.` },
      ] as Array<WrapUpBlocker>,
      steps: [] as Array<WrapUpStep>,
      finished: [] as Array<BotTaskRecord>,
      lastDone: null as { readonly createdAt: string; readonly next: string | null } | null,
      repoScan: null as WrapUpRepoScan | null,
    };
  }
  const lastDone = yield* deps.latestCompletedWrapUp(bot.id);
  const blockers: Array<WrapUpBlocker> = [];
  const steps: Array<WrapUpStep> = [];
  let finished: Array<BotTaskRecord> = [];
  let repoScan: WrapUpRepoScan | null = null;

  if (input.mode === "full" && input.inspect !== false) {
    const active = yield* deps.activeTasksForBot(bot);
    if (active.length > 0) {
      const detail = `${active.length} worker(s) still run: ${active.map((task) => task.id).join(", ")}. Wait for them, or use mode "soft" if context is nearly full.`;
      steps.push({ step: "idle", ok: false, detail });
      blockers.push({ kind: "idle", message: detail });
    } else {
      const tasks = yield* deps.listTasksByCoordinator(bot.homeThreadId);
      finished = tasks.filter(
        (task) =>
          (task.status === "completed" || task.status === "failed") &&
          task.worktreePath !== null &&
          task.worktreeCleanedAt === null,
      );
      repoScan = yield* deps.repoRootsFor(bot, input.repos);

      // 1. Verify finished workers from recorded merge receipts (commit SHA on target branch + pre-commit exit status).
      const sinceMs =
        lastDone !== null ? Date.parse(lastDone.createdAt) : (yield* deps.nowMs()) - 3 * 86_400_000;
      const completedToVerify = tasks.filter(
        (task) =>
          task.status === "completed" &&
          task.resultStatus === "completed" &&
          ((task.worktreePath !== null && task.worktreeCleanedAt === null) ||
            Date.parse(task.updatedAt) >= sinceMs),
      );
      const acceptFailures: Array<string> = [];
      let verifiedCount = 0;
      for (const task of completedToVerify) {
        if (
          task.preCommitExitCode !== null &&
          task.preCommitExitCode !== undefined &&
          task.preCommitExitCode !== 0
        ) {
          acceptFailures.push(`${task.id} (pre-commit exit ${task.preCommitExitCode})`);
          continue;
        }
        if (task.repoPath && task.targetBranch) {
          const targetRef = `refs/heads/${task.targetBranch}`;
          if (task.mergeState === "merged" && !task.mergedCommitSha) {
            verifiedCount += 1;
            continue;
          }
          if (
            task.mergedCommitSha &&
            task.preCommitExitCode !== 0 &&
            task.mergeVerifiedSha !== task.mergedCommitSha
          ) {
            acceptFailures.push(`${task.id} (missing pre-commit receipt)`);
            continue;
          }
          const commit = task.mergedCommitSha ?? task.branch;
          if (!commit) {
            acceptFailures.push(`${task.id} (no merge receipt and no branch to check)`);
            continue;
          }
          const onLine = yield* deps.gitIsAncestor(task.repoPath, commit, targetRef);
          if (onLine === true) verifiedCount += 1;
          else
            acceptFailures.push(
              onLine === null
                ? `${task.id} (could not check ${commit.slice(0, 10)} against ${task.targetBranch} in ${task.repoPath})`
                : `${task.id} (${task.mergedCommitSha ? `commit ${commit.slice(0, 10)}` : commit} not on ${task.targetBranch})`,
            );
          continue;
        }
        if (!task.repoPath && !task.branch && !task.mergedCommitSha && task.mergeState === null)
          continue;
        if (!task.branch || !task.worktreePath || task.worktreeCleanedAt !== null) {
          acceptFailures.push(`${task.id} (no repository receipt to verify)`);
          continue;
        }
        const repoRoot = yield* deps.repoRootOfWorktree(task.worktreePath);
        if (!repoRoot) {
          acceptFailures.push(`${task.id} (could not read the repository of ${task.worktreePath})`);
          continue;
        }
        const merged = yield* deps.gitIsAncestor(repoRoot, task.branch, "HEAD");
        if (merged === true) verifiedCount += 1;
        else
          acceptFailures.push(
            merged === null
              ? `${task.id} (could not check ${task.branch} in ${repoRoot})`
              : `${task.id} (${task.branch} not merged)`,
          );
      }
      steps.push({
        step: "accept",
        ok: acceptFailures.length === 0,
        detail:
          acceptFailures.length === 0
            ? `${verifiedCount} finished worker(s) verified from merge & hook receipts`
            : `Acceptance check failed: ${acceptFailures.join(", ")}`,
      });
      for (const failure of acceptFailures) {
        blockers.push({ kind: "accept", message: `Acceptance check failed: ${failure}` });
      }

      // 2. No patch file may be waiting in a finished worker's folder.
      const patches: Array<string> = [];
      const unreadFolders: Array<string> = [];
      for (const task of finished) {
        const entries = yield* deps.readDirectory(task.worktreePath!);
        if (entries === null) {
          unreadFolders.push(`${task.id} (${task.worktreePath})`);
          continue;
        }
        for (const entry of entries) {
          if (/\.(patch|diff)$/i.test(entry)) patches.push(`${task.worktreePath}/${entry}`);
        }
      }
      steps.push({
        step: "merge",
        ok: patches.length === 0 && unreadFolders.length === 0,
        detail:
          [
            patches.length > 0 ? `Apply or discard these first: ${patches.join(", ")}` : null,
            unreadFolders.length > 0
              ? `Blocked: could not read worker folder(s) ${unreadFolders.join(", ")}`
              : null,
          ]
            .filter((line): line is string => line !== null)
            .join(". ") || "No patch left unapplied",
      });
      if (patches.length > 0) {
        blockers.push({
          kind: "merge",
          message: `Unapplied patch file(s) in worker folder: ${patches.join(", ")}. Apply or discard these first.`,
        });
      }
      if (unreadFolders.length > 0) {
        blockers.push({
          kind: "merge",
          message: `Could not read worker folder(s): ${unreadFolders.join(", ")}`,
        });
      }

      // 3. Every repository is clean, or a waiting Item names it and what holds the change.
      const items = yield* deps.listItemsByBot(bot.id);
      const waitingReasons = items
        .filter((item) => item.state === "waiting" && item.waitingReason)
        .map((item) => item.waitingReason!);
      const taskIds = tasks.map((task) => task.id);
      const dirty: Array<string> = [];
      const unknown: Array<string> = repoScan.unreadable.map(
        (path) => `${path} (not a readable git repository)`,
      );
      for (const root of repoScan.roots) {
        const porcelain = yield* deps.gitStatusPorcelain(root);
        if (porcelain === null) {
          unknown.push(`${root} (git status failed)`);
          continue;
        }
        if (porcelain.length === 0) continue;
        const files = porcelain
          .split("\n")
          .map((line) => line.slice(3).split(" -> ").at(-1)!.replace(/^"|"$/g, ""))
          .filter(Boolean);
        const base = deps.pathBasename(root);
        const held = waitingReasons.some(
          (reason) =>
            (reason.includes(root) || reason.includes(base)) &&
            (files.some((file) => reason.includes(file)) ||
              taskIds.some((taskId) => reason.includes(taskId))),
        );
        if (held) continue;
        dirty.push(
          `${root} (${files.length} changed: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""})`,
        );
      }
      steps.push({
        step: "workspace",
        ok: dirty.length === 0 && unknown.length === 0,
        detail:
          [
            dirty.length > 0
              ? `Uncommitted changes nobody owns: ${dirty.join("; ")}. Commit them, or put an Item in waiting whose reason names the repo and the changed file or worker task holding it.`
              : null,
            unknown.length > 0 ? `Blocked: could not check ${unknown.join("; ")}` : null,
          ]
            .filter((line): line is string => line !== null)
            .join(" ") || `${repoScan.roots.length} repo(s) clean or held by a waiting Item`,
      });
      for (const dirtyRepo of dirty) {
        blockers.push({
          kind: "workspace",
          message: `Uncommitted changes in ${dirtyRepo}. Commit them, or put an Item in waiting whose reason names the repo and the changed file or worker task holding it.`,
        });
      }
      for (const unreadRepo of unknown) {
        blockers.push({ kind: "workspace", message: `Could not check ${unreadRepo}` });
      }

      // 4. Closed Items carry a conclusion; open ones have a running worker or a waiting reason.
      const activeIds = new Set(
        tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).map((task) => task.id),
      );
      const itemProblems: Array<string> = [];
      for (const item of items) {
        if (item.state === "done" || item.state === "dropped") {
          if (
            item.closedAt !== null &&
            Date.parse(item.closedAt) >= sinceMs &&
            !item.closeNote?.trim()
          )
            itemProblems.push(`#${item.number} closed without a conclusion`);
        } else if (item.state === "waiting") {
          if (!item.waitingReason) itemProblems.push(`#${item.number} waits without a reason`);
        } else if (!itemWorkerTaskIds(item).some((taskId) => activeIds.has(taskId))) {
          itemProblems.push(`#${item.number} is ${item.state} with no running worker`);
        }
      }
      steps.push({
        step: "items",
        ok: itemProblems.length === 0,
        detail:
          itemProblems.length === 0
            ? `${items.length} Item(s) in order`
            : `${itemProblems.join("; ")}. Close it with a note, or wait on it with a reason.`,
      });
      for (const problem of itemProblems) {
        blockers.push({
          kind: "items",
          message: `${problem}. Close it with a note, or wait on it with a reason.`,
        });
      }
    }
  }

  if (input.trigger === "tool") {
    const detail = input.memorySaved
      ? "Bot confirmed that new preferences and decisions were saved"
      : "Save your owner's new preferences and decisions with bot_memory first";
    steps.push({ step: "memory", ok: input.memorySaved, detail });
    if (!input.memorySaved) blockers.push({ kind: "memory", message: detail });
  }

  return { bot, blockers, steps, finished, lastDone, repoScan };
});

const cleanFinishedWorkerFolders = Effect.fn("BotWrapUp.cleanFinishedWorkerFolders")(function* (
  deps: WrapUpDeps,
  finished: ReadonlyArray<BotTaskRecord>,
) {
  const keptFolders: Array<string> = [];
  const blockers: Array<WrapUpBlocker> = [];
  for (const task of finished) {
    const result = yield* deps.cleanupWorkerTask(task.id);
    if (!result.ok) {
      keptFolders.push(`${task.id}: ${result.detail}`);
      blockers.push({
        kind: "workers",
        message: `Could not clean worker folder ${task.id}: ${result.detail}`,
      });
    } else if (!result.cleaned) {
      const reason = result.reason ?? "kept";
      keptFolders.push(`${task.id}: ${reason}`);
      blockers.push({
        kind: "workers",
        message: `Could not clean worker folder ${task.id}: ${reason}`,
      });
    }
  }
  const step: WrapUpStep = {
    step: "workers",
    ok: keptFolders.length === 0,
    detail:
      keptFolders.length === 0
        ? `${finished.length} worker folder(s) cleaned`
        : `Could not clean: ${keptFolders.join("; ")}`,
  };
  return { step, blockers };
});

const prepareFold = Effect.fn("BotWrapUp.prepareFold")(function* (
  deps: WrapUpDeps,
  input: WrapUpInput,
  bot: BotRecord,
  fold: NonNullable<Effect.Success<ReturnType<WrapUpDeps["readFoldInputs"]>>>,
  repoScan: WrapUpRepoScan | null,
  lastDone: { readonly createdAt: string; readonly next: string | null } | null,
) {
  const usage = yield* deps.readContextUsage(bot.homeThreadId);
  const cardInputs = input.cards ?? [];
  const auto = input.trigger === "auto";
  const plan = planFold({ ...fold, cardInputs, foldLoose: auto && input.foldLoose === true });
  const reason: WrapUpReason = auto
    ? (input.reason ?? (fold.items.some(isOpen) ? "item_closed" : "last_item_closed"))
    : (deps.requestedReasonForBot(bot.id) ?? "manual");
  const throughOrdinal = auto ? plan.recent.at(-1)?.ordinal : undefined;
  if (
    (auto &&
      ((plan.cards.length === 0 && plan.looseFolded.length === 0) ||
        throughOrdinal === undefined)) ||
    !foldWorthIt({
      reason,
      foldableTokens: plan.foldableTokens,
      cards: plan.cards.length,
      looseRuns: plan.looseFolded.length,
      percent: usage?.percent ?? null,
    })
  ) {
    return { fold: null, blockers: [], foldableTokens: plan.foldableTokens };
  }

  // An automatic fold never waits on these: they are reported next to it, not instead of it.
  const notes: Array<WrapUpBlocker> = [];
  if (auto && input.inspect !== false) {
    const cardIds = new Set(plan.cards.map((card) => card.itemId));
    for (const item of fold.items) {
      if (cardIds.has(item.id) && !item.closeNote?.trim()) {
        notes.push({
          kind: "items",
          message: `Item #${item.number} needs a close note before it can fold.`,
        });
      }
    }
  }

  const scan = repoScan ?? (yield* deps.repoRootsFor(bot, input.repos));
  const commits = yield* deps.recentCommitsFor(
    scan.roots,
    scan.targetRefByRoot,
    lastDone?.createdAt ?? null,
  );
  const unreadable = [...scan.unreadable, ...commits.unreadable].map((repo): WrapUpBlocker => ({
    kind: "workspace",
    message: `Could not read the branch or commit history of ${repo}`,
  }));
  if (!auto && unreadable.length > 0) {
    return { fold: null, blockers: unreadable, foldableTokens: plan.foldableTokens };
  }
  if (input.inspect !== false) notes.push(...unreadable);

  const openItems = fold.items.filter(isOpen);
  // A Next from an earlier wrap-up is a stale picture of the work; only one given now is written.
  const next = input.next ?? null;
  const flat = flatCardLines({ items: fold.items, tasks: fold.tasks, cardInputs });
  const summary =
    deps.summarizeFold && plan.cards.length > 0
      ? yield* deps.summarizeFold(
          bot,
          buildFoldSummaryPrompt({ cards: plan.cards, commits: commits.lines, next }),
        )
      : null;
  const looseRuns = looseRunsOf(plan);
  const payload: WrapUpPayload = {
    mode: input.mode,
    reason,
    cards: plan.cards,
    ...(looseRuns === undefined ? {} : { looseRuns }),
    foldableTokens: plan.foldableTokens,
    beforeTokens: usage?.used ?? null,
    afterTokens: null,
    maxTokens: usage?.max ?? null,
    ...(usage?.estimated ? { estimated: true } : {}),
    commits: commits.lines,
    openItemIds: openItems.map((item) => item.id),
    heads: commits.heads,
    headRefs: commits.headRefs,
    ...(throughOrdinal === undefined ? {} : { throughOrdinal }),
    ...(summary ? { summary } : {}),
    cardLines: flat.lines,
    olderCards: flat.older,
    request: { cards: cardInputs, next, repos: input.repos, attempts: 0 },
    error: null,
  };
  return {
    fold: { payload, now: yield* deps.nowIso() },
    blockers: notes,
    foldableTokens: plan.foldableTokens,
  };
});

export const runWrapUp = Effect.fn("BotWrapUp.runWrapUp")(function* (
  deps: WrapUpDeps,
  input: WrapUpInput,
): Effect.fn.Return<WrapUpResult> {
  const checked = yield* collectBlockers(deps, input);
  const bot = checked.bot;
  const history = bot === null ? null : yield* deps.readFoldInputs(bot);
  if (bot !== null && history === null) {
    const detail = "Could not read the Bot conversation to check what can be folded.";
    checked.steps.push({ step: "history", ok: false, detail });
    checked.blockers.push({ kind: "history", message: detail });
  }
  const blocked = (
    blockers: ReadonlyArray<WrapUpBlocker>,
    steps: ReadonlyArray<WrapUpStep>,
  ): WrapUpResult => ({
    ok: false,
    blockers,
    steps,
    fold: null,
    message: `Wrap-up blocked. ${blockers.map((blocker) => blocker.message).join(" ")}`,
  });
  // The Bot's own call stops at its checks; an automatic fold goes on and reports them beside it.
  const auto = input.trigger === "auto";
  if (bot === null || history === null || (!auto && checked.blockers.length > 0)) {
    return blocked(checked.blockers, checked.steps);
  }

  const prepared = yield* prepareFold(
    deps,
    input,
    bot,
    history,
    checked.repoScan,
    checked.lastDone,
  );
  const steps = [...checked.steps];
  if (!auto && prepared.blockers.length > 0) {
    const detail = prepared.blockers.map((blocker) => blocker.message).join(" ");
    steps.push({ step: prepared.blockers[0]?.kind ?? "workspace", ok: false, detail });
    return blocked(prepared.blockers, steps);
  }
  const blockers: Array<WrapUpBlocker> = [...checked.blockers, ...prepared.blockers];
  if (checked.finished.length > 0 && checked.blockers.length === 0) {
    const reclaimed = yield* cleanFinishedWorkerFolders(deps, checked.finished);
    steps.push(reclaimed.step);
    if (!auto && reclaimed.blockers.length > 0) return blocked(reclaimed.blockers, steps);
    blockers.push(...reclaimed.blockers);
  }
  if (auto && blockers.length > 0) {
    return {
      ok: false,
      blockers,
      steps,
      fold: prepared.fold,
      message: `Wrap-up blocked. ${blockers.map((blocker) => blocker.message).join(" ")}`,
    };
  }

  return {
    ok: true,
    blockers: [],
    steps,
    fold: prepared.fold,
    message:
      prepared.fold === null
        ? `All checks passed. Only ~${prepared.foldableTokens} tokens are foldable, so the conversation stays as it is.`
        : `All checks passed. ${prepared.fold.payload.cards.length} finished Item(s) fold into result cards once this turn and any queued messages end; end your turn now.`,
  };
});
