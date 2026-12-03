import {
  type ModelSelection,
  type ProviderInteractionMode,
  type ProviderDriverKind,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import { AgentScope, AgentScopeThreadId, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { makeAcpMcpOverAcpBridge, type AcpMcpOverAcpBridge } from "../mcpOverAcpBridge.ts";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import { type T3AcpInstructionState } from "@t3tools/provider-core/server/orchestrationInstructions";
import { type BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import { type AcpMcpContext } from "./sessionMcp.ts";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  type AcpCarryoverSubagents,
  emptySnapshotState,
  type SnapshotMessageState,
} from "./sessionState.ts";
import { type AcpAdapterV2RuntimeInput, type AcpAdapterV2Flavor } from "./types.ts";

export function makeRuntimeLifecycle(deps: {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly agentScope: AgentScopeShape;
  readonly flavor: AcpAdapterV2Flavor;
  readonly readMcpContext: (threadId: ThreadId | null) => Effect.Effect<AcpMcpContext>;
  readonly driver: ProviderDriverKind;
  readonly prepareTerminalEnvironment: (mcpContext: AcpMcpContext, sessionId?: string) => void;
  readonly rememberTerminalEnvironment: (sessionId: string, mcpContext: AcpMcpContext) => void;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly loadingSessionId: Ref.Ref<string | null>;
  readonly setActiveSessionSetup: (
    setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) => Effect.Effect<void>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly activeInteractionMode: Ref.Ref<ProviderInteractionMode | null>;
  readonly promptInstructionStates: Ref.Ref<Map<string, T3AcpInstructionState>>;
  readonly promptRuntimeInstructions: Ref.Ref<Map<string, string>>;
  readonly deliveredAppContext: Ref.Ref<Map<string, ReadonlyMap<string, string>>>;
  readonly compactionMarkers: Ref.Ref<Map<string, symbol>>;
  readonly completedCompactionIds: Ref.Ref<Set<string>>;
  readonly runtimeRestartRequired: Ref.Ref<boolean>;
  readonly runtimeCallbackGeneration: Ref.Ref<number>;
  readonly allocateRuntimeCallbackGeneration: Effect.Effect<number>;
  readonly runtimeCallbackPermit: Semaphore.Semaphore;
  readonly snapshot: Ref.Ref<SnapshotMessageState>;
  readonly awaitAdmittedNativeResponses: Effect.Effect<boolean>;
  readonly quarantineNativeTransportAtGeneration: (generation: number) => Effect.Effect<void>;
  readonly lastTurnRoute: Ref.Ref<{
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  } | null>;
  readonly wakeBuffer: Ref.Ref<EffectAcpSchema.SessionNotification[]>;
  readonly noWakeReports: { reports: Map<string, BackgroundWorkReport>; offered: Set<string> };
  readonly wakeReports: Ref.Ref<{
    readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
    readonly offered: ReadonlySet<string>;
  }>;
  readonly continuationRequested: Ref.Ref<boolean>;
  readonly continuationGeneration: Ref.Ref<number>;
  readonly continuationPermit: Semaphore.Semaphore;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly carryoverSubagents: Ref.Ref<AcpCarryoverSubagents | null>;
  readonly handledBackgroundTaskIdsInActiveTurn: Ref.Ref<ReadonlySet<string>>;
  readonly midTurnUnreportedCompletedTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly suppressPostSettleMonitorPrompt: Ref.Ref<boolean>;
  readonly runningBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly detachedBackgroundCommands: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly detachedUnawaitedTools: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly endedBackgroundTaskIds: Ref.Ref<ReadonlySet<string>>;
  readonly reportStartupPhase: (phase: string | undefined) => Effect.Effect<void>;
  openAgentRequests: Set<string>;
  readonly failReleasedTools: () => Effect.Effect<void>;
  readonly handleRuntimeTerminationAtGeneration: (runtimeGeneration: number) => Effect.Effect<void>;
  readonly makeRuntimeInput: (
    runtimeGeneration: number,
    agentRequests: Set<string>,
    mcpContext: AcpMcpContext,
    resumeSessionId?: string,
    onTermination?: AcpAdapterV2RuntimeInput["onTermination"],
  ) => AcpAdapterV2RuntimeInput;
  runtimeScope: Scope.Closeable | undefined;
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
  readonly stopSubagentTranscriptFollower: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly cancelPendingRuntimeRequests: (
    options?: { readonly stopMcpCalls: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly projectAcpRuntimeSessionUpdateEffect: (
    rawNotification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
  readonly projectAcpRuntimeSessionUpdate: (
    handlerGeneration: number,
    rawNotification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
  readonly wireAcpRuntimeTerminalHandlers: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<void>;
  readonly wireAcpRuntimeMcpHandlers: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    bridge: AcpMcpOverAcpBridge | undefined,
  ) => Effect.Effect<void>;
  readonly wireAcpRuntimeHandlers: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    handlerGeneration: number,
    handlerOptions?: {
      readonly sessionUpdates?: boolean;
      readonly terminals?: boolean;
      readonly mcp?: boolean;
      readonly scope?: Scope.Scope;
    },
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
}) {
  const {
    random,
    childProcessSpawner,
    agentScope,
    flavor,
    readMcpContext,
    driver,
    prepareTerminalEnvironment,
    rememberTerminalEnvironment,
    activeSessionId,
    loadingSessionId,
    setActiveSessionSetup,
    activeSelection,
    activeInteractionMode,
    promptInstructionStates,
    promptRuntimeInstructions,
    deliveredAppContext,
    compactionMarkers,
    completedCompactionIds,
    runtimeRestartRequired,
    runtimeCallbackGeneration,
    allocateRuntimeCallbackGeneration,
    runtimeCallbackPermit,
    snapshot,
    awaitAdmittedNativeResponses,
    quarantineNativeTransportAtGeneration,
    lastTurnRoute,
    wakeBuffer,
    noWakeReports,
    wakeReports,
    continuationRequested,
    continuationGeneration,
    continuationPermit,
    stoppedRunQuarantine,
    carryoverSubagents,
    handledBackgroundTaskIdsInActiveTurn,
    midTurnUnreportedCompletedTaskIds,
    suppressPostSettleMonitorPrompt,
    runningBackgroundTaskIds,
    detachedBackgroundCommands,
    detachedUnawaitedTools,
    endedBackgroundTaskIds,
    failReleasedTools,
    handleRuntimeTerminationAtGeneration,
    makeRuntimeInput,
    stopSubagentTranscriptFollower,
    cancelPendingRuntimeRequests,
    projectAcpRuntimeSessionUpdateEffect,
    projectAcpRuntimeSessionUpdate,
    wireAcpRuntimeTerminalHandlers,
    wireAcpRuntimeMcpHandlers,
    wireAcpRuntimeHandlers,
  } = deps;

  const makeRuntimeMcpBridge = Effect.fnUntraced(function* (
    mcpContext: AcpMcpContext,
    scope: Scope.Scope,
  ) {
    if (mcpContext.endpoint === undefined || mcpContext.authorization === undefined) {
      return undefined;
    }
    const mcpBridge = yield* makeAcpMcpOverAcpBridge({
      endpoint: mcpContext.endpoint,
      authorization: mcpContext.authorization,
      toolExposure: mcpContext.bridgeToolExposure,
      allocateConnectionId: random.uuidV4(),
    });
    yield* Scope.addFinalizer(scope, mcpBridge.dispose);
    return mcpBridge;
  });

  const spawnAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    resumeSessionId?: string,
  ) {
    if (deps.runtimeScope !== undefined) {
      yield* Scope.close(deps.runtimeScope, Exit.void);
    }
    deps.runtimeScope = yield* Scope.make();
    const mcpContext = yield* readMcpContext(threadId);
    deps.runtimeMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, deps.runtimeScope);
    const runtimeGeneration = yield* Ref.get(runtimeCallbackGeneration);
    deps.openAgentRequests = new Set();
    deps.runtime = yield* flavor
      .makeRuntime(
        makeRuntimeInput(runtimeGeneration, deps.openAgentRequests, mcpContext, resumeSessionId),
      )
      .pipe(
        Effect.provideService(Scope.Scope, deps.runtimeScope),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        Effect.provideService(AgentScope, agentScope),
        Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
      );
  });

  const startAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    resumeSessionId?: string,
  ) {
    if (resumeSessionId !== undefined) yield* Ref.set(loadingSessionId, resumeSessionId);
    const startup = Effect.gen(function* () {
      yield* spawnAcpRuntime(threadId, resumeSessionId);
      yield* wireAcpRuntimeHandlers(deps.runtime, yield* Ref.get(runtimeCallbackGeneration));
      return yield* deps.runtime.start();
    });
    return yield* (flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
      Effect.onError(() => Ref.set(loadingSessionId, null)),
    );
  });

  const restartAcpRuntime = Effect.fnUntraced(function* (threadId: ThreadId | null) {
    yield* spawnAcpRuntime(threadId);
    yield* wireAcpRuntimeHandlers(deps.runtime, yield* Ref.get(runtimeCallbackGeneration));
  });

  const startReplacementAcpRuntime = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
    commitSessionState: (
      replacement: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    ) => Effect.Effect<void>,
  ) {
    const previousScope = deps.runtimeScope;
    const previousGeneration = yield* Ref.get(runtimeCallbackGeneration);
    yield* runtimeCallbackPermit.withPermit(awaitAdmittedNativeResponses);

    // Keep live callbacks active until replacement startup succeeds.
    const replacementGeneration = yield* allocateRuntimeCallbackGeneration;
    const replacementScope = yield* Scope.make();
    const replacementAgentRequests = new Set<string>();
    type CandidateLifecycle =
      | { readonly _tag: "Starting" }
      | { readonly _tag: "Terminated"; readonly error: EffectAcpErrors.AcpError }
      | { readonly _tag: "Committed" };
    const candidateLifecycle = yield* Ref.make<CandidateLifecycle>({ _tag: "Starting" });
    const handleCandidateTermination: AcpAdapterV2RuntimeInput["onTermination"] = (error) =>
      Ref.modify(
        candidateLifecycle,
        (current): readonly [Effect.Effect<void>, CandidateLifecycle] => {
          if (current._tag === "Committed") {
            return [handleRuntimeTerminationAtGeneration(replacementGeneration), current];
          }
          return [
            Effect.void,
            current._tag === "Terminated" ? current : ({ _tag: "Terminated", error } as const),
          ];
        },
      ).pipe(Effect.flatten);
    const stagedSessionUpdates: Array<EffectAcpSchema.SessionNotification> = [];
    let handleCandidateSessionUpdate: (
      notification: EffectAcpSchema.SessionNotification,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError> = (notification) =>
      Effect.sync(() => {
        stagedSessionUpdates.push(notification);
      });
    let replacementMcpBridge: AcpMcpOverAcpBridge | undefined;
    const startup = Effect.gen(function* () {
      const mcpContext = yield* readMcpContext(threadId);
      replacementMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, replacementScope);
      const replacementRuntime = yield* flavor
        .makeRuntime(
          makeRuntimeInput(
            replacementGeneration,
            replacementAgentRequests,
            mcpContext,
            undefined,
            handleCandidateTermination,
          ),
        )
        .pipe(
          Effect.provideService(Scope.Scope, replacementScope),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
          Effect.provideService(AgentScope, agentScope),
          Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
        );
      yield* replacementRuntime.handleSessionUpdate((notification) =>
        Effect.suspend(() => handleCandidateSessionUpdate(notification)),
      );
      yield* wireAcpRuntimeMcpHandlers(replacementRuntime, replacementMcpBridge);
      const started = yield* replacementRuntime.start();
      return { replacementRuntime, started };
    });
    const replacementExit = yield* Effect.exit(
      (flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
        Effect.onInterrupt(() => Scope.close(replacementScope, Exit.void).pipe(Effect.ignore)),
      ),
    );
    if (Exit.isFailure(replacementExit)) {
      yield* runtimeCallbackPermit.withPermit(
        quarantineNativeTransportAtGeneration(replacementGeneration),
      );
      yield* Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
      return yield* Effect.failCause(replacementExit.cause);
    }

    yield* runtimeCallbackPermit
      .withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* awaitAdmittedNativeResponses;
            yield* wireAcpRuntimeHandlers(
              replacementExit.value.replacementRuntime,
              replacementGeneration,
              {
                sessionUpdates: false,
                terminals: false,
                mcp: false,
                scope: replacementScope,
              },
            );
            const lifecycle = yield* Ref.modify(
              candidateLifecycle,
              (current): readonly [CandidateLifecycle, CandidateLifecycle] =>
                current._tag === "Terminated"
                  ? [current, current]
                  : [{ _tag: "Committed" }, { _tag: "Committed" }],
            );
            if (lifecycle._tag === "Terminated") {
              return yield* lifecycle.error;
            }
            yield* quarantineNativeTransportAtGeneration(previousGeneration);
            deps.runtime = replacementExit.value.replacementRuntime;
            deps.runtimeScope = replacementScope;
            deps.runtimeMcpBridge = replacementMcpBridge;
            deps.openAgentRequests = replacementAgentRequests;
            yield* Ref.set(runtimeCallbackGeneration, replacementGeneration);
            prepareTerminalEnvironment(
              yield* readMcpContext(threadId),
              replacementExit.value.started.sessionId,
            );
            yield* wireAcpRuntimeTerminalHandlers(replacementExit.value.replacementRuntime);
            yield* commitSessionState(replacementExit.value.started);
            while (true) {
              const buffered = stagedSessionUpdates.splice(0, stagedSessionUpdates.length);
              if (buffered.length === 0) {
                handleCandidateSessionUpdate = (notification) =>
                  projectAcpRuntimeSessionUpdate(replacementGeneration, notification);
                break;
              }
              yield* Effect.forEach(
                buffered,
                (notification) =>
                  projectAcpRuntimeSessionUpdateEffect(notification).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logError("failed to replay staged ACP session update", {
                        driver,
                        cause,
                      }),
                    ),
                  ),
                { discard: true },
              );
            }
            yield* cancelPendingRuntimeRequests();
            if (previousScope !== undefined) {
              yield* Scope.close(previousScope, Exit.void).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("failed to close replaced ACP runtime scope", {
                    driver,
                    cause,
                  }),
                ),
              );
            }
          }),
        ),
      )
      .pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Ref.get(candidateLifecycle).pipe(
                Effect.flatMap((lifecycle) =>
                  lifecycle._tag === "Committed"
                    ? Effect.void
                    : Scope.close(replacementScope, Exit.void).pipe(Effect.ignore),
                ),
              )
            : Effect.void,
        ),
      );
    return replacementExit.value.started;
  });

  const commitReplacementSession = Effect.fn("AcpAdapterV2.commitReplacementSession")(function* (
    threadId: ThreadId | null,
    candidate: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) {
    rememberTerminalEnvironment(candidate.sessionId, yield* readMcpContext(threadId));
    yield* Ref.set(runtimeRestartRequired, false);
    yield* deps.reportStartupPhase(undefined);
    yield* Ref.set(activeSessionId, candidate.sessionId);
    yield* setActiveSessionSetup(candidate);
    yield* Ref.set(activeSelection, null);
    yield* Ref.set(activeInteractionMode, null);
    yield* Ref.set(promptInstructionStates, new Map());
    yield* Ref.set(promptRuntimeInstructions, new Map());
    yield* Ref.set(deliveredAppContext, new Map());
    yield* Ref.set(compactionMarkers, new Map());
    yield* Ref.set(completedCompactionIds, new Set());
    yield* Ref.set(snapshot, emptySnapshotState());
    yield* failReleasedTools();
    yield* continuationPermit.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(continuationGeneration, (value) => value + 1);
        yield* Ref.set(stoppedRunQuarantine, false);
        yield* Ref.set(wakeBuffer, []);
        yield* Ref.set(wakeReports, noWakeReports);
        yield* Ref.set(continuationRequested, false);
        yield* Ref.set(runningBackgroundTaskIds, new Set());
        yield* Ref.set(detachedBackgroundCommands, new Map());
        yield* Ref.set(detachedUnawaitedTools, new Map());
        yield* Ref.set(endedBackgroundTaskIds, new Set());
        yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
        yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
        const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
        if (previousCarryover !== null) {
          yield* Effect.forEach(previousCarryover.subagents, stopSubagentTranscriptFollower, {
            discard: true,
          });
        }
        yield* Ref.set(suppressPostSettleMonitorPrompt, false);
        yield* Ref.set(lastTurnRoute, null);
      }),
    );
  });

  return {
    startAcpRuntime,
    restartAcpRuntime,
    startReplacementAcpRuntime,
    commitReplacementSession,
  };
}

export function makeRuntimeRestart(deps: {
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly resetPublishedCatalogKey: Effect.Effect<void>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly activeInteractionMode: Ref.Ref<ProviderInteractionMode | null>;
  readonly promptInstructionStates: Ref.Ref<Map<string, T3AcpInstructionState>>;
  readonly promptRuntimeInstructions: Ref.Ref<Map<string, string>>;
  readonly deliveredAppContext: Ref.Ref<Map<string, ReadonlyMap<string, string>>>;
  readonly compactionMarkers: Ref.Ref<Map<string, symbol>>;
  readonly completedCompactionIds: Ref.Ref<Set<string>>;
  readonly runtimeRestartRequired: Ref.Ref<boolean>;
  readonly snapshot: Ref.Ref<SnapshotMessageState>;
  readonly reportStartupPhase: (phase: string | undefined) => Effect.Effect<void>;
  readonly restartAcpRuntime: (
    threadId: ThreadId | null,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
}) {
  const {
    activeSessionId,
    activeSessionSetup,
    resetPublishedCatalogKey,
    activeSelection,
    activeInteractionMode,
    promptInstructionStates,
    promptRuntimeInstructions,
    deliveredAppContext,
    compactionMarkers,
    completedCompactionIds,
    runtimeRestartRequired,
    snapshot,
    restartAcpRuntime,
  } = deps;

  const restartRuntimeAfterTeardownIfRequired = Effect.fnUntraced(function* (
    threadId: ThreadId | null,
  ) {
    const restartRequired = yield* Ref.get(runtimeRestartRequired);
    if (!restartRequired) return false;
    yield* deps.reportStartupPhase("launch");
    yield* restartAcpRuntime(threadId).pipe(
      Effect.onError(() => deps.reportStartupPhase(undefined)),
    );
    yield* Ref.set(runtimeRestartRequired, false);
    yield* Ref.set(activeSessionId, null);
    yield* Ref.set(activeSessionSetup, null);
    yield* resetPublishedCatalogKey;
    yield* Ref.set(activeSelection, null);
    yield* Ref.set(activeInteractionMode, null);
    // A failed prompt may have been dropped, so the fresh runtime sends T3's notes again.
    yield* Ref.set(promptInstructionStates, new Map());
    yield* Ref.set(promptRuntimeInstructions, new Map());
    yield* Ref.set(deliveredAppContext, new Map());
    yield* Ref.set(compactionMarkers, new Map());
    yield* Ref.set(completedCompactionIds, new Set());
    yield* Ref.set(snapshot, emptySnapshotState());
    return true;
  });

  return { restartRuntimeAfterTeardownIfRequired };
}
