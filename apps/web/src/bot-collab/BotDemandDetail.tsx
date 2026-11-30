import type { EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useMessages } from "gt-react";

import { Sheet, SheetPopup, SheetTitle } from "../components/ui/sheet";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { BotDecisionOptions, BotStepIcon, botDemandConclusion } from "./BotDemandCard";
import { botRunInfoForTasks } from "./BotRunCard";
import { useBotCollabState } from "./botCollabClient";
import { useBotDemandDetailStore } from "./botDemandDetailStore";
import type { BotDemand, BotDemandStep } from "./botDemands";
import { BotStatusBadge } from "./BotStatusBadge";
import type { BotRecord } from "./types";
import { useBotDemands } from "./useBotDemands";

type Gt = ReturnType<typeof useGT>;

function stepStateLabel(gt: Gt, step: BotDemandStep): string {
  switch (step.state) {
    case "done":
      return gt("Done", { $context: "Bot step status" });
    case "run":
      return gt("Working", { $context: "Bot step status" });
    case "wait":
      return gt("Waiting for you", { $context: "Bot step status" });
    case "retried":
      return gt("Replaced by a retry", { $context: "Bot step status" });
  }
}

function costText(costUsd: number | null): string | null {
  if (costUsd === null) return null;
  return costUsd > 0 && costUsd < 0.01 ? `<${formatUsd(0.01)}` : formatUsd(costUsd);
}

/**
 * The side detail of one demand: where it ended up, the Bot's acceptance note, and every step
 * with its model, time and cost. A step opens its original conversation beside the chat.
 */
export function BotDemandDetail(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotRecord;
  readonly homeThreadKey: string;
  readonly onOpenWorker: (threadId: string) => void;
}) {
  const open = useBotDemandDetailStore((state) => state.open);
  const close = useBotDemandDetailStore((state) => state.close);
  const { all } = useBotDemands(props.environmentId, props.bot);
  const demand =
    open && open.homeThreadKey === props.homeThreadKey
      ? (all.find((entry) => entry.key === open.demandKey) ?? null)
      : null;
  return (
    <Sheet
      open={demand !== null}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <SheetPopup
        side="right"
        className="mt-(--workspace-topbar-height) h-[calc(100%-var(--workspace-topbar-height))] max-h-[calc(100%-var(--workspace-topbar-height))] max-w-[460px]"
      >
        {demand ? (
          <DemandDetailBody
            environmentId={props.environmentId}
            bot={props.bot}
            demand={demand}
            onOpenWorker={(threadId) => {
              close();
              props.onOpenWorker(threadId);
            }}
          />
        ) : null}
      </SheetPopup>
    </Sheet>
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
  const metaLine = [
    item ? `#${item.number}` : null,
    demand.iterations.length > 1
      ? gt("{count, plural, one {{count} iteration} other {{count} iterations}}", {
          count: demand.iterations.length,
        })
      : null,
    gt("started {time}", { time: past(info.startedAt) }),
    duration
      ? demand.status === "accepted"
        ? gt("took {duration}", { duration })
        : gt("{duration} so far", { duration })
      : null,
    cost ? gt("cost {cost}", { cost }) : null,
    info.totalTokens !== null
      ? gt("{tokens} tokens", { tokens: formatTokens(info.totalTokens) })
      : null,
  ].filter((part) => part !== null);

  const review =
    demand.status === "accepted"
      ? (demand.review ??
        (demand.autoAccepted ? gt("Every step finished and landed; nothing is left open.") : null))
      : demand.status === "needs_you"
        ? gt("It goes on once you decide; it is accepted only when everything is done.")
        : gt("Once everything is done, {name} writes the acceptance note here.", {
            name: props.bot.name,
          });

  const groups =
    demand.iterations.length > 1
      ? demand.iterations
      : [{ number: 1, title: null, conclusion: null, steps: demand.steps }];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2.5 border-b px-4 py-3.5 pe-12">
        <div className="min-w-0 flex-1">
          <SheetTitle>
            <span className="block truncate text-base">{demand.title}</span>
          </SheetTitle>
        </div>
        <BotStatusBadge status={demand.status} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <section className="px-4 py-3.5">
          <p className="mb-1.5 text-xs text-muted-foreground">{gt("Conclusion")}</p>
          <p className="text-sm leading-relaxed whitespace-pre-wrap">
            {demand.status === "accepted" && item?.conclusion
              ? item.conclusion
              : botDemandConclusion(gt, demand)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {metaLine.join(" · ")}
          </p>
          {demand.decision ? (
            <BotDecisionOptions environmentId={props.environmentId} decision={demand.decision} />
          ) : null}
        </section>
        {review ? (
          <section className="border-t px-4 py-3.5">
            <p className="mb-1.5 text-xs text-muted-foreground">{gt("Acceptance note")}</p>
            <div
              className={
                demand.status === "accepted"
                  ? "rounded-xl bg-muted px-3 py-2.5 text-sm leading-relaxed whitespace-pre-wrap"
                  : "rounded-xl bg-muted px-3 py-2.5 text-sm leading-relaxed text-muted-foreground"
              }
            >
              {review}
              {demand.status === "accepted" && item?.closedAt ? (
                <div className="mt-1 text-2xs text-muted-foreground">
                  {props.bot.name} · {past(item.closedAt)}
                </div>
              ) : null}
            </div>
          </section>
        ) : null}
        {demand.steps.length > 0 ? (
          <section className="border-t px-4 py-3.5">
            <p className="mb-1.5 text-xs text-muted-foreground">{gt("Steps")}</p>
            {groups.map((group) => (
              <div key={group.number}>
                {group.title ? (
                  <p className="pt-2 text-2xs font-medium text-muted-foreground">
                    {gt("Round {number}: {title}", { number: group.number, title: group.title })}
                  </p>
                ) : null}
                {group.conclusion ? <p className="pt-0.5 text-xs">{group.conclusion}</p> : null}
                {group.steps.map((step) => {
                  const stepInfo = botRunInfoForTasks([step.task.id], snapshot, {
                    startedAt: step.task.createdAt,
                    endedAt: null,
                  });
                  const stepDuration =
                    step.task.status === "queued"
                      ? null
                      : span(stepInfo.startedAt, step.state === "run" ? null : stepInfo.endedAt);
                  const stepCost = costText(stepInfo.costUsd);
                  const model = stepInfo.models[0] ?? step.task.model;
                  const threadId = step.task.workerThreadId;
                  const earlierThreadIds = (snapshot.ownedThreads ?? [])
                    .filter((owned) => owned.taskId === step.task.id && owned.threadId !== threadId)
                    .map((owned) => owned.threadId);
                  return (
                    <div
                      key={step.task.id}
                      className="flex gap-2.5 border-t py-2.5 first:border-t-0"
                    >
                      <BotStepIcon state={step.state} />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm leading-snug font-medium">{step.task.title}</p>
                        {step.line ? (
                          <p className="mt-px text-xs leading-snug text-muted-foreground">
                            {step.line}
                          </p>
                        ) : null}
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground tabular-nums">
                          <span className="inline-flex h-4 items-center rounded bg-muted px-1.5 font-medium text-foreground/80">
                            {stepStateLabel(gt, step)}
                          </span>
                          {model ? <span>{model}</span> : null}
                          {stepDuration ? <span>{stepDuration}</span> : null}
                          {stepCost ? <span>{stepCost}</span> : null}
                          {threadId ? (
                            <button
                              type="button"
                              onClick={() => props.onOpenWorker(threadId)}
                              className="cursor-pointer underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              {gt("Open the original conversation")}
                            </button>
                          ) : null}
                          {earlierThreadIds.map((earlierId) => (
                            <button
                              key={earlierId}
                              type="button"
                              onClick={() => props.onOpenWorker(earlierId)}
                              className="cursor-pointer underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              {gt("Open the earlier attempt")}
                            </button>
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
