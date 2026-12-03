import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import { lookupRate, priceUsage, type RateTable } from "../usage/usagePricing.ts";
import type { BotTaskRecord, BotTaskStats } from "./types.ts";

export interface BotTaskStatsPricing {
  readonly rates: RateTable;
  readonly overrides?: RateTable | undefined;
}

function resolvePricedModel(
  pricing: BotTaskStatsPricing,
  candidates: ReadonlyArray<string | null | undefined>,
): string | null {
  for (const raw of candidates) {
    const candidate = raw?.trim();
    if (!candidate) continue;
    if (pricing.overrides?.has(candidate) || lookupRate(pricing.rates, candidate) !== null) {
      return candidate;
    }
    const slash = candidate.lastIndexOf("/");
    if (slash !== -1) {
      const bare = candidate.slice(slash + 1).trim();
      if (bare && (pricing.overrides?.has(bare) || lookupRate(pricing.rates, bare) !== null)) {
        return bare;
      }
    }
  }
  return null;
}

/** A worker task's run as its thread recorded it: when, which model, and what it spent. */
export function botTaskStatsFrom(
  task: BotTaskRecord,
  records: Pick<OrchestrationV2ThreadProjection, "thread" | "providerTurns">,
  pricing?: BotTaskStatsPricing | undefined,
): BotTaskStats {
  const selection = records.thread.modelSelection;
  const speed = selection.options?.some(
    (option) => option.id === "fastMode" && option.value === true,
  )
    ? "fast"
    : "standard";

  let started: DateTime.Utc | null = null;
  let ended: DateTime.Utc | null = null;
  let totalTokens = 0;
  let outputTokens = 0;
  let activeMs = 0;
  let reported = false;
  let cachedInputTokens = 0;
  let cacheInputTokens = 0;
  let hasCacheData = false;
  let estimatedCostUsd = 0;
  let canEstimateCost = pricing !== undefined;
  let pricedTurns = 0;

  for (const turn of records.providerTurns) {
    const start = turn.startedAt ? DateTime.toEpochMillis(turn.startedAt) : null;
    const end = turn.completedAt ? DateTime.toEpochMillis(turn.completedAt) : null;
    if (turn.startedAt && (started === null || DateTime.isLessThan(turn.startedAt, started))) {
      started = turn.startedAt;
    }
    if (turn.completedAt && (ended === null || DateTime.isGreaterThan(turn.completedAt, ended))) {
      ended = turn.completedAt;
    }
    if (start !== null && end !== null) activeMs += Math.max(0, end - start);
    const turnUsage = turn.turnTokenUsage;
    if (turnUsage === undefined) continue;
    if (turnUsage.inputTokens === undefined && turnUsage.outputTokens === undefined) continue;
    const otherInput = turnUsage.otherUsage?.inputTokens ?? 0;
    const otherOutput = turnUsage.otherUsage?.outputTokens ?? 0;
    const output = (turnUsage.outputTokens ?? 0) + otherOutput;
    const input = (turnUsage.inputTokens ?? 0) + otherInput;
    reported = true;
    totalTokens += input + output;
    outputTokens += output;

    if (
      turnUsage.inputTokens !== undefined &&
      turnUsage.cachedInputTokens !== undefined &&
      turnUsage.inputTokens > 0
    ) {
      // otherUsage has no cache breakdown, so keep the hit rate scoped to main-agent input.
      cachedInputTokens += Math.min(turnUsage.cachedInputTokens, turnUsage.inputTokens);
      cacheInputTokens += turnUsage.inputTokens;
      hasCacheData = true;
    }

    if (canEstimateCost && pricing !== undefined) {
      if (
        turnUsage.inputTokens === undefined ||
        turnUsage.outputTokens === undefined ||
        turnUsage.cachedInputTokens === undefined ||
        (turnUsage.models?.length ?? 0) > 1 ||
        otherInput > 0 ||
        otherOutput > 0
      ) {
        canEstimateCost = false;
      } else {
        const turnModel = turnUsage.models?.length === 1 ? turnUsage.models[0] : null;
        const pricedModel = resolvePricedModel(pricing, [turnModel, selection.model, task.model]);
        if (pricedModel === null) {
          canEstimateCost = false;
        } else {
          const cached = Math.min(turnUsage.cachedInputTokens, turnUsage.inputTokens);
          const cacheCreation = turnUsage.cacheCreationTokens ?? 0;
          const uncached = Math.max(0, turnUsage.inputTokens - cached - cacheCreation);
          const priced = priceUsage(
            pricing.rates,
            {
              model: pricedModel,
              totals: {
                uncachedInputTokens: uncached,
                cachedInputTokens: cached,
                cacheCreationTokens: cacheCreation,
                outputTokens: turnUsage.outputTokens,
                reasoningTokens: turnUsage.reasoningTokens ?? 0,
              },
              speed,
              reportedCostUsd: null,
            },
            pricing.overrides,
          );
          if (priced.costSource === "unpriced") {
            canEstimateCost = false;
          } else {
            estimatedCostUsd += priced.costUsd;
            pricedTurns += 1;
          }
        }
      }
    }
  }
  const finished =
    task.status === "completed" || task.status === "failed" || task.status === "cancelled";
  const effort =
    getModelSelectionStringOptionValue(selection, "reasoningEffort") ??
    getModelSelectionStringOptionValue(selection, "effort") ??
    getModelSelectionStringOptionValue(selection, "thinking") ??
    getModelSelectionStringOptionValue(selection, "thought_level") ??
    getModelSelectionStringOptionValue(selection, "variant") ??
    null;
  const costUsd = canEstimateCost && pricedTurns > 0 ? estimatedCostUsd : null;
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
    activeMs: activeMs > 0 ? activeMs : null,
    cachedInputTokens: hasCacheData && cacheInputTokens > 0 ? cachedInputTokens : null,
    cacheInputTokens: hasCacheData && cacheInputTokens > 0 ? cacheInputTokens : null,
    costUsd,
    costEstimated: costUsd !== null,
  };
}
