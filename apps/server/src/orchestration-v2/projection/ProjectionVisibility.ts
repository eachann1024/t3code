import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProjectedTurnItem,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  RunId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";

function messageIdForTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.messageId;
    default:
      return null;
  }
}

export function sortMessagesByTurnItemOrder(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  messageOrdinals = new Map<string, number>(),
): Array<OrchestrationV2ConversationMessage> {
  for (const turnItem of turnItems) {
    const messageId = messageIdForTurnItem(turnItem);
    if (messageId === null) {
      continue;
    }
    const existing = messageOrdinals.get(messageId);
    if (existing === undefined || turnItem.ordinal < existing) {
      messageOrdinals.set(messageId, turnItem.ordinal);
    }
  }

  return messages.toSorted((left, right) => {
    const leftOrdinal = messageOrdinals.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrdinal = messageOrdinals.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrdinal !== rightOrdinal) {
      return leftOrdinal - rightOrdinal;
    }

    const leftCreatedAt = DateTime.toEpochMillis(left.createdAt);
    const rightCreatedAt = DateTime.toEpochMillis(right.createdAt);
    if (leftCreatedAt !== rightCreatedAt) {
      return leftCreatedAt - rightCreatedAt;
    }

    return left.id.localeCompare(right.id);
  });
}

export function activeLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  return projection.turnItems.filter(isVisible).map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

function localVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  return activeLocalTurnItems(projection);
}

function inheritedVisibleTurnItemsFromLocalItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  return items.map((item) => ({
    visibility: "inherited" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

export function withLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    visibleTurnItems: localVisibleTurnItems(projection),
  };
}

function renumberVisibleTurnItems(
  rows: ReadonlyArray<Omit<OrchestrationV2ProjectedTurnItem, "position">>,
  offset = 0,
): Array<OrchestrationV2ProjectedTurnItem> {
  return rows.map((row, position) => ({ ...row, position: position + offset }));
}

export function makeForkMarkerTurnItem(input: {
  readonly targetProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly sourceThreadId: ThreadId;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Extract<OrchestrationV2TurnItem, { type: "fork" }> {
  const createdAt = input.targetProjection.thread.createdAt;
  return {
    id: TurnItemId.make(`turn-item:fork:${input.targetProjection.thread.id}`),
    threadId: input.targetProjection.thread.id,
    runId: null,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Forked from conversation",
    startedAt: null,
    completedAt: createdAt,
    updatedAt: createdAt,
    type: "fork",
    source: { type: "run", threadId: input.sourceThreadId, runId: input.sourceRunId },
    targetThreadId: input.targetProjection.thread.id,
  };
}

export function isTurnItemAtOrBeforeRun(input: {
  readonly historyOrigin: OrchestrationV2ThreadProjection["thread"]["historyOrigin"];
  readonly itemRunId: OrchestrationV2TurnItem["runId"];
  readonly runOrdinalById: ReadonlyMap<NonNullable<OrchestrationV2TurnItem["runId"]>, number>;
  readonly sourceRunOrdinal: number;
}): boolean {
  if (input.itemRunId === null) {
    return input.historyOrigin === "v1_import";
  }
  const ordinal = input.runOrdinalById.get(input.itemRunId);
  return ordinal !== undefined && ordinal <= input.sourceRunOrdinal;
}

// Run ordinals enforce the fork cutoff; this keeps later rollbacks from hiding
// inherited history while retaining cancellation evidence for undelivered input.
export function createInheritedTurnItemVisibility(
  source: Parameters<typeof createOrchestrationV2TurnItemVisibility>[0],
) {
  const cancelledRunIds = new Set(
    source.attempts
      .filter((attempt) => attempt.status === "cancelled")
      .map((attempt) => attempt.runId),
  );
  return createOrchestrationV2TurnItemVisibility({
    ...source,
    runs: source.runs.flatMap((run) =>
      run.status !== "rolled_back"
        ? [run]
        : cancelledRunIds.has(run.id)
          ? [{ ...run, status: "cancelled" as const }]
          : [],
    ),
  });
}

// Rollback stamps completedAt; a fork made after the rewind never received that run.
function runRolledBackAt(run: Pick<OrchestrationV2Run, "status" | "completedAt">) {
  return run.status === "rolled_back" ? run.completedAt : null;
}

export function isRolledBackBeforeFork(
  rolledBackAt: DateTime.Utc | null,
  forkCreatedAt: DateTime.Utc,
): boolean {
  return rolledBackAt !== null && DateTime.isLessThan(rolledBackAt, forkCreatedAt);
}

export function forkInheritedRunOrdinals(
  runs: ReadonlyArray<OrchestrationV2Run>,
  forkCreatedAt: DateTime.Utc,
): Map<RunId, number> {
  return new Map(
    runs
      .filter((run) => !isRolledBackBeforeFork(runRolledBackAt(run), forkCreatedAt))
      .map((run) => [run.id, run.ordinal]),
  );
}

export function forkMemberRunOrdinals(
  runs: ReadonlyArray<OrchestrationV2Run>,
  inheritedRunIds: ReadonlyArray<RunId>,
): Map<RunId, number> {
  const membership = new Set(inheritedRunIds);
  return new Map(runs.filter((run) => membership.has(run.id)).map((run) => [run.id, run.ordinal]));
}

function visibleTurnItemsThroughRun(input: {
  readonly sourceProjection: OrchestrationV2ThreadProjection;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
  readonly inheritedRunIds: ReadonlyArray<RunId>;
}): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  const sourceRun = input.sourceProjection.runs.find((run) => run.id === input.sourceRunId);
  if (sourceRun === undefined) {
    return [];
  }

  const runOrdinalById = forkMemberRunOrdinals(input.sourceProjection.runs, input.inheritedRunIds);
  const isVisible = createInheritedTurnItemVisibility({
    runs: input.sourceProjection.runs,
    attempts: input.sourceProjection.attempts,
    items: input.sourceProjection.turnItems,
  });
  const inheritedPrefix = input.sourceProjection.visibleTurnItems
    .filter(
      (row) => row.item.threadId !== input.sourceProjection.thread.id || row.item.type === "fork",
    )
    .map((row) => ({
      visibility: "inherited" as const,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: row.item,
    }));
  const localPrefix = inheritedVisibleTurnItemsFromLocalItems(
    input.sourceProjection.turnItems.filter(
      (item) =>
        isVisible(item) &&
        isTurnItemAtOrBeforeRun({
          historyOrigin: input.sourceProjection.thread.historyOrigin,
          itemRunId: item.runId,
          runOrdinalById,
          sourceRunOrdinal: sourceRun.ordinal,
        }),
    ),
  );

  return [...inheritedPrefix, ...localPrefix];
}

// Side chats show only their own rows; the fork transfer carries the parent's context to the model.
export function inheritedRunFork(thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "lineage">) {
  return thread.forkedFrom?.type === "run" && thread.lineage.sideChat !== true
    ? thread.forkedFrom
    : null;
}

export function buildVisibleTurnItems(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly sourceProjection: OrchestrationV2ThreadProjection | null;
  readonly inheritedRowCount?: number;
  readonly inheritedRunIds?: ReadonlyArray<RunId>;
}): Array<OrchestrationV2ProjectedTurnItem> {
  const forkedFrom = inheritedRunFork(input.projection.thread);
  if (
    forkedFrom === null ||
    (input.sourceProjection === null && input.inheritedRowCount === undefined)
  ) {
    return localVisibleTurnItems(input.projection);
  }

  const inherited =
    input.sourceProjection === null
      ? []
      : visibleTurnItemsThroughRun({
          sourceProjection: input.sourceProjection,
          sourceRunId: forkedFrom.runId,
          inheritedRunIds: input.inheritedRunIds ?? [],
        });
  const markerItem = makeForkMarkerTurnItem({
    targetProjection: input.projection,
    sourceThreadId: forkedFrom.threadId,
    sourceRunId: forkedFrom.runId,
  });
  const local = activeLocalTurnItems(input.projection).map((row) => ({
    visibility: "local" as const,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    item: row.item,
  }));

  return renumberVisibleTurnItems(
    [
      ...inherited,
      {
        visibility: "synthetic",
        sourceThreadId: forkedFrom.threadId,
        sourceItemId: markerItem.id,
        item: markerItem,
      },
      ...local,
    ],
    input.inheritedRowCount ?? 0,
  );
}
