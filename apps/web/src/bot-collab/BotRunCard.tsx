import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react";
import { Fragment, type ReactElement, type ReactNode } from "react";

import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../components/ui/preview-card";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { cn } from "../lib/utils";
import { formatDateTimeTimestamp } from "../timestampFormat";
import type { BotCollabSnapshot, BotTaskRecord, BotTaskStats } from "./types";

/** What a run hover card shows, summed across the worker runs behind it. */
export interface BotRunInfo {
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly models: ReadonlyArray<string>;
  readonly efforts: ReadonlyArray<string>;
  readonly totalTokens: number | null;
  readonly tokensPerSecond: number | null;
  readonly cacheHitRate: number | null;
  readonly costUsd: number | null;
  readonly costEstimated: boolean;
  /** owner_configured: the model from Bot settings. owner_named: the owner named this model. */
  readonly modelSource: "owner_configured" | "owner_named" | null;
}

export interface BotRunHoverMeta {
  readonly source?: string | null;
  readonly waiting?: string | null;
  readonly idle?: string | null;
}

const sumKnown = (values: ReadonlyArray<number | null | undefined>) => {
  const known = values.filter((value): value is number => value != null);
  return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
};

const distinct = (values: ReadonlyArray<string | null>) => [
  ...new Set(values.filter((value): value is string => value !== null && value.length > 0)),
];

function formatCostValue(costUsd: number): string {
  return costUsd > 0 && costUsd < 0.01 ? `<${formatUsd(0.01)}` : formatUsd(costUsd);
}

const isTaskFinished = (task: BotTaskRecord) =>
  task.status === "completed" || task.status === "failed" || task.status === "cancelled";

/**
 * Sums the worker runs behind `taskIds`. A task the server has not read stats for yet
 * (a run that just started) still shows its own model and start time.
 */
export function botRunInfoForTasks(
  taskIds: ReadonlyArray<string>,
  snapshot: Pick<BotCollabSnapshot, "tasks" | "taskStatsByTaskId">,
  fallback: { readonly startedAt: string; readonly endedAt: string | null },
): BotRunInfo {
  const runs = taskIds.flatMap((taskId): Array<BotTaskStats> => {
    const stats = snapshot.taskStatsByTaskId?.[taskId];
    if (stats) return [stats];
    const task = snapshot.tasks.find((entry) => entry.id === taskId);
    if (!task || task.status === "queued") return [];
    return [
      {
        startedAt: task.createdAt,
        endedAt: isTaskFinished(task) ? (task.workerDoneSubmittedAt ?? task.updatedAt) : null,
        model: task.model,
        effort: null,
        totalTokens: null,
        outputTokens: null,
        activeMs: null,
      },
    ];
  });
  const modelSource = (() => {
    const named = taskIds.some((taskId) => {
      const task = snapshot.tasks.find((entry) => entry.id === taskId);
      return Boolean(task?.targetReason);
    });
    if (named) return "owner_named" as const;
    return taskIds.length > 0 ? ("owner_configured" as const) : null;
  })();
  if (runs.length === 0) {
    return {
      ...fallback,
      models: [],
      efforts: [],
      totalTokens: null,
      tokensPerSecond: null,
      cacheHitRate: null,
      costUsd: null,
      costEstimated: false,
      modelSource,
    };
  }
  const outputTokens = sumKnown(runs.map((run) => run.outputTokens));
  const activeMs = sumKnown(runs.map((run) => run.activeMs));
  const cachedInputTokens = sumKnown(runs.map((run) => run.cachedInputTokens));
  const cacheInputTokens = sumKnown(runs.map((run) => run.cacheInputTokens));
  const allHaveCost = runs.every((run) => run.costUsd != null);
  const costUsd = allHaveCost ? runs.reduce((sum, run) => sum + (run.costUsd ?? 0), 0) : null;
  const ends = runs.map((run) => run.endedAt);
  return {
    startedAt: runs.map((run) => run.startedAt).toSorted()[0] ?? fallback.startedAt,
    endedAt: ends.includes(null) ? null : (ends.toSorted().at(-1) ?? null),
    models: distinct(runs.map((run) => run.model)),
    efforts: distinct(runs.map((run) => run.effort)),
    totalTokens: sumKnown(runs.map((run) => run.totalTokens)),
    tokensPerSecond:
      outputTokens !== null && activeMs !== null && activeMs > 0
        ? outputTokens / (activeMs / 1000)
        : null,
    cacheHitRate:
      cachedInputTokens !== null && cacheInputTokens !== null && cacheInputTokens > 0
        ? cachedInputTokens / cacheInputTokens
        : null,
    costUsd,
    costEstimated: costUsd !== null && runs.some((run) => run.costEstimated === true),
    modelSource,
  };
}

const MODEL_SLOT = "\u0000";

export function BotRunCard({
  info,
  meta,
  timestampFormat = "locale",
}: {
  readonly info: BotRunInfo;
  readonly meta?: BotRunHoverMeta | undefined;
  readonly timestampFormat?: TimestampFormat | undefined;
}) {
  const gt = useGT();
  const speed = info.tokensPerSecond;
  const formatTime = (iso: string) => formatDateTimeTimestamp(iso, timestampFormat) || null;
  // Keeps the translated word order around the model, which renders as a middle-truncated node.
  const [before = "", after = ""] = (
    info.modelSource === "owner_named"
      ? gt("{model} · named by owner", { model: MODEL_SLOT })
      : info.modelSource === "owner_configured"
        ? gt("{model} · configured by owner", { model: MODEL_SLOT })
        : MODEL_SLOT
  ).split(MODEL_SLOT);
  const rows: ReadonlyArray<{
    readonly label: string;
    readonly value: string | null;
    readonly wrap?: boolean;
    readonly node?: ReactNode;
  }> = [
    { label: gt("Source"), value: meta?.source ?? null },
    { label: gt("Waiting"), value: meta?.waiting ?? null, wrap: true },
    { label: gt("Idle"), value: meta?.idle ?? null },
    { label: gt("Started"), value: formatTime(info.startedAt) },
    {
      label: gt("Ended"),
      value:
        info.endedAt === null
          ? gt("In progress", { $context: "an item that has not ended yet" })
          : formatTime(info.endedAt),
    },
    {
      label: gt("Model"),
      value: info.models.length === 0 ? null : info.models.join(", "),
      node: (
        <span className="flex min-w-0 items-baseline">
          {before ? <span className="shrink-0 whitespace-pre">{before}</span> : null}
          {info.models.map((model, index) => (
            <Fragment key={model}>
              {index > 0 ? <span className="shrink-0 whitespace-pre">, </span> : null}
              <MiddleTruncate value={model} />
            </Fragment>
          ))}
          {after ? <span className="shrink-0 whitespace-pre">{after}</span> : null}
        </span>
      ),
    },
    {
      label: gt("Tokens used"),
      value: info.totalTokens === null ? null : formatTokens(info.totalTokens),
    },
    {
      label: gt("Average speed"),
      value:
        speed === null
          ? null
          : gt("{speed} tokens/s (incl. tool wait)", {
              speed: speed >= 100 ? Math.round(speed) : speed.toFixed(1),
            }),
    },
    {
      label: gt("Cache hit rate"),
      value: info.cacheHitRate === null ? null : formatPercent(info.cacheHitRate),
    },
    {
      label: gt("Session cost"),
      value:
        info.costUsd === null
          ? null
          : info.costEstimated
            ? gt("{cost} (est.)", { cost: formatCostValue(info.costUsd) })
            : formatCostValue(info.costUsd),
    },
    {
      label: gt("Thinking effort"),
      value: info.efforts.length > 0 ? info.efforts.join(", ") : null,
    },
  ];
  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
      {rows.map(({ label, value, wrap, node }) =>
        value === null ? null : (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd
              className={cn(
                "m-0 text-foreground/90 tabular-nums",
                wrap ? "break-words whitespace-normal" : "truncate",
              )}
            >
              {node ?? value}
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}

/**
 * The one hover card for a worker run: the Items list (card opens left) and the sidebar worker
 * rows (card opens right) share it, so delay, look and rows stay identical. A queued task has
 * not started, so `waitingReason` replaces the stats and no second popup competes with it.
 */
export function BotRunHoverCard({
  render,
  side,
  info,
  meta,
  waitingReason,
  timestampFormat,
}: {
  readonly render: ReactElement;
  readonly side: "left" | "right";
  readonly info: BotRunInfo;
  readonly meta?: BotRunHoverMeta | undefined;
  readonly waitingReason?: string | null | undefined;
  readonly timestampFormat?: TimestampFormat | undefined;
}) {
  return (
    <PreviewCard>
      <PreviewCardTrigger render={render} delay={500} />
      <PreviewCardPopup side={side} align="start" className="max-w-72">
        <div className="px-3 py-2">
          {waitingReason ? (
            <p className="m-0 text-xs break-words text-foreground/90">{waitingReason}</p>
          ) : (
            <BotRunCard info={info} meta={meta} timestampFormat={timestampFormat} />
          )}
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}
