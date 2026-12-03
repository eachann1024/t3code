import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, MessageCircleQuestionIcon, ShieldAlertIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { toastManager } from "../components/ui/toast";
import { useQuietThreadShells } from "../state/entities";
import { replyBotQuestion, resolveBotGate, useBotCollabState } from "./botCollabClient";
import { isBotOwnedThreadId } from "./botSelectors";

/**
 * Lightweight inline cards above the composer whenever a non-Bot chat coordinates
 * workers with pending questions or decision gates. Bot-owned conversations handle
 * workers autonomously and never surface owner-facing approval or question cards.
 */
export function BotThreadApprovals({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const botState = useBotCollabState(threadRef?.environmentId ?? null);
  const allThreadShells = useQuietThreadShells();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  if (threadRef === null) return null;

  if (
    isBotOwnedThreadId(
      botState.snapshot,
      threadRef.environmentId,
      allThreadShells,
      threadRef.threadId,
    )
  ) {
    return null;
  }

  const runIds = new Set(
    botState.snapshot.runs
      .filter((run) => run.coordinatorThreadId === threadRef.threadId)
      .map((run) => run.id),
  );
  if (runIds.size === 0) return null;

  const taskById = new Map(botState.snapshot.tasks.map((task) => [task.id, task] as const));
  const pendingQuestions = botState.snapshot.questions.filter(
    (q) => runIds.has(q.runId) && q.status === "pending",
  );
  const pendingGates = botState.snapshot.gates.filter(
    (g) => runIds.has(g.runId) && g.status === "pending",
  );

  if (pendingQuestions.length === 0 && pendingGates.length === 0) return null;

  const submitReply = async (questionId: string, answer: string) => {
    const trimmed = answer.trim();
    if (!trimmed || busyId !== null) return;
    setBusyId(questionId);
    try {
      await replyBotQuestion(threadRef.environmentId, questionId, trimmed);
      setDrafts((prev) => ({ ...prev, [questionId]: "" }));
      toastManager.add({ type: "success", title: gt("Worker reply sent") });
      setBusyId(null);
    } catch (error) {
      setBusyId(null);
      toastManager.add({
        type: "error",
        title: gt("Failed to update bot"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleGate = async (gateId: string, decision: "approved" | "rejected") => {
    if (busyId !== null) return;
    setBusyId(gateId);
    try {
      await resolveBotGate(threadRef.environmentId, gateId, decision);
      toastManager.add({ type: "success", title: gt("Gate decision recorded") });
      setBusyId(null);
    } catch (error) {
      setBusyId(null);
      toastManager.add({
        type: "error",
        title: gt("Failed to update bot"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <div className="mb-2 flex flex-col gap-2">
      {pendingQuestions.map((question) => {
        const taskTitle = taskById.get(question.taskId)?.title ?? question.taskId;
        const draft = drafts[question.id] ?? "";
        return (
          <section
            key={question.id}
            aria-label={gt("Bot question")}
            className="rounded-lg border border-warning/35 bg-background p-3 text-xs"
          >
            <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
              <MessageCircleQuestionIcon className="size-3.5 text-warning" />
              <span>{gt("Worker: {title}", { title: taskTitle })}</span>
            </div>
            <p className="mb-2 whitespace-pre-wrap text-foreground/90">{question.question}</p>
            {question.options.length > 0 ? (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {question.options.map((option) => (
                  <Button
                    key={option}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busyId === question.id}
                    onClick={() => void submitReply(question.id, option)}
                  >
                    {option}
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="flex items-center gap-1.5">
              <Input
                value={draft}
                onChange={(event) =>
                  setDrafts((prev) => ({ ...prev, [question.id]: event.target.value }))
                }
                placeholder={gt("Reply…")}
                size="compact"
              />
              <Button
                type="button"
                size="xs"
                disabled={!draft.trim() || busyId === question.id}
                onClick={() => void submitReply(question.id, draft)}
              >
                {gt("Send reply")}
              </Button>
            </div>
          </section>
        );
      })}

      {pendingGates.map((gate) => (
        <section
          key={gate.id}
          aria-label={gt("Decision gate")}
          className="rounded-lg border border-warning/35 bg-background p-3 text-xs"
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldAlertIcon className="size-3.5 text-warning" />
              <span>{gate.title}</span>
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyId === gate.id}
                onClick={() => void handleGate(gate.id, "rejected")}
              >
                <XIcon className="size-3" />
                {gt("Reject")}
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={busyId === gate.id}
                onClick={() => void handleGate(gate.id, "approved")}
              >
                <CheckIcon className="size-3" />
                {gt("Approve")}
              </Button>
            </div>
          </div>
          <p className="text-muted-foreground">{gate.question}</p>
        </section>
      ))}
    </div>
  );
}
