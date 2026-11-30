import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, MessageCircleIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Input } from "../components/ui/input";
import { useRightPanelStore } from "../rightPanelStore";
import {
  continueBotItem,
  dismissBotTask,
  dropBotItem,
  markBotItemSeen,
  replyBotQuestion,
  resolveBotConflictWithWorker,
  resolveBotGate,
  retryBotTask,
} from "./botCollabClient";
import type { BotDecision, BotDemand, BotStepState } from "./botDemands";
import { BotStatusBadge } from "./BotStatusBadge";
import { useBotAction } from "./useBotAction";

type Gt = ReturnType<typeof useGT>;

/** Opens a demand as a right-panel tab; looking at a finished one counts as having seen it. */
export function openBotDemand(
  environmentId: EnvironmentId,
  homeThreadKey: string,
  demand: BotDemand,
): void {
  const ref = parseScopedThreadKey(homeThreadKey);
  if (ref) useRightPanelStore.getState().openBotDemand(ref, demand.key, demand.title);
  markBotDemandSeen(environmentId, demand);
}

function markBotDemandSeen(environmentId: EnvironmentId, demand: BotDemand): void {
  if (demand.status !== "accepted" || !demand.item || demand.item.seenAt) return;
  void markBotItemSeen(environmentId, demand.item.id).catch(() => undefined);
}

export function botDemandConclusion(gt: Gt, demand: BotDemand): string {
  if (demand.conclusion) return demand.conclusion;
  switch (demand.status) {
    case "accepted":
      return gt("All done.");
    case "needs_you":
      return gt("This needs your decision before it can go on.");
    case "in_progress":
      return gt("Working on it.");
  }
}

export function BotStepIcon(props: {
  readonly state: BotStepState;
  readonly queued?: boolean | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center"
    >
      {props.state === "done" ? (
        <svg viewBox="0 0 16 16" className="size-4">
          <circle cx="8" cy="8" r="7" className="fill-success" />
          <path
            d="M5 8.2l2 2 4-4.2"
            className="stroke-white"
            strokeWidth="1.6"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <span
          className={cn(
            "size-3 rounded-full border-2 bg-background",
            props.state === "run" && (props.queued ? "border-muted-foreground/40" : "border-info"),
            props.state === "wait" && "border-destructive",
            props.state === "retried" && "border-muted-foreground/40",
          )}
        />
      )}
    </span>
  );
}

/** The choices of a decision; picking one answers it in place. */
export function BotDecisionOptions(props: {
  readonly environmentId: EnvironmentId;
  readonly decision: BotDecision;
}) {
  const gt = useGT();
  const { busy, run } = useBotAction();
  const [draft, setDraft] = useState("");
  const { decision, environmentId } = props;

  const options = ((): ReadonlyArray<{
    readonly label: string;
    readonly act: () => Promise<unknown>;
  }> => {
    switch (decision.kind) {
      case "question":
        return decision.question.options.map((option) => ({
          label: option,
          act: () => replyBotQuestion(environmentId, decision.question.id, option),
        }));
      case "gate":
        return [
          {
            label: gt("Approve"),
            act: () => resolveBotGate(environmentId, decision.gate.id, "approved"),
          },
          {
            label: gt("Reject"),
            act: () => resolveBotGate(environmentId, decision.gate.id, "rejected"),
          },
        ];
      case "failed":
        return [
          { label: gt("Try it again"), act: () => retryBotTask(environmentId, decision.task.id) },
          {
            label: gt("Give up on it"),
            act: () => dismissBotTask(environmentId, decision.task.id),
          },
        ];
      case "conflict":
        return [
          {
            label: gt("Sort out the conflict and go on"),
            act: () => resolveBotConflictWithWorker(environmentId, decision.task.id),
          },
        ];
      case "stale":
        return [
          {
            label: gt("Let it continue"),
            act: () => continueBotItem(environmentId, decision.item.id),
          },
          { label: gt("Drop it"), act: () => dropBotItem(environmentId, decision.item.id) },
        ];
    }
  })();

  const freeText = decision.kind === "question" && decision.question.options.length === 0;
  return (
    <div className="mt-2.5 flex flex-col gap-1.5">
      {options.map((option) => (
        <button
          key={option.label}
          type="button"
          disabled={busy}
          onClick={() => void run(async () => void (await option.act()))}
          className="group/opt flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-lg border border-input bg-background px-3 py-1.5 text-left text-sm leading-snug outline-none transition-colors hover:border-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-60"
        >
          <span
            aria-hidden="true"
            className="size-3.5 shrink-0 rounded-full border border-muted-foreground/60 group-hover/opt:border-foreground"
          />
          <span className="min-w-0 flex-1">{option.label}</span>
        </button>
      ))}
      {freeText ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const answer = draft.trim();
            if (!answer || decision.kind !== "question") return;
            void run(async () => {
              await replyBotQuestion(environmentId, decision.question.id, answer);
              setDraft("");
            });
          }}
        >
          <Input
            size="sm"
            value={draft}
            disabled={busy}
            placeholder={gt("Type your answer and press Enter")}
            aria-label={gt("Your answer")}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
        </form>
      ) : null}
    </div>
  );
}

function stepsSummary(gt: Gt, demand: BotDemand): string {
  const total = demand.steps.length;
  const done = demand.steps.filter((step) => step.state === "done").length;
  return done === total
    ? gt("{count, plural, one {{count} step · done} other {{count} steps · all done}}", {
        count: total,
      })
    : gt("{total, plural, one {{total} step} other {{total} steps}} · {done} done", {
        total,
        done,
      });
}

/**
 * One thing the owner asked for, as one card in the Bot's chat: the title, one line of where it
 * stands, and its steps folded underneath. The card opens the detail; it carries no buttons.
 */
export function BotDemandCard(props: {
  readonly environmentId: EnvironmentId;
  readonly homeThreadKey: string;
  readonly demand: BotDemand;
}) {
  const gt = useGT();
  const { demand, environmentId } = props;
  const [stepsOpen, setStepsOpen] = useState(false);
  const open = () => openBotDemand(environmentId, props.homeThreadKey, demand);
  const unseen = demand.status === "accepted" && demand.item !== null && !demand.item.seenAt;
  const stacked = demand.steps.length > 1;

  const seenRef = (node: HTMLDivElement | null) => {
    if (!node || !unseen || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      markBotDemandSeen(environmentId, demand);
    });
    observer.observe(node);
    return () => observer.disconnect();
  };

  let body: ReactNode = (
    <button
      type="button"
      onClick={open}
      className="block w-full cursor-pointer text-left leading-relaxed text-pretty break-words whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {botDemandConclusion(gt, demand)}
    </button>
  );
  if (demand.decision) {
    body = (
      <>
        {body}
        <BotDecisionOptions environmentId={environmentId} decision={demand.decision} />
      </>
    );
  }

  return (
    <div ref={seenRef} className="my-1 flex w-full max-w-xl flex-col items-start gap-0.5">
      <div className="relative ms-3.5 max-w-[calc(100%-0.875rem)]">
        <span
          aria-hidden="true"
          className="absolute -start-3 top-3 h-6 w-3 rounded-tl-lg border-t border-s border-border"
        />
        <button
          type="button"
          onClick={open}
          className="flex h-7.5 max-w-full cursor-pointer items-center gap-2 rounded-lg bg-muted/60 ps-2.5 pe-1.5 text-xs text-foreground/80 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <MessageCircleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{demand.title}</span>
          <BotStatusBadge status={demand.status} />
        </button>
      </div>
      <div className="w-full rounded-2xl bg-message px-3 pt-2 pb-2.5 text-sm text-message-foreground">
        {body}
        {demand.steps.length > 0 ? (
          <>
            <div className="mt-2 border-t border-border/70 pt-1.5">
              <button
                type="button"
                aria-expanded={stepsOpen}
                onClick={() => setStepsOpen((value) => !value)}
                className="flex cursor-pointer items-center gap-1 py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronDownIcon
                  aria-hidden="true"
                  className={cn("size-3 transition-transform", stepsOpen && "rotate-180")}
                />
                {stepsSummary(gt, demand)}
              </button>
            </div>
            {stepsOpen ? (
              <div className="mt-1.5 flex flex-col rounded-xl bg-background/60 px-2.5">
                {demand.steps.map((step) => (
                  <button
                    key={step.task.id}
                    type="button"
                    onClick={open}
                    className="flex w-full cursor-pointer items-start gap-2 border-t border-border/70 py-1.75 text-left outline-none first:border-t-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <BotStepIcon state={step.state} queued={step.task.status === "queued"} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm leading-snug font-medium">
                        {step.task.title}
                      </span>
                      {step.line ? (
                        <span className="block text-xs leading-snug text-muted-foreground">
                          {step.line}
                        </span>
                      ) : null}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      {stacked ? (
        <>
          <div
            aria-hidden="true"
            className="h-1.25 w-[calc(100%-20px)] self-center rounded-b-lg bg-message/80 -mt-0.5"
          />
          <div
            aria-hidden="true"
            className="h-1.25 w-[calc(100%-40px)] self-center rounded-b-lg bg-message/50 -mt-0.5"
          />
        </>
      ) : null}
    </div>
  );
}
