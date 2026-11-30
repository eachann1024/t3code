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

const sumKnown = (values: ReadonlyArray<number | null | undefined>) => {
  const known = values.filter((value): value is number => value != null);
  return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
};

const distinct = (values: ReadonlyArray<string | null>) => [
  ...new Set(values.filter((value): value is string => value !== null && value.length > 0)),
];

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
