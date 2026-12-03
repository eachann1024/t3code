import { type ProviderDriverKind } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ACP_PROMPT_INACTIVITY_SLICE_MILLIS,
  ACP_HOST_SLEEP_TOLERANCE_MILLIS,
  PROMPT_OUTCOME_CHECK_TIMEOUT,
  type PromptOutcomeCheck,
} from "./promptSupport.ts";
import { type PendingRuntimeRequest } from "./sessionRequests.ts";
import { type ActiveAcpTurn } from "./sessionState.ts";
import { acpSubagentStatusBlocksTurnSettlement } from "./subagentSupport.ts";
import { toolStatus } from "./toolProjection.ts";
import { type AcpAdapterV2Flavor } from "./types.ts";
import { type makeTurnSettlement } from "./turnSettlement.ts";

export function makePromptInactivity(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly advanceRuntimeCallbackGeneration: Effect.Effect<number>;
  readonly runtimeTransitionPermit: Semaphore.Semaphore;
  readonly pendingRuntimeRequests: Ref.Ref<Map<string, PendingRuntimeRequest>>;
  readonly runRuntimeCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly quarantineNativeTransportAtGeneration: (generation: number) => Effect.Effect<void>;
  readonly requireRuntimeRestart: Effect.Effect<void>;
  readonly openAgentRequests: Set<string>;
  readonly runtimeScope: Scope.Closeable | undefined;
  readonly cancelPendingRuntimeRequests: (
    options?: { readonly stopMcpCalls: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly terminalizeOpenForegroundTools: (
    context: ActiveAcpTurn,
    status?: "failed" | "completed" | undefined,
    options?: { readonly unstartedOnly?: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly finalizeTurn: ReturnType<typeof makeTurnSettlement>["finalizeTurn"];
}) {
  const {
    flavor,
    driver,
    input,
    activeTurn,
    advanceRuntimeCallbackGeneration,
    runtimeTransitionPermit,
    pendingRuntimeRequests,
    runRuntimeCallbackAtGeneration,
    quarantineNativeTransportAtGeneration,
    requireRuntimeRestart,
    cancelPendingRuntimeRequests,
    terminalizeOpenForegroundTools,
    finalizeTurn,
  } = deps;

  const promptInactivityPaused = Effect.fn("AcpAdapterV2.promptInactivityPaused")(function* (
    context: ActiveAcpTurn,
  ) {
    if (deps.openAgentRequests.size > 0) return true;
    if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) return true;
    for (const tool of context.tools.values()) {
      const status = toolStatus(tool.status);
      if (status === "pending" || status === "running" || status === "waiting") return true;
    }
    for (const subagent of context.subagents.values()) {
      if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return true;
    }
    return false;
  });

  /**
   * Holds the transition permit from the deadline check through process teardown,
   * so Stop and the next turn see either a running prompt or a replaced runtime.
   */
  const retireInactivePrompt = Effect.fn("AcpAdapterV2.retireInactivePrompt")(function* (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
    checkPromptOutcome: PromptOutcomeCheck | undefined,
  ) {
    const retired = yield* runRuntimeCallbackAtGeneration(
      generation,
      Effect.gen(function* () {
        if (context.finalized || context.interrupted) return "done" as const;
        if ((yield* Ref.get(activeTurn)) !== context) return "done" as const;
        if (yield* Deferred.isDone(context.promptWireSettled)) return "done" as const;
        const now = yield* Clock.currentTimeMillis;
        if (context.lastProgressAt + timeoutMillis > now) return "rearm" as const;
        if (yield* promptInactivityPaused(context)) {
          context.lastProgressAt = now;
          return "rearm" as const;
        }
        context.inactivityWatchdog = undefined;
        deps.openAgentRequests.clear();
        yield* quarantineNativeTransportAtGeneration(generation);
        yield* advanceRuntimeCallbackGeneration;
        yield* requireRuntimeRestart;
        yield* cancelPendingRuntimeRequests();
        yield* terminalizeOpenForegroundTools(context, "failed");
        // Bounded: it runs under the transition permit that Stop and the next turn wait on.
        const recorded =
          checkPromptOutcome === undefined
            ? undefined
            : yield* checkPromptOutcome({ stopReason: "end_turn" }, { retired: true }).pipe(
                Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                Effect.catchCause((cause) =>
                  Effect.logError("failed to check a silent ACP prompt's outcome", {
                    driver,
                    cause,
                  }).pipe(Effect.as(undefined)),
                ),
              );
        if (recorded === "completed") {
          yield* finalizeTurn(context, "completed");
          return "retired" as const;
        }
        const minutes = Math.max(1, Math.round(timeoutMillis / 60_000));
        yield* finalizeTurn(
          context,
          "failed",
          recorded?.failure ??
            makeProviderFailure({
              class: "provider_error",
              message: `${flavor.runtimeHarness ?? driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so T3 Code stopped the turn and restarted the agent. Send a message to continue.`,
            }),
          recorded === undefined ? undefined : { threadDisposition: recorded.threadDisposition },
        );
        return "retired" as const;
      }),
    );
    if (Option.isNone(retired) || retired.value !== "retired") {
      return Option.getOrElse(retired, () => "done" as const);
    }
    yield* Effect.logWarning("orchestration-v2.acp-prompt-inactive", {
      driver,
      providerSessionId: input.providerSessionId,
      providerTurnId: context.providerTurnId,
      timeoutMillis,
    });
    if (deps.runtimeScope !== undefined) {
      yield* Scope.close(deps.runtimeScope, Exit.void).pipe(Effect.ignore);
    }
    return "retired" as const;
  });

  const watchPromptInactivity = Effect.fn("AcpAdapterV2.watchPromptInactivity")(function* (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
    checkPromptOutcome: PromptOutcomeCheck | undefined,
  ) {
    yield* Deferred.await(context.promptDispatched);
    context.lastProgressAt = yield* Clock.currentTimeMillis;
    while (true) {
      const sliceStartedAt = yield* Clock.currentTimeMillis;
      const remaining = context.lastProgressAt + timeoutMillis - sliceStartedAt;
      if (remaining > 0) {
        const slice = Math.min(remaining, ACP_PROMPT_INACTIVITY_SLICE_MILLIS);
        yield* Effect.sleep(Duration.millis(slice));
        // Host sleep is not agent silence. Timers either fire late on wake (macOS, Windows)
        // or pause while the wall clock jumps (Linux); both overrun a short slice.
        const now = yield* Clock.currentTimeMillis;
        if (now - sliceStartedAt > slice + ACP_HOST_SLEEP_TOLERANCE_MILLIS) {
          context.lastProgressAt = now;
        }
        continue;
      }
      const outcome = yield* runtimeTransitionPermit.withPermit(
        retireInactivePrompt(context, generation, timeoutMillis, checkPromptOutcome),
      );
      if (outcome !== "rearm") return;
    }
  });

  return { watchPromptInactivity };
}
