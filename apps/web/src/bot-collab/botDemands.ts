import {
  botAcceptedListedUntilMs,
  botFailedNeedsOwner,
  botItemPublicStatus,
  botItemTaskIds,
  botQuestionNeedsOwner,
  botStuckNeedsOwner,
  botTasksNeedOwner,
  isBotDemandListed,
  type BotPublicStatus,
} from "@t3tools/shared/botItemStatus";

import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import { isCancelledTask } from "./botSelectors";
import { readableWorkerReport } from "./botWorkerReport";
import type {
  BotBoard,
  BotCollabSnapshot,
  BotItemRecord,
  BotQuestionRecord,
  BotRecord,
  BotTaskRecord,
} from "./types";

/** The item or loose task name a demand tab shows once collab state has it. */
export function botDemandTabTitle(snapshot: BotCollabSnapshot, demandKey: string): string | null {
  const item = (snapshot.items ?? []).find((entry) => entry.id === demandKey);
  if (item && item.title.trim() !== "") return item.title;
  if (!demandKey.startsWith("task:")) return null;
  const task = snapshot.tasks.find((entry) => entry.id === demandKey.slice("task:".length));
  return task && task.title.trim() !== "" ? task.title : null;
}

/** How one worker task reads inside a demand: done, working, stuck, or waiting on the owner. */
export type BotStepState = "done" | "run" | "stuck" | "wait" | "retried" | "failed";

export interface BotDemandStep {
  readonly task: BotTaskRecord;
  readonly state: BotStepState;
  /** One plain line about the step; null when the worker said nothing readable. */
  readonly line: string | null;
}

export interface BotDemandIteration {
  readonly number: number;
  readonly title: string;
  readonly steps: ReadonlyArray<BotDemandStep>;
  /** What this version ended with, from its newest finished step. */
  readonly conclusion: string | null;
}

export type BotDecision =
  | { readonly kind: "question"; readonly question: BotQuestionRecord }
  /** The Bot ran out of ways to handle this one itself. */
  | { readonly kind: "failed" | "stuck"; readonly task: BotTaskRecord }
  /** The Bot paused this item waiting on the owner's decision. */
  | { readonly kind: "waiting"; readonly item: BotItemRecord }
  /** Nothing moved for a long while: let it continue or drop it. */
  | { readonly kind: "stale"; readonly item: BotItemRecord };

/** One thing the owner asked for. An Item, or a worker task that no Item holds. */
export interface BotDemand {
  readonly key: string;
  readonly item: BotItemRecord | null;
  readonly title: string;
  readonly status: BotPublicStatus;
  /** Every worker task of the demand, oldest first. */
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  /** Tasks that belong to the Bot's current conversation; a demand without any has no chat card. */
  readonly inChat: boolean;
  readonly iterations: ReadonlyArray<BotDemandIteration>;
  readonly steps: ReadonlyArray<BotDemandStep>;
  readonly decision: BotDecision | null;
  /** The newest outcome in plain words, or null while there is nothing to say yet. */
  readonly conclusion: string | null;
  readonly board: BotBoard | null;
  /** The coordinator's own verification note; never the server's automatic one. */
  readonly review: string | null;
  /** When the owner first saw this finished demand. Drives the faded row, not how long it stays listed. */
  readonly listedSeenAt: string | null;
  /** When the card sits in the chat. */
  readonly anchorAt: string;
  readonly sortAt: string;
}

const AUTO_CLOSE_NOTE = /^Closed automatically:/;

function firstSentences(text: string | null | undefined): string | null {
  return (
    readableWorkerReport(text ?? null)
      ?.slice(0, 2)
      .join(" ") ?? null
  );
}

const KNOWN_TASK_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  "Worker thread deleted.": msg("The worker conversation was deleted before this step finished."),
  "Worker thread no longer exists.": msg(
    "The worker conversation was deleted before this step finished.",
  ),
};

function stepLine(task: BotTaskRecord, resolve: MessageResolver): string | null {
  if (task.status === "completed")
    return firstSentences(task.summary) ?? firstSentences(task.result);
  if (task.status === "failed") {
    const known =
      (task.errorMessage ? KNOWN_TASK_FAILURE_MESSAGES[task.errorMessage.trim()] : undefined) ??
      (task.summary ? KNOWN_TASK_FAILURE_MESSAGES[task.summary.trim()] : undefined);
    if (known !== undefined) return resolve(known);
    return firstSentences(task.errorMessage) ?? firstSentences(task.summary);
  }
  if (task.status === "stuck") {
    return resolve(msg("This step is stuck.", { $context: "Bot step status" }));
  }
  if (task.status === "queued") {
    const waitingOn = task.queue?.waitingOn[0]?.title.trim();
    if (waitingOn && task.queue?.reason === "scope") {
      return resolve(
        msg("Waiting: it changes the same files as “{title}”.", {
          $context: "Bot step status",
          title: waitingOn,
        }),
      );
    }
    if (waitingOn) {
      return resolve(
        msg("Queued until “{title}” is done.", { $context: "Bot step status", title: waitingOn }),
      );
    }
    if (task.queue?.reason === "repo") {
      return resolve(msg("Waiting for another task in this repo", { $context: "Bot step status" }));
    }
    return resolve(msg("Queued; it has not started yet.", { $context: "Bot step status" }));
  }
  if (task.status === "running" && task.queue?.reason === "conflict") {
    return resolve(
      msg("Its change clashed with newer work; it is updating and trying again.", {
        $context: "Bot step status",
      }),
    );
  }
  if (task.status === "running" && (task.modelFallbackCount ?? 0) > 0) {
    const from = task.modelFallbackFrom?.split("/").at(-1)?.trim();
    const to = task.model?.split("/").at(-1)?.trim();
    if (from && to && from !== to)
      return resolve(
        msg("Working on it; {from} could not run, so {to} took over.", {
          $context: "Bot step status",
          from,
          to,
        }),
      );
  }
  return null;
}

export interface BotDemands {
  /** Every demand, most urgent first, whether or not the lists still show it. */
  readonly all: ReadonlyArray<BotDemand>;
  /** The demands the sidebar and the Items list show. */
  readonly listed: ReadonlyArray<BotDemand>;
  /** When something changes without a new snapshot: a grace period or an accepted demand's list window ends. */
  readonly nextDueAtMs: number | null;
}

const STATUS_ORDER: Record<BotPublicStatus, number> = { needs_you: 0, in_progress: 1, accepted: 2 };

export interface BotDemandSource {
  readonly items: ReadonlyArray<BotItemRecord>;
  readonly tasks: ReadonlyArray<BotTaskRecord>;
  readonly ownedTasks: ReadonlyArray<BotTaskRecord>;
  readonly questions: ReadonlyArray<BotQuestionRecord>;
}

export function botDemandSource(snapshot: BotCollabSnapshot, bot: BotRecord): BotDemandSource {
  const runIds = new Set(
    snapshot.runs
      .filter((run) => run.coordinatorThreadId === bot.homeThreadId)
      .map((run) => run.id),
  );
  const items = (snapshot.items ?? []).filter((item) => item.botId === bot.id);
  const ownedTasks = snapshot.tasks.filter((task) => runIds.has(task.runId));
  const taskIds = new Set([...items.flatMap(botItemTaskIds), ...ownedTasks.map((task) => task.id)]);
  return {
    items,
    ownedTasks,
    tasks: snapshot.tasks.filter((task) => taskIds.has(task.id)),
    questions: snapshot.questions.filter(
      (question) => question.status === "pending" && taskIds.has(question.taskId),
    ),
  };
}

export function selectBotDemands(
  source: BotDemandSource,
  nowMs: number,
  resolve: MessageResolver = m,
): BotDemands {
  const { items, tasks, ownedTasks, questions } = source;
  const inChatTaskIds = new Set(
    ownedTasks.filter((task) => task.workerThreadId !== null).map((task) => task.id),
  );
  const tasksById = new Map(tasks.map((task) => [task.id, task] as const));
  const pendingByTaskId = new Map<string, BotQuestionRecord[]>();
  for (const question of questions) {
    const queued = pendingByTaskId.get(question.taskId);
    if (queued) queued.push(question);
    else pendingByTaskId.set(question.taskId, [question]);
  }
  const questionsFor = (tasks: ReadonlyArray<BotTaskRecord>) =>
    tasks.flatMap((task) => pendingByTaskId.get(task.id) ?? []);
  let nextDueAtMs: number | null = null;
  const due = (ms: number | null) => {
    if (ms !== null && ms > nowMs)
      nextDueAtMs = nextDueAtMs === null ? ms : Math.min(nextDueAtMs, ms);
  };

  const decisionFor = (tasks: ReadonlyArray<BotTaskRecord>): BotDecision | null => {
    const question = questionsFor(tasks)
      .filter((question) => botQuestionNeedsOwner(question, nowMs))
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (question) return { kind: "question", question };
    const failed = tasks.find((task) => botFailedNeedsOwner(task, tasks, nowMs));
    if (failed) return { kind: "failed", task: failed };
    const stuck = tasks.find((task) => botStuckNeedsOwner(task, tasks, nowMs));
    if (stuck) return { kind: "stuck", task: stuck };
    return null;
  };

  const stepsFor = (
    tasks: ReadonlyArray<BotTaskRecord>,
    allTasks: ReadonlyArray<BotTaskRecord>,
    decision: BotDecision | null,
  ): ReadonlyArray<BotDemandStep> =>
    tasks.map((task) => {
      const waits = (() => {
        switch (decision?.kind) {
          case "question":
            return decision.question.taskId === task.id;
          case "failed":
          case "stuck":
            return decision.task.id === task.id;
          case "waiting":
          case "stale":
          case undefined:
            return false;
        }
      })();
      const retried =
        (task.status === "failed" || task.status === "cancelled") &&
        (isCancelledTask(task) ||
          allTasks.some(
            (other) =>
              other.id !== task.id &&
              other.title === task.title &&
              other.createdAt > task.createdAt &&
              !isCancelledTask(other),
          ));
      const state: BotStepState = waits
        ? "wait"
        : task.status === "completed"
          ? "done"
          : retried
            ? "retried"
            : task.status === "stuck"
              ? "stuck"
              : task.status === "failed"
                ? "failed"
                : "run";
      // A failure the Bot is still handling, or already replaced, is not the owner's to read.
      const hidden = task.status === "failed" && state !== "wait";
      return { task, state, line: hidden ? null : stepLine(task, resolve) };
    });

  const demands: Array<BotDemand> = [];
  const itemTaskIds = new Set<string>();

  for (const item of items) {
    const ids = botItemTaskIds(item);
    for (const id of ids) itemTaskIds.add(id);
    const tasks = ids
      .flatMap((id) => {
        const task = tasksById.get(id);
        return task ? [task] : [];
      })
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
    const { status, nextDueAtMs: itemDue } = botItemPublicStatus({
      item,
      tasksById,
      questions: questionsFor(tasks),
      nowMs,
    });
    due(itemDue);
    if (status === null) continue;
    const inChat = tasks.some((task) => inChatTaskIds.has(task.id));
    const itemDecision: BotDecision | null =
      item.state === "waiting"
        ? { kind: "waiting", item }
        : item.state === "stale"
          ? { kind: "stale", item }
          : null;
    const decision = status === "needs_you" ? (itemDecision ?? decisionFor(tasks)) : null;
    const steps = stepsFor(tasks, tasks, decision);
    const stepByTask = new Map(steps.map((step) => [step.task.id, step] as const));
    const iterations: ReadonlyArray<BotDemandIteration> =
      item.iterations && item.iterations.length > 0
        ? item.iterations.map((iteration) => {
            const iterationSteps = iteration.taskIds.flatMap((id) => {
              const step = stepByTask.get(id);
              return step ? [step] : [];
            });
            return {
              number: iteration.number,
              title: iteration.title,
              steps: iterationSteps,
              conclusion:
                iterationSteps.findLast((step) => step.state === "done" && step.line !== null)
                  ?.line ?? null,
            };
          })
        : [];
    const liveSteps = steps.filter((step) => step.state !== "retried");
    const newestDone = steps.findLast((step) => step.state === "done");
    const newestDoneWithBoard = steps.findLast(
      (step) => step.state === "done" && step.task.board != null,
    );
    // A queue says where the demand stands only while nothing of it runs.
    const running = liveSteps.filter(
      (step) => (step.state === "run" || step.state === "stuck") && step.task.status !== "queued",
    );
    const liveLine =
      running.length > 0
        ? (running.find((step) => step.line !== null)?.line ?? null)
        : (liveSteps.find((step) => step.task.status === "queued")?.line ?? null);
    const conclusion =
      status === "accepted"
        ? (firstSentences(item.conclusion) ?? newestDone?.line ?? null)
        : status === "needs_you"
          ? decision?.kind === "question"
            ? decision.question.question
            : (item.waitingReason ??
              steps.find((step) => step.state === "wait" && step.line !== null)?.line ??
              null)
          : (liveLine ?? newestDone?.line ?? item.originDetail?.trim() ?? null);
    const closedMs = Date.parse(item.closedAt ?? "");
    const listedSeenAt = status === "accepted" ? (item.seenAt ?? null) : null;
    if (status === "accepted") {
      due(botAcceptedListedUntilMs({ closedAt: item.closedAt, lastMovedAt: item.lastMovedAt }));
    }
    demands.push({
      key: item.id,
      item,
      title: item.title,
      status,
      tasks,
      inChat,
      iterations,
      steps,
      decision,
      conclusion,
      board: item.board ?? newestDoneWithBoard?.task.board ?? null,
      review:
        item.closeNote && !AUTO_CLOSE_NOTE.test(item.closeNote)
          ? item.closeNote.trim() || null
          : null,
      listedSeenAt,
      anchorAt: tasks.at(-1)?.createdAt ?? item.createdAt,
      sortAt: Number.isFinite(closedMs) ? (item.closedAt ?? item.lastMovedAt) : item.lastMovedAt,
    });
  }

  // A worker task no Item holds still has to be seen while it works or waits for the owner.
  for (const task of ownedTasks) {
    if (itemTaskIds.has(task.id)) continue;
    const settled = task.status === "completed" || task.status === "cancelled";
    if (settled || isCancelledTask(task)) continue;
    const { needsOwner, nextDueAtMs: taskDue } = botTasksNeedOwner({
      tasks: [task],
      questions: pendingByTaskId.get(task.id) ?? [],
      nowMs,
    });
    due(taskDue);
    if (task.status === "failed" && !needsOwner) continue;
    const decision = needsOwner ? decisionFor([task]) : null;
    const steps = stepsFor([task], [task], decision);
    demands.push({
      key: `task:${task.id}`,
      item: null,
      title: task.title,
      status: needsOwner ? "needs_you" : "in_progress",
      tasks: [task],
      inChat: task.workerThreadId !== null,
      iterations: [],
      steps,
      decision,
      conclusion:
        decision?.kind === "question" ? decision.question.question : (steps[0]?.line ?? null),
      board: task.board ?? null,
      review: null,
      listedSeenAt: null,
      anchorAt: task.createdAt,
      sortAt: task.updatedAt,
    });
  }

  const all = demands.toSorted(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.sortAt.localeCompare(a.sortAt),
  );
  const listed = all.filter((demand) =>
    isBotDemandListed({
      status: demand.status,
      closedAt: demand.item?.closedAt,
      lastMovedAt: demand.item?.lastMovedAt,
      nowMs,
    }),
  );
  return { all, listed, nextDueAtMs };
}
