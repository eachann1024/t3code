import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import type { BotTaskRecord, BotTaskStats } from "./types.ts";

/** A worker task's run as its thread recorded it: when, which model, and what it spent. */
export function botTaskStatsFrom(
  task: BotTaskRecord,
  records: Pick<OrchestrationV2ThreadProjection, "thread" | "providerTurns">,
): BotTaskStats {
  const selection = records.thread.modelSelection;
  let started: DateTime.Utc | null = null;
  let ended: DateTime.Utc | null = null;
  let totalTokens = 0;
  let outputTokens = 0;
  let activeMs = 0;
  let reported = false;
  for (const turn of records.providerTurns) {
    const start = turn.startedAt ? DateTime.toEpochMillis(turn.startedAt) : null;
    const end = turn.completedAt ? DateTime.toEpochMillis(turn.completedAt) : null;
    if (turn.startedAt && (started === null || DateTime.isLessThan(turn.startedAt, started))) {
      started = turn.startedAt;
    }
    if (turn.completedAt && (ended === null || DateTime.isGreaterThan(turn.completedAt, ended))) {
      ended = turn.completedAt;
    }
    const turnUsage = turn.turnTokenUsage;
    const fallbackUsage = turn.tokenUsage;
    if (turnUsage !== undefined) {
      if (turnUsage.inputTokens === undefined && turnUsage.outputTokens === undefined) continue;
      const output = (turnUsage.outputTokens ?? 0) + (turnUsage.otherUsage?.outputTokens ?? 0);
      const input = (turnUsage.inputTokens ?? 0) + (turnUsage.otherUsage?.inputTokens ?? 0);
      reported = true;
      totalTokens += input + output;
      outputTokens += output;
      if (start !== null && end !== null) activeMs += Math.max(0, end - start);
    } else if (fallbackUsage !== undefined) {
      const output = fallbackUsage.outputTokens ?? 0;
      const input = fallbackUsage.inputTokens ?? 0;
      const turnTotal = input + output > 0 ? input + output : fallbackUsage.usedTokens;
      if (
        fallbackUsage.inputTokens === undefined &&
        fallbackUsage.outputTokens === undefined &&
        turnTotal === 0
      ) {
        continue;
      }
      reported = true;
      totalTokens += turnTotal;
      outputTokens += output;
      if (start !== null && end !== null) activeMs += Math.max(0, end - start);
    }
  }
  const finished = task.status === "completed" || task.status === "failed";
  const effort =
    getModelSelectionStringOptionValue(selection, "reasoningEffort") ??
    getModelSelectionStringOptionValue(selection, "effort") ??
    getModelSelectionStringOptionValue(selection, "thinking") ??
    getModelSelectionStringOptionValue(selection, "thought_level") ??
    getModelSelectionStringOptionValue(selection, "variant") ??
    null;
  return {
    startedAt: started ? DateTime.formatIso(started) : task.createdAt,
    endedAt: finished
      ? ended
        ? DateTime.formatIso(ended)
        : (task.workerDoneSubmittedAt ?? task.updatedAt)
      : null,
    model: selection.model || task.model,
    effort,
    totalTokens: reported ? totalTokens : null,
    outputTokens: reported ? outputTokens : null,
    activeMs: reported && activeMs > 0 ? activeMs : null,
  };
}
