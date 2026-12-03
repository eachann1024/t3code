import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { useQuietThreadShell } from "../state/entities";
import { useEnvironmentShellStatus } from "../state/shell";
import { useEnvironmentThread } from "../state/threads";
import { isThreadRouteSnapshotAuthoritative, resolveThreadRouteRenderState } from "../threadRoutes";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { BotAvatar } from "./BotAvatar";
import { openBotChildThread } from "./BotChildThreads";
import { BotDecisionOptions, BotStepIcon, botDemandConclusion } from "./BotDemandCard";
import { BotGenUiBoard } from "./BotGenUiBoard";
import { botRunInfoForTasks } from "./BotRunCard";
import { dropBotItem, useBotCollabState } from "./botCollabClient";
import type { BotDemand, BotDemandStep } from "./botDemands";
import { getBotForHomeThread } from "./botSelectors";
import { BotStatusBadge } from "./BotStatusBadge";
import type { BotRecord } from "./types";
import { useBotAction } from "./useBotAction";
import { useBotDemands } from "./useBotDemands";

type Gt = ReturnType<typeof useGT>;

function stepStateLabel(gt: Gt, step: BotDemandStep): string {
  switch (step.state) {
    case "done":
      return gt("Done", { $context: "Bot step status" });
    case "run":
      if (step.task.status === "queued") return gt("Queued", { $context: "Bot step status" });
      return gt("Working", { $context: "Bot step status" });
    case "stuck":
      return gt("Stuck", { $context: "Bot step status" });
    case "failed":
      return gt("Failed", { $context: "Bot step status" });
    case "wait":
      return gt("Waiting for you", { $context: "Bot step status" });
    case "retried":
      if (step.task.status === "cancelled") return gt("Cancelled", { $context: "Bot step status" });
      return gt("Replaced by a retry", { $context: "Bot step status" });
  }
}

function costText(costUsd: number | null): string | null {
  if (costUsd === null) return null;
  return costUsd > 0 && costUsd < 0.01 ? `<${formatUsd(0.01)}` : formatUsd(costUsd);
}

const NESTED_STEP_CONTROL =
  "a, button, input, textarea, select, label, [contenteditable='true'], [contenteditable='plaintext-only']";

/** A click on a decision, answer field, or link stays there. A drag that selected text does too. */
function stepClickOpensWorker(event: MouseEvent<HTMLElement>): boolean {
  const node = event.target;
  const target = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
  if (!target || !event.currentTarget.contains(target)) return false;
  if (target.closest(NESTED_STEP_CONTROL)) return false;
  const selection = window.getSelection();
  return !(
    selection &&
    !selection.isCollapsed &&
    (event.currentTarget.contains(selection.anchorNode) ||
      event.currentTarget.contains(selection.focusNode))
  );
}

function stepKeyOpensWorker(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.target !== event.currentTarget) return false;
  if (event.key !== "Enter" && event.key !== " ") return false;
  event.preventDefault();
  return true;
}

/**
 * One Bot item's detail inside a right-panel tab: where it ended up, the verification note, and
 * every step. A step opens that worker's conversation as another tab in the same bar.
 */
export function BotDemandDetailPane(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly demandKey: string;
  readonly title: string;
}) {
  const gt = useGT();
  const { snapshot, hasSnapshot, connected, loading, error } = useBotCollabState(
    props.environmentId,
  );
  const bot = getBotForHomeThread(snapshot, props.threadRef.threadId);
  const { all } = useBotDemands(props.environmentId, bot);
  const demand = all.find((entry) => entry.key === props.demandKey) ?? null;
  if (!demand || !bot) {
    const detail =
      error !== null && !loading
        ? gt("This item could not be loaded.")
        : hasSnapshot && connected
          ? gt("This item is no longer here.")
          : gt("Loading this item.");
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center gap-2.5 border-b px-4 py-3.5">
          <h2 className="min-w-0 flex-1 truncate text-base font-semibold">{props.title}</h2>
        </div>
        <p className="px-4 py-3.5 text-sm text-muted-foreground">{detail}</p>
      </div>
    );
  }
  return (
    <DemandDetailBody
      key={props.demandKey}
      environmentId={props.environmentId}
      bot={bot}
      demand={demand}
      onOpenWorker={(threadId) => openBotChildThread(props.threadRef, threadId)}
    />
  );
}

function DemandDetailBody(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly demand: BotDemand;
  readonly onOpenWorker: (threadId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { busy, run } = useBotAction();
  const { demand } = props;
  const { snapshot } = useBotCollabState(props.environmentId);
  const { timestampFormat } = useEnvironmentSettings(props.environmentId);
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const past = (iso: string) =>
    formatDayAwareTimestamp(iso, timestampFormat, nowMs, undefined, messages);
  const span = (startedAt: string, endedAt: string | null) => {
    const ms = (endedAt ? Date.parse(endedAt) : nowMs) - Date.parse(startedAt);
    return Number.isFinite(ms) ? formatDuration(Math.max(1_000, ms), messages) : null;
  };

  const item = demand.item;
  const info = botRunInfoForTasks(
    demand.tasks.map((task) => task.id),
    snapshot,
    {
      startedAt: item?.createdAt ?? demand.anchorAt,
      endedAt: demand.status === "accepted" ? (item?.closedAt ?? null) : null,
    },
  );
  const duration = span(info.startedAt, demand.status === "accepted" ? info.endedAt : null);
  const cost = costText(info.costUsd);
  const metrics = [
    duration ? { label: gt("Duration"), value: duration } : null,
    cost ? { label: gt("Cost"), value: cost } : null,
    info.totalTokens !== null
      ? { label: gt("Tokens"), value: formatTokens(info.totalTokens) }
      : null,
    { label: gt("Started"), value: past(info.startedAt) },
    demand.iterations.length > 1
      ? { label: gt("Iterations"), value: String(demand.iterations.length) }
      : null,
  ].filter((metric) => metric !== null);

  const review = demand.status === "accepted" ? demand.review : null;

  const groups = (() => {
    if (demand.iterations.length <= 1) {
      return [{ number: 1, title: null, conclusion: null, steps: demand.steps }];
    }
    const groupedIds = new Set(
      demand.iterations.flatMap((group) => group.steps.map((step) => step.task.id)),
    );
    const ungrouped = demand.steps.filter((step) => !groupedIds.has(step.task.id));
    return ungrouped.length === 0
      ? demand.iterations
      : [...demand.iterations, { number: null, title: null, conclusion: null, steps: ungrouped }];
  })();

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2.5 border-b px-4 py-3.5">
        {item ? (
          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
            #{item.number}
          </span>
        ) : null}
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold">{demand.title}</h2>
        <BotStatusBadge status={demand.status} />
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
        <section className="flex flex-col gap-3 px-4 py-3.5">
          <div className="flex flex-wrap gap-2">
            {metrics.map((metric) => (
              <div
                key={metric.label}
                className="flex max-w-full min-w-24 flex-auto flex-col gap-0.5 rounded-xl bg-muted/35 px-3 py-2"
              >
                <span className="text-2xs font-medium break-words text-muted-foreground">
                  {metric.label}
                </span>
                <span className="font-mono text-sm font-semibold break-words tabular-nums">
                  {metric.value}
                </span>
              </div>
            ))}
          </div>
          <div>
            <p
              className={cn(
                "mb-1.5 text-xs font-medium",
                demand.status === "needs_you" ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              {demand.status === "needs_you" ? gt("Why this needs you") : gt("Conclusion")}
            </p>
            <p className="text-sm leading-relaxed break-words whitespace-pre-wrap">
              {demand.status === "accepted" && item?.conclusion
                ? item.conclusion
                : botDemandConclusion(gt, demand)}
            </p>
          </div>
          {demand.board ? (
            <div>
              <p className="mb-1.5 text-xs font-medium text-muted-foreground">
                {gt("Summary board")}
              </p>
              <BotGenUiBoard board={demand.board} />
            </div>
          ) : null}
          {demand.decision ? (
            <div>
              <p className="text-xs font-medium text-muted-foreground">{gt("Choose an option")}</p>
              <BotDecisionOptions
                environmentId={props.environmentId}
                decision={demand.decision}
                coordinatorThreadId={props.bot.homeThreadId}
              />
            </div>
          ) : item &&
            demand.status !== "accepted" &&
            demand.steps.every((step) => step.state !== "run" && step.state !== "failed") ? (
            <div className="flex items-center gap-2 pt-1">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await dropBotItem(props.environmentId, item.id);
                  })
                }
              >
                {gt("Drop it")}
              </Button>
            </div>
          ) : null}
        </section>
        {review ? (
          <section className="px-4 py-3.5">
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">
              {gt("Verification note")}
            </p>
            <div className="flex items-start gap-3 rounded-xl bg-muted/35 p-3.5">
              <BotAvatar
                color={props.bot.avatar.color}
                image={props.bot.avatar.image}
                size="xs"
                className="mt-0.5 shrink-0"
              />
              <div className="min-w-0 flex-1">
                <p className="text-sm leading-relaxed break-words whitespace-pre-wrap">{review}</p>
                {item?.closedAt ? (
                  <p className="mt-1.5 text-2xs text-muted-foreground tabular-nums">
                    {props.bot.name} · {past(item.closedAt)}
                  </p>
                ) : null}
              </div>
            </div>
          </section>
        ) : null}
        {demand.steps.length > 0 ? (
          <section className="px-4 py-3.5">
            <p className="mb-2 text-xs font-medium text-muted-foreground">{gt("Steps")}</p>
            {groups.map((group) => (
              <div key={group.number ?? "ungrouped"} className="flex flex-col gap-1.5">
                {group.title && group.number !== null ? (
                  <p className="pt-1.5 text-2xs font-medium text-muted-foreground">
                    {gt("Round {number}: {title}", { number: group.number, title: group.title })}
                  </p>
                ) : null}
                {group.conclusion ? <p className="pt-0.5 text-xs">{group.conclusion}</p> : null}
                {group.steps.map((step) => {
                  // The header and the line above already say all of this for a demand with one step.
                  const onlyRunningStep = demand.steps.length === 1 && step.state === "run";
                  const stepInfo = botRunInfoForTasks([step.task.id], snapshot, {
                    startedAt: step.task.createdAt,
                    endedAt: null,
                  });
                  const stepDuration =
                    step.task.status === "queued" || onlyRunningStep
                      ? null
                      : span(stepInfo.startedAt, step.state === "run" ? null : stepInfo.endedAt);
                  const stepCost = costText(stepInfo.costUsd);
                  const model = stepInfo.models[0] ?? step.task.model;
                  const threadId = step.task.workerThreadId;
                  const openWorker = threadId === null ? null : () => props.onOpenWorker(threadId);
                  const earlierThreadIds = (snapshot.ownedThreads ?? [])
                    .filter((owned) => owned.taskId === step.task.id && owned.threadId !== threadId)
                    .map((owned) => owned.threadId);
                  return (
                    <div
                      key={step.task.id}
                      role={openWorker ? "button" : undefined}
                      tabIndex={openWorker ? 0 : undefined}
                      aria-label={
                        openWorker ? step.task.title.trim() || stepStateLabel(gt, step) : undefined
                      }
                      onClick={
                        openWorker
                          ? (event) => {
                              if (!stepClickOpensWorker(event)) return;
                              openWorker();
                            }
                          : undefined
                      }
                      onKeyDown={
                        openWorker
                          ? (event) => {
                              if (stepKeyOpensWorker(event)) openWorker();
                            }
                          : undefined
                      }
                      className={cn(
                        "flex items-start gap-3 rounded-xl bg-muted/30 px-3.5 py-3 transition-colors",
                        openWorker &&
                          "cursor-pointer outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      )}
                    >
                      <BotStepIcon state={step.state} queued={step.task.status === "queued"} />
                      <div className="min-w-0 flex-1">
                        <p className="flex items-start gap-1.5 text-sm leading-snug font-medium break-words">
                          <span className="min-w-0 flex-1">{step.task.title}</span>
                          {openWorker ? (
                            <ArrowUpRightIcon
                              aria-hidden
                              className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            />
                          ) : null}
                        </p>
                        {step.line && !onlyRunningStep ? (
                          <p className="mt-px text-xs leading-snug break-words text-muted-foreground">
                            {step.line}
                          </p>
                        ) : null}
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground tabular-nums">
                          {onlyRunningStep ? null : (
                            <span className="inline-flex items-center rounded bg-background/70 px-1.5 py-0.5 font-medium text-foreground/80">
                              {stepStateLabel(gt, step)}
                            </span>
                          )}
                          {model ? (
                            <span className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-2xs">
                              {model}
                            </span>
                          ) : null}
                          {stepDuration ? <span>{stepDuration}</span> : null}
                          {stepCost ? <span>{stepCost}</span> : null}
                          {earlierThreadIds.map((earlierId) => (
                            <EarlierAttemptButton
                              key={earlierId}
                              environmentId={props.environmentId}
                              threadId={earlierId}
                              onOpen={() => props.onOpenWorker(earlierId)}
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </section>
        ) : null}
      </div>
    </div>
  );
}

function EarlierAttemptButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const threadId = ThreadId.make(props.threadId);
  const threadRef = scopeThreadRef(props.environmentId, threadId);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(props.environmentId),
  );
  const unlistedDetail = useEnvironmentThread(
    shell === null ? props.environmentId : null,
    shell === null ? threadId : null,
  );
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null || shell?.archivedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
  });
  if (renderState !== "ready") return null;
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        props.onOpen();
      }}
      className="cursor-pointer underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {gt("Open the earlier attempt")}
    </button>
  );
}
