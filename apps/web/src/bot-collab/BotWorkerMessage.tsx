import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageCircleIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { replyBotQuestion, resolveBotGate, useBotCollabState } from "./botCollabClient";
import { isWorkerAwaitingMerge, isWorkerMergeConflict } from "./botSelectors";
import type { BotTaskRecord } from "./types";

type Gt = ReturnType<typeof useGT>;

type WorkerPhase = "running" | "ask" | "gate" | "failed" | "conflict" | "cancelled" | "done";

const TECHNICAL_SENTENCE =
  /\b[0-9a-f]{7,40}\b|\b(?:rebase[sd]?|cherry-pick|fast-forward|check:changed|pre-commit|typecheck|lint|worktree|detached|git|sha|hook|commits?|branch|merge[sd]?|main)\b|变基|钩子|提交|分支|\bvp\s|[\w.-]+\/[\w./-]+|\.(?:tsx?|jsx?|json|md|mjs|css|rs|py)\b/i;

/**
 * The owner-facing words of a worker report. The worker writes its summary for the Bot, so
 * sentences about commits, SHAs, rebases or checks are dropped; what is left is the outcome.
 */
function readableWorkerReport(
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

function paragraphsOf(text: string): ReadonlyArray<string> {
  const parts = text
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : [""];
}

function workerPhase(
  task: BotTaskRecord,
  hasPendingQuestion: boolean,
  hasPendingGate: boolean,
): WorkerPhase {
  if (isWorkerMergeConflict(task)) return "conflict";
  if (hasPendingQuestion) return "ask";
  if (hasPendingGate) return "gate";
  switch (task.status) {
    case "failed":
    case "stuck":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "completed":
      return "done";
    case "queued":
    case "running":
    case "waiting_reply":
    case "waiting_gate":
      return "running";
  }
}

function suffixLabel(gt: Gt, phase: WorkerPhase): string | null {
  switch (phase) {
    case "ask":
    case "gate":
      return gt("· Needs your attention");
    case "conflict":
      return gt("· Merge conflict, needs your attention");
    case "failed":
      return gt("· Didn't go through");
    default:
      return null;
  }
}

/**
 * A worker in the Bot's chat: a quoted title row that opens the worker beside the chat, and a
 * bubble with the outcome in plain words. Only actions the server really has sit in the bubble.
 */
export function BotWorkerMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly task: BotTaskRecord;
  readonly active: boolean;
  readonly onOpen?: ((threadId: string) => void) | undefined;
}) {
  const gt = useGT();
  const { task } = props;
  const { snapshot } = useBotCollabState(props.environmentId);
  const [busy, setBusy] = useState(false);

  const question = snapshot.questions.find((q) => q.taskId === task.id && q.status === "pending");
  const gate = snapshot.gates.find(
    (g) => g.status === "pending" && g.blockedTaskIds.includes(task.id),
  );
  const phase = workerPhase(task, question !== undefined, gate !== undefined);
  const suffix = suffixLabel(gt, phase);

  const bubbles = (() => {
    switch (phase) {
      case "ask":
        return paragraphsOf(question?.question ?? "");
      case "gate":
        return paragraphsOf(gate?.question ?? "");
      case "conflict":
        return [gt("My changes collided with something that was just changed.")];
      case "failed":
        return (
          readableWorkerReport(task.errorMessage, task.summary) ?? [
            gt("This one didn't go through."),
          ]
        );
      case "cancelled":
        return [gt("This was cancelled.")];
      case "done":
        return readableWorkerReport(task.summary, task.result) ?? [gt("All done.")];
      case "running":
        return [
          isWorkerAwaitingMerge(task) ? gt("Almost done, wrapping up.") : gt("Working on it."),
        ];
    }
  })();

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Failed to update bot"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setBusy(false);
  };

  const lookButton = props.onOpen ? (
    <Button
      key="look"
      type="button"
      size="xs"
      variant="outline"
      onClick={() => props.onOpen?.(props.threadId)}
    >
      {gt("Take a look")}
    </Button>
  ) : null;

  const actions = (() => {
    if (phase === "ask" && question) {
      return question.options.length > 0
        ? question.options.map((option) => (
            <Button
              key={option}
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(() => replyBotQuestion(props.environmentId, question.id, option))
              }
            >
              {option}
            </Button>
          ))
        : [lookButton];
    }
    if (phase === "gate" && gate) {
      return [
        <Button
          key="approve"
          type="button"
          size="xs"
          disabled={busy}
          onClick={() => void run(() => resolveBotGate(props.environmentId, gate.id, "approved"))}
        >
          {gt("Approve")}
        </Button>,
        <Button
          key="reject"
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => void run(() => resolveBotGate(props.environmentId, gate.id, "rejected"))}
        >
          {gt("Reject")}
        </Button>,
      ];
    }
    if (phase === "conflict" || phase === "failed") return [lookButton];
    return [];
  })().filter((action) => action !== null);

  return (
    <div className="my-1 flex max-w-[90%] flex-col items-start gap-0.5">
      <div className="relative ms-3.5 max-w-full">
        <span
          aria-hidden="true"
          className="absolute -start-3 top-3 h-6 w-3 rounded-tl-lg border-t border-s border-border"
        />
        <button
          type="button"
          disabled={!props.onOpen}
          onClick={() => props.onOpen?.(props.threadId)}
          aria-pressed={props.active}
          className={cn(
            "flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default",
            props.active
              ? "bg-accent text-foreground"
              : "bg-muted/50 text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <MessageCircleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{task.title}</span>
          {suffix ? (
            <span
              className={cn(
                "shrink-0",
                phase === "failed" ? "text-destructive-foreground" : "text-warning-foreground",
              )}
            >
              {suffix}
            </span>
          ) : null}
          {phase === "running" ? (
            <span
              role="img"
              aria-label={gt("Running")}
              className="size-1.5 shrink-0 rounded-full bg-info"
            />
          ) : null}
        </button>
      </div>
      {bubbles.map((text, index) => (
        <div
          key={text}
          className="relative min-w-0 rounded-2xl bg-message px-3 py-2 text-message-foreground text-sm"
        >
          <p className="leading-relaxed text-pretty break-words whitespace-pre-wrap">{text}</p>
          {index === bubbles.length - 1 && actions.length > 0 ? (
            <div className="mt-2.5 flex flex-wrap gap-1.5">{actions}</div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
