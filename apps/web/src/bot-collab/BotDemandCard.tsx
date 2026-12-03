import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, ChevronDownIcon, LayersIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import type { BotFoldedProcessMessage } from "../components/chat/MessagesTimeline.logic";
import { Input } from "../components/ui/input";
import { useRightPanelStore } from "../rightPanelStore";
import {
  cancelBotTask,
  continueBotItem,
  dismissBotTask,
  dropBotItem,
  markBotItemSeen,
  replyBotQuestion,
  retryBotTask,
  takeoverBotTask,
} from "./botCollabClient";
import type { BotDecision, BotDemand, BotStepState } from "./botDemands";
import { BotGenUiBoard } from "./BotGenUiBoard";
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
  if (ref) useRightPanelStore.getState().openBotDemand(ref, demand.key, demand.title, true);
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
        <span className="inline-flex size-4 items-center justify-center rounded-full bg-success/16 text-success-foreground">
          <CheckIcon className="size-2.5" strokeWidth={3} />
        </span>
      ) : (
        <span
          className={cn(
            "size-3 rounded-full border-2 bg-background",
            props.state === "run" && (props.queued ? "border-muted-foreground/40" : "border-info"),
            (props.state === "stuck" || props.state === "failed") && "border-destructive",
            props.state === "wait" && "border-warning",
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
  readonly coordinatorThreadId?: string | undefined;
  readonly layout?: "default" | "compact" | undefined;
}) {
  const gt = useGT();
  const { busy, run } = useBotAction();
  const { decision, environmentId } = props;
  const decisionId =
    decision.kind === "question"
      ? `${environmentId}:question:${decision.question.id}`
      : decision.kind === "waiting"
        ? `${environmentId}:waiting:${decision.item.id}`
        : null;
  const [draftState, setDraftState] = useState<{ id: string | null; text: string } | null>(null);
  const draft = draftState?.id === decisionId ? draftState.text : "";
  const clearDraft = () =>
    setDraftState((current) => (current?.id === decisionId ? null : current));
  const compact = props.layout === "compact";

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
      case "failed":
        return [
          { label: gt("Try it again"), act: () => retryBotTask(environmentId, decision.task.id) },
          {
            label: gt("Give up on it"),
            act: () => dismissBotTask(environmentId, decision.task.id),
          },
        ];
      case "stuck": {
        const threadId = props.coordinatorThreadId;
        return [
          {
            label: gt("Cancel it", { $context: "Bot demand: stop a stuck step" }),
            act: () => cancelBotTask(environmentId, decision.task.id),
          },
          ...(threadId
            ? [
                {
                  label: gt("Take it over", { $context: "Bot demand: replace a stuck worker" }),
                  act: () => takeoverBotTask(environmentId, decision.task.id, threadId),
                },
              ]
            : []),
        ];
      }
      case "waiting":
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

  const freeText =
    (decision.kind === "question" && decision.question.options.length === 0) ||
    decision.kind === "waiting";
  return (
    <div
      className={cn(
        compact ? "mt-2 flex flex-col gap-1.5" : "mt-3",
        !compact &&
          (options.length === 2
            ? "grid grid-cols-1 gap-2 sm:grid-cols-2"
            : "flex flex-col gap-1.5"),
      )}
    >
      {options.map((option) => (
        <button
          key={option.label}
          type="button"
          disabled={busy}
          onClick={() => void run(async () => void (await option.act()))}
          className={cn(
            "group/opt flex w-full cursor-pointer items-center border border-border/70 bg-muted/35 text-left leading-snug outline-none transition-colors hover:border-primary/50 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-60",
            compact
              ? "gap-2 rounded-lg px-2.5 py-2 text-xs"
              : "gap-2.5 rounded-xl px-3.5 py-2.5 text-sm",
          )}
        >
          <span
            aria-hidden="true"
            className="size-3.5 shrink-0 rounded-full border-2 border-muted-foreground/50 transition-colors group-hover/opt:border-primary"
          />
          <span className="min-w-0 flex-1">{option.label}</span>
        </button>
      ))}
      {freeText ? (
        <form
          className={!compact && options.length === 2 ? "sm:col-span-2" : undefined}
          onSubmit={(event) => {
            event.preventDefault();
            const answer = draft.trim();
            if (!answer) return;
            if (decision.kind === "question") {
              void run(async () => {
                await replyBotQuestion(environmentId, decision.question.id, answer);
                clearDraft();
              });
            } else if (decision.kind === "waiting") {
              void run(async () => {
                await continueBotItem(environmentId, decision.item.id, answer);
                clearDraft();
              });
            }
          }}
        >
          <Input
            size="sm"
            value={draft}
            disabled={busy}
            placeholder={
              decision.kind === "waiting"
                ? gt("Type your decision and press Enter")
                : gt("Type your answer and press Enter")
            }
            aria-label={decision.kind === "waiting" ? gt("Your decision") : gt("Your answer")}
            onChange={(event) => setDraftState({ id: decisionId, text: event.currentTarget.value })}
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
  readonly foldedMessages?: ReadonlyArray<BotFoldedProcessMessage> | undefined;
}) {
  const gt = useGT();
  const { demand, environmentId, foldedMessages } = props;
  const [stepsOpen, setStepsOpen] = useState(false);
  const [processOpen, setProcessOpen] = useState(false);
  const open = () => openBotDemand(environmentId, props.homeThreadKey, demand);
  const unseen = demand.status === "accepted" && demand.item !== null && !demand.item.seenAt;
  const doneSteps = demand.steps.filter((step) => step.state === "done").length;
  const progress = demand.steps.length > 0 ? doneSteps / demand.steps.length : 0;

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

  if (demand.status === "accepted") {
    return (
      <div
        ref={seenRef}
        className="my-0.5 flex w-full max-w-xl flex-col gap-1.5 rounded-xl border border-border/60 bg-card/70 px-3 py-2 text-xs text-foreground"
      >
        <button
          type="button"
          onClick={open}
          className="group/receipt flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span
            aria-hidden="true"
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-success/16 text-success-foreground"
          >
            <CheckIcon className="size-2.5" strokeWidth={3} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-foreground">{demand.title}</span>
            <span className="block line-clamp-1 text-muted-foreground">
              {botDemandConclusion(gt, demand)}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-muted-foreground transition-colors group-hover/receipt:text-foreground">
            {demand.board ? <span>{gt("View board")}</span> : null}
            <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
          </span>
        </button>
        {foldedMessages && foldedMessages.length > 0 ? (
          <div className="flex flex-col">
            <button
              type="button"
              aria-expanded={processOpen}
              onClick={() => setProcessOpen((value) => !value)}
              className="flex w-fit cursor-pointer items-center gap-1 rounded-md py-0.5 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <LayersIcon aria-hidden="true" className="size-3 shrink-0" />
              <span>
                {gt(
                  "{count, plural, one {{count} process message} other {{count} process messages}}",
                  {
                    count: foldedMessages.length,
                  },
                )}
              </span>
              <ChevronDownIcon
                aria-hidden="true"
                className={cn("size-3 shrink-0 transition-transform", processOpen && "rotate-180")}
              />
            </button>
            {processOpen ? (
              <div className="mt-1 flex flex-col divide-y divide-border/50 rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1">
                {foldedMessages.map((message) => (
                  <p
                    key={message.id}
                    className="py-1.5 leading-relaxed break-words whitespace-pre-wrap text-foreground/85"
                  >
                    {message.text}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      ref={seenRef}
      className={cn(
        "my-1 flex w-full max-w-xl flex-col gap-2.5 rounded-2xl border bg-card/80 p-4 text-sm text-foreground",
        demand.status === "needs_you" ? "border-warning/30" : "border-border/70",
      )}
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn(
            "size-2 shrink-0 rounded-full",
            demand.status === "needs_you" && "bg-warning",
            demand.status === "in_progress" && "bg-info",
          )}
        />
        <button
          type="button"
          onClick={open}
          className="group/title flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="truncate text-sm font-semibold text-foreground">{demand.title}</span>
          <ArrowUpRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/title:opacity-100"
          />
        </button>
        <BotStatusBadge status={demand.status} />
      </div>
      <button
        type="button"
        onClick={open}
        className="block w-full cursor-pointer text-left text-sm leading-relaxed text-pretty break-words whitespace-pre-wrap text-foreground/85 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {botDemandConclusion(gt, demand)}
      </button>
      {demand.board ? <BotGenUiBoard board={demand.board} compact /> : null}
      {demand.decision ? (
        <BotDecisionOptions
          environmentId={environmentId}
          decision={demand.decision}
          coordinatorThreadId={parseScopedThreadKey(props.homeThreadKey)?.threadId}
        />
      ) : null}
      {demand.steps.length > 0 ? (
        <div className="flex flex-col">
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-expanded={stepsOpen}
              onClick={() => setStepsOpen((value) => !value)}
              className="flex shrink-0 cursor-pointer items-center gap-1 rounded-md py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <ChevronDownIcon
                aria-hidden="true"
                className={cn("size-3 transition-transform", stepsOpen && "rotate-180")}
              />
              {stepsSummary(gt, demand)}
            </button>
            <div aria-hidden="true" className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{ width: `${progress * 100}%` }}
              />
            </div>
          </div>
          {stepsOpen ? (
            <div className="mt-2 flex flex-col gap-0.5 border-t border-border/50 pt-2">
              {demand.steps.map((step) => (
                <button
                  key={step.task.id}
                  type="button"
                  onClick={open}
                  className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-1.5 py-1.5 text-left outline-none transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
        </div>
      ) : null}
      {foldedMessages && foldedMessages.length > 0 ? (
        <div className="flex flex-col">
          <button
            type="button"
            aria-expanded={processOpen}
            onClick={() => setProcessOpen((value) => !value)}
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-xl border border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <LayersIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 text-left">
              {gt(
                "{count, plural, one {{count} process message} other {{count} process messages}}",
                {
                  count: foldedMessages.length,
                },
              )}
            </span>
            <ChevronDownIcon
              aria-hidden="true"
              className={cn("size-3.5 shrink-0 transition-transform", processOpen && "rotate-180")}
            />
          </button>
          {!processOpen ? (
            <>
              <div
                aria-hidden="true"
                className="mx-2 h-1 rounded-b-lg border-x border-b border-border/50 bg-muted/25"
              />
              <div
                aria-hidden="true"
                className="mx-4 h-1 rounded-b-lg border-x border-b border-border/40 bg-muted/15"
              />
            </>
          ) : (
            <div className="mt-2 flex flex-col divide-y divide-border/50 rounded-xl border border-border/50 bg-muted/25 px-3 py-1">
              {foldedMessages.map((message) => (
                <p
                  key={message.id}
                  className="py-2 text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground/85"
                >
                  {message.text}
                </p>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
