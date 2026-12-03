// @effect-diagnostics nodeBuiltinImport:off

import {
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type ProviderInteractionMode,
  type ProviderThreadId,
  mcpServerVariableRecord,
  type ThreadTokenUsageSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { type AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import {
  makeAcpUnreadToolCalls,
  type AcpAgentTerminalState,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import { makeAcpClientPolicyGrants } from "./clientPolicy.ts";
import { makeAcpClientTerminals, type AcpClientTerminals } from "./clientTerminals.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { type T3AcpInstructionState } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { type BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  acpSupportsImagePrompts,
  canSwitchModelInSession,
  negotiatedCapabilities,
} from "./adapter/capabilities.ts";
import {
  formatAcpAppContextEntry,
  unsentAcpAppContext,
  mergeAcpAppContext,
  STEER_DELIVERY_BOUND,
} from "./adapter/promptSupport.ts";
import {
  acpProviderItemNativeId,
  forkFromTurnMetaFor,
  nativeThreadId,
  makeProviderThread,
} from "./adapter/sessionIdentity.ts";
import {
  type AcpMcpContext,
  writeAcpMcpCallLauncher,
  acpMcpContext,
  acpMcpActivation,
} from "./adapter/sessionMcp.ts";
import { type PendingRuntimeRequest } from "./adapter/sessionRequests.ts";
import {
  type AcpNativeBuildConfiguration,
  type ActiveAcpTurn,
  type AcpRuntimeTeardownState,
  type ActiveAcpSubagent,
  type AcpNativeChildSession,
  type AcpCarryoverSubagents,
  emptySnapshotState,
} from "./adapter/sessionState.ts";
import { type ActiveTextStream } from "./adapter/textSegments.ts";
import { toolStatus, type ProjectedToolStatus } from "./adapter/toolProjection.ts";
import { type AcpAdapterV2Options } from "./adapter/types.ts";
import { makeTransportLifecycle } from "./adapter/transportLifecycle.ts";
import {
  makeBackgroundTaskTracking,
  makeBackgroundWorkChecks,
  makeBackgroundHydration,
  makePendingBackgroundWork,
} from "./adapter/backgroundTasks.ts";
import {
  makeSessionConfigurationPublisher,
  makeSessionSetup,
  makeSessionModeReader,
  makeCompactionTracking,
  makeLateSessionSetup,
  makeConfigureSession,
} from "./adapter/sessionConfiguration.ts";
import { makeThreadProjection } from "./adapter/threadProjection.ts";
import { makeRuntimeInputHandlers } from "./adapter/runtimeInput.ts";
import {
  makeRetryProjection,
  makeProposedPlanProjection,
  makeTurnEvents,
} from "./adapter/turnEvents.ts";
import { makeSessionText } from "./adapter/sessionText.ts";
import { makeSessionSubagents } from "./adapter/sessionSubagents.ts";
import {
  toolOutputText,
  setToolOutputText,
  appendToolOutputText,
  makeTurnToolProjection,
} from "./adapter/turnTools.ts";
import { makeSessionHistory } from "./adapter/sessionHistory.ts";
import { makeContinuations } from "./adapter/continuations.ts";
import {
  makeAgentTerminalProjection,
  makeSessionUpdates,
  makeRuntimeNotificationHandlers,
} from "./adapter/sessionUpdates.ts";
import {
  makeIdleSettlement,
  makeTurnSettlement,
  makeDeferredFinalization,
} from "./adapter/turnSettlement.ts";
import { makeRequestAdmission, makeRuntimeRequests } from "./adapter/runtimeRequests.ts";
import {
  makeCarryoverSubagents,
  makeFinalizedSubagentProjection,
} from "./adapter/carryoverSubagents.ts";
import { makeClientHandlers, makeRuntimeHandlers } from "./adapter/runtimeHandlers.ts";
import { makeRuntimeLifecycle, makeRuntimeRestart } from "./adapter/runtimeLifecycle.ts";
import { makePromptInactivity } from "./adapter/promptInactivity.ts";
import { makePromptAttachments } from "./adapter/promptAttachments.ts";
import { makePromptDelivery } from "./adapter/promptDelivery.ts";
import { makeTurnStart } from "./adapter/turnStart.ts";

export { acpPerTurnPromptUsage } from "./adapter/promptSupport.ts";
export { acpUnnamedTextEndsInsideCode } from "./adapter/textSegments.ts";
export {
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2NativeLogging,
  type AcpAdapterV2UserInputRequest,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpSubagentSessionEvent,
  type AcpAdapterV2SubagentUpdate,
  type AcpSubagentTranscriptEntry,
  type AcpAdapterV2Options,
} from "./adapter/types.ts";
export { AcpProviderCapabilitiesV2 } from "./adapter/capabilities.ts";
export { acpScopedNativeId } from "./adapter/sessionIdentity.ts";
export { acpToolCallSnippetEdit, acpToolCallDiffPatch } from "./adapter/toolProjection.ts";
export {
  acpPostSettleWakeEvidence,
  acpPostSettleContinuationOfferEvidence,
} from "./adapter/continuationEvidence.ts";

export const ACP_PROTOCOL = "acp.ndjson-jsonrpc" as const;

/** How long a Stop waits for the agent to confirm before the user is offered Force stop. */
const ACP_STOP_CONFIRM_TIMEOUT_MS = 10_000;

export const makeAcpAdapterV2 = Effect.fn("makeAcpAdapterV2")(function* (
  options: AcpAdapterV2Options,
) {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  yield* mcpSessions.recoversToolResultImages(options.instanceId);
  const { flavor, selfInvocation: self } = options;
  const callLauncher = yield* writeAcpMcpCallLauncher(host.paths.stateDir);
  const resolveExecutable = yield* SpawnExecutableResolution;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  // Absolute paths for the user's stdio servers; one not found is sent as typed.
  // Each server's own env (a PATH of its own, say) applies to finding its command.
  const resolveCommands = (session: McpProviderSession.McpProviderSessionConfig | undefined) =>
    Effect.forEach(
      (session?.tools?.servers ?? []).flatMap((server) =>
        server.transport.type === "stdio" ? [{ name: server.name, ...server.transport }] : [],
      ),
      ({ name, command, env }) =>
        Effect.promise(async () => {
          try {
            const environment = { ...hostEnvironment, ...mcpServerVariableRecord(env) };
            return [
              name,
              (await resolveExecutable(command, hostPlatform, environment)) ?? command,
            ] as const;
          } catch {
            return [name, command] as const;
          }
        }),
    ).pipe(Effect.map((pairs) => new Map(pairs)));
  const readMcpContext = (threadId: ThreadId | null) =>
    threadId === null
      ? Effect.succeed(
          acpMcpContext(undefined, self, flavor.mcpOverHttp, flavor.deferMcpTools, callLauncher),
        )
      : Effect.gen(function* () {
          const session = yield* mcpSessions.read(threadId);
          const commands = yield* resolveCommands(session);
          return acpMcpContext(
            session,
            self,
            flavor.mcpOverHttp,
            flavor.deferMcpTools,
            callLauncher,
            (server, command) => commands.get(server) ?? command,
          );
        });
  const driver = flavor.driver;
  const continuationRequests = options.continuationRequests;

  const readCapabilities = Effect.gen(function* () {
    if (flavor.supportsNativeGoals === undefined) return flavor.capabilities;
    return {
      ...flavor.capabilities,
      turns: {
        ...flavor.capabilities.turns,
        supportsNativeGoals: yield* flavor.supportsNativeGoals,
      },
    };
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver,
    checksVersionAtHandshake: flavor.checksVersionAtHandshake === true,
    getCapabilities: Effect.fn("AcpAdapter.getCapabilities")(function* () {
      return yield* readCapabilities;
    }),
    planSelectionTransition: Effect.fn("AcpAdapter.planSelectionTransition")(function (input) {
      return Effect.succeed(acpSelectionTransition(input));
    }),
    openSession: Effect.fn("AcpAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const sessionScope = yield* Effect.scope;
        let itemIdentityVersion: 2 | undefined =
          input.initialProviderItemIdentityVersion ??
          (input.initialNativeThreadId === undefined ? 2 : undefined);
        const providerNativeId = (nativeId: string) =>
          acpProviderItemNativeId({
            instanceId: options.instanceId,
            itemIdentityVersion,
            nativeId,
          });
        const providerNodeId = (nativeItemId: string) =>
          idAllocator.derive.nodeFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const providerMessageId = (nativeItemId: string) =>
          idAllocator.derive.messageFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const providerTurnItemId = (nativeItemId: string) =>
          idAllocator.derive.turnItemFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const deriveProviderTurnId = (nativeTurnId: string) =>
          idAllocator.derive.providerTurn({
            driver,
            nativeTurnId: providerNativeId(nativeTurnId),
          });
        const useProviderThreadIdentity = (thread: OrchestrationV2ProviderThread): void => {
          itemIdentityVersion = thread.nativeMetadata?.itemIdentityVersion;
        };
        const terminalEnvironmentBySessionId = new Map<string, NodeJS.ProcessEnv>();
        interface PendingTerminalEnvironment {
          readonly environment: NodeJS.ProcessEnv | undefined;
          readonly claimUnknownSession: boolean;
          readonly sessionId: string | null;
        }
        let pendingTerminalEnvironment: PendingTerminalEnvironment | null = {
          environment: (yield* readMcpContext(input.threadId)).processEnvironment,
          claimUnknownSession: input.initialNativeThreadId === undefined,
          sessionId: input.initialNativeThreadId ?? null,
        };
        const prepareTerminalEnvironment = (
          mcpContext: AcpMcpContext,
          sessionId?: string,
        ): void => {
          pendingTerminalEnvironment = {
            environment: mcpContext.processEnvironment,
            claimUnknownSession: false,
            sessionId: sessionId ?? null,
          };
        };
        const prepareClaimableTerminalEnvironment = (mcpContext: AcpMcpContext): void => {
          pendingTerminalEnvironment = {
            environment: mcpContext.processEnvironment,
            claimUnknownSession: true,
            sessionId: null,
          };
        };
        const rememberTerminalEnvironment = (
          sessionId: string,
          mcpContext: AcpMcpContext,
        ): void => {
          const environment = mcpContext.processEnvironment;
          pendingTerminalEnvironment = null;
          if (environment === undefined) {
            terminalEnvironmentBySessionId.delete(sessionId);
          } else {
            terminalEnvironmentBySessionId.set(sessionId, environment);
          }
        };
        const clientTerminals: AcpClientTerminals | undefined =
          options.clientTerminals === undefined
            ? undefined
            : yield* makeAcpClientTerminals({
                defaultCwd: input.runtimePolicy.cwd ?? process.cwd(),
                environment: options.clientTerminals.environment,
                shellCommands: options.clientTerminals.shellCommands,
                environmentForSession: (sessionId) => {
                  const remembered = terminalEnvironmentBySessionId.get(sessionId);
                  if (remembered !== undefined) return remembered;
                  if (pendingTerminalEnvironment === null) return undefined;
                  if (
                    pendingTerminalEnvironment.sessionId === null &&
                    pendingTerminalEnvironment.claimUnknownSession
                  ) {
                    pendingTerminalEnvironment = {
                      ...pendingTerminalEnvironment,
                      sessionId,
                    };
                  }
                  return pendingTerminalEnvironment.sessionId === sessionId
                    ? pendingTerminalEnvironment.environment
                    : undefined;
                },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              );
        if (clientTerminals !== undefined) {
          yield* Scope.addFinalizer(sessionScope, clientTerminals.disposeAll);
        }
        const sessionScopedId = (sessionId: string, nativeId: string): string =>
          JSON.stringify([sessionId, nativeId]);
        const embeddedTerminalsByToolCallId = new Map<
          string,
          {
            readonly sessionId: string;
            readonly terminalIds: ReadonlyArray<string>;
            readonly toolCallId: string;
          }
        >();
        const toolCallIdsByAgentTerminalId = new Map<string, Set<string>>();
        const agentTerminalsById = new Map<string, AcpAgentTerminalState>();
        const rememberEmbeddedTerminals = (input: {
          readonly sessionId: string;
          readonly toolCallId: string;
          readonly terminalIds: ReadonlyArray<string>;
        }): void => {
          const toolCallKey = sessionScopedId(input.sessionId, input.toolCallId);
          for (const terminalId of embeddedTerminalsByToolCallId.get(toolCallKey)?.terminalIds ??
            []) {
            const terminalKey = sessionScopedId(input.sessionId, terminalId);
            const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
            toolCallIds?.delete(input.toolCallId);
            if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
          }
          embeddedTerminalsByToolCallId.delete(toolCallKey);
          embeddedTerminalsByToolCallId.set(toolCallKey, {
            sessionId: input.sessionId,
            terminalIds: input.terminalIds,
            toolCallId: input.toolCallId,
          });
          for (const terminalId of input.terminalIds) {
            const terminalKey = sessionScopedId(input.sessionId, terminalId);
            const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey) ?? new Set<string>();
            toolCallIds.add(input.toolCallId);
            toolCallIdsByAgentTerminalId.set(terminalKey, toolCallIds);
          }
          for (const oldest of embeddedTerminalsByToolCallId.keys()) {
            if (embeddedTerminalsByToolCallId.size <= 256) break;
            const remembered = embeddedTerminalsByToolCallId.get(oldest);
            if (remembered === undefined) continue;
            for (const terminalId of remembered.terminalIds) {
              const terminalKey = sessionScopedId(remembered.sessionId, terminalId);
              const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
              toolCallIds?.delete(remembered.toolCallId);
              if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
            }
            embeddedTerminalsByToolCallId.delete(oldest);
          }
        };
        const embeddedTerminalCommands = (
          sessionId: string,
          toolCallId: string,
        ): ReadonlyArray<string> =>
          (
            embeddedTerminalsByToolCallId.get(sessionScopedId(sessionId, toolCallId))
              ?.terminalIds ?? []
          ).flatMap((terminalId) => {
            const command =
              clientTerminals?.readCommandLine(terminalId) ??
              agentTerminalsById.get(sessionScopedId(sessionId, terminalId))?.command;
            return command === undefined ? [] : [command];
          });
        // Client terminals run with server privileges; apply turn policy and prior user approvals.
        const clientPolicyGrants = makeAcpClientPolicyGrants();
        let latestRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy =
          input.runtimePolicy;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const activeTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
        // Keyed by the agent's steer id; an injection can arrive before its send returns.
        const steerInjections = new Map<string, Deferred.Deferred<void>>();
        const steerInjection = (steerId: string) => {
          const existing = steerInjections.get(steerId);
          if (existing !== undefined) return existing;
          const created = Deferred.makeUnsafe<void>();
          steerInjections.set(steerId, created);
          return created;
        };
        let pendingStopCloseTurn: ActiveAcpTurn | null = null;
        let followsAgentWorkState = false;
        let postSettleContinuationEnabled = false;
        let defersFinalizeForBackgroundWork = false;
        let agentWork: Extract<
          EffectAcpSchema.SessionUpdate,
          { sessionUpdate: "state_update" }
        > | null = null;
        // The root's last reportForegroundWork state; undefined until the agent reports one.
        let rootForegroundWork: "running" | "idle" | undefined;
        const agentRequests = new Set<object>();
        const nativeChildren = new Map<string, AcpNativeChildSession>();
        const extractSubagentUpdate = (tool: AcpToolCallState) =>
          flavor.extractSubagentSessionEvent !== undefined && !followsAgentWorkState
            ? undefined
            : flavor.extractSubagentUpdate?.(tool);
        let turnAttached = yield* Deferred.make<boolean>();
        const activeSessionId = yield* Ref.make<string | null>(null);
        // Reported through hasPendingBackgroundWorkForThread so the run keeps ingesting their replies.
        const trailingTranscriptDrains = new Set<ActiveAcpSubagent>();
        const unreadToolCalls = makeAcpUnreadToolCalls();
        // session/load replays history before activeSessionId names the loaded session.
        const loadingSessionId = yield* Ref.make<string | null>(null);
        const contextUsageBySessionId = yield* Ref.make(
          new Map<string, ThreadTokenUsageSnapshot>(),
        );
        const nativeMetadataBySessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThreadNativeMetadata>(),
        );
        const providerThreadByNativeSessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThread>(),
        );
        const nativeBuildConfigurationBySessionId = new Map<string, AcpNativeBuildConfiguration>();
        const plansBySessionId = new Map<string, ActiveAcpTurn["plans"]>();
        const initialSessionActivationFailure = yield* Ref.make<{
          readonly sessionId: string;
          readonly error: EffectAcpErrors.AcpError;
        } | null>(null);
        const activeSessionSetup =
          yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>(null);
        const lastPublishedCatalogKey = yield* Ref.make<{
          readonly epoch: number;
          readonly key: string | null;
        }>({ epoch: 0, key: null });
        const sessionConfigurationPublishPermit = yield* Semaphore.make(1);
        const { resetPublishedCatalogKey, publishSessionConfiguration } =
          makeSessionConfigurationPublisher({
            flavor,
            activeSessionSetup,
            lastPublishedCatalogKey,
            sessionConfigurationPublishPermit,
          });
        const { setActiveSessionSetup } = makeSessionSetup({
          flavor,
          continuationRequests,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          set followsAgentWorkState(value) {
            followsAgentWorkState = value;
          },
          get postSettleContinuationEnabled() {
            return postSettleContinuationEnabled;
          },
          set postSettleContinuationEnabled(value) {
            postSettleContinuationEnabled = value;
          },
          get defersFinalizeForBackgroundWork() {
            return defersFinalizeForBackgroundWork;
          },
          set defersFinalizeForBackgroundWork(value) {
            defersFinalizeForBackgroundWork = value;
          },
          get agentWork() {
            return agentWork;
          },
          set agentWork(value) {
            agentWork = value;
          },
          get rootForegroundWork() {
            return rootForegroundWork;
          },
          set rootForegroundWork(value) {
            rootForegroundWork = value;
          },
          agentRequests,
          nativeChildren,
          activeSessionSetup,
          resetPublishedCatalogKey,
        });
        const activeSelection = yield* Ref.make<ModelSelection | null>(null);
        const activeInteractionMode = yield* Ref.make<ProviderInteractionMode | null>(null);
        // Mode values configureSession left the agent in; a later difference is the agent's own change.
        const configuredModes = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
        const { readModes } = makeSessionModeReader({
          get runtime() {
            return runtime;
          },
        });
        const configuredRuntimeMode = yield* Ref.make<
          ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"] | null
        >(null);
        const promptInstructionStates = yield* Ref.make(new Map<string, T3AcpInstructionState>());
        const promptRuntimeInstructions = yield* Ref.make(new Map<string, string>());
        const deliveredAppContext = yield* Ref.make(new Map<string, ReadonlyMap<string, string>>());
        // Unique markers keep delayed prompt completions from clearing later compactions.
        const compactionMarkers = yield* Ref.make(new Map<string, symbol>());
        // ACP may patch a completed compaction again; each compaction id marks its session once.
        const completedCompactionIds = yield* Ref.make(new Set<string>());
        const { markSessionCompacted } = makeCompactionTracking({
          activeTurn,
          deliveredAppContext,
          compactionMarkers,
          completedCompactionIds,
        });
        const advertisedCommandNames = yield* SubscriptionRef.make(
          new Map<string, ReadonlySet<string>>(),
        );
        const compactsContext =
          flavor.supportsCompaction === true ||
          flavor.compactSession !== undefined ||
          flavor.compactViaAdvertisedCommand === true;
        const runtimeRestartRequired = yield* Ref.make(false);
        const runtimeTeardownState = yield* Ref.make<AcpRuntimeTeardownState>({ _tag: "Idle" });
        const runtimeCallbackGeneration = yield* Ref.make(0);
        const runtimeCallbackGenerationCounter = yield* Ref.make(0);
        const allocateRuntimeCallbackGeneration = Ref.updateAndGet(
          runtimeCallbackGenerationCounter,
          (generation) => generation + 1,
        );
        const advanceRuntimeCallbackGeneration = allocateRuntimeCallbackGeneration.pipe(
          Effect.tap((generation) => Ref.set(runtimeCallbackGeneration, generation)),
        );
        const runtimeCallbackPermit = yield* Semaphore.make(1);
        const runtimeTransitionPermit = yield* Semaphore.make(1);
        const nativeResponseAcknowledgements = yield* Ref.make(
          new Map<
            string,
            {
              readonly acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
              readonly generation: number;
            }
          >(),
        );
        const pendingRuntimeRequests = yield* Ref.make(new Map<string, PendingRuntimeRequest>());
        const emitNativeResponseLifecycle =
          options.testHooks?.onNativeResponseLifecycle ?? (() => Effect.void);
        const nextElicitationOrdinal = yield* Ref.make(0);
        const snapshot = yield* Ref.make(emptySnapshotState());

        const {
          awaitRuntimeTeardown,
          runRuntimeCallbackAtGeneration,
          registerNativeResponseAcknowledgement,
          acknowledgeNativeResponse,
          awaitNativeResponseAcknowledgements,
          awaitAdmittedNativeResponses,
          quarantineNativeTransportAtGeneration,
          closeNativeTransport,
        } = makeTransportLifecycle({
          runtimeTeardownState,
          runtimeCallbackGeneration,
          advanceRuntimeCallbackGeneration,
          runtimeCallbackPermit,
          nativeResponseAcknowledgements,
          emitNativeResponseLifecycle,
        });
        const lastTurnRoute = yield* Ref.make<{
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
        } | null>(null);
        const wakeBuffer = yield* Ref.make<Array<EffectAcpSchema.SessionNotification>>([]);
        const noWakeReports = {
          reports: new Map<string, BackgroundWorkReport>(),
          offered: new Set<string>(),
        };
        const wakeReports = yield* Ref.make<{
          readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
          readonly offered: ReadonlySet<string>;
        }>(noWakeReports);
        const {
          recordWakeReport,
          detachedBackgroundCommandTurn,
          backgroundCommandTurn,
          detachBackgroundCommands,
          setBackgroundTaskRunning,
          applyBackgroundTaskMutationRunning,
          trackRunningBackgroundTools,
        } = makeBackgroundTaskTracking({
          flavor,
          activeTurn,
          wakeReports,
          get runningBackgroundTaskIds() {
            return runningBackgroundTaskIds;
          },
          get detachedBackgroundCommands() {
            return detachedBackgroundCommands;
          },
          get detachedUnawaitedTools() {
            return detachedUnawaitedTools;
          },
          get endedBackgroundTaskIds() {
            return endedBackgroundTaskIds;
          },
        });
        const continuationRequested = yield* Ref.make(false);
        const continuationGeneration = yield* Ref.make(0);
        const continuationPermit = yield* Semaphore.make(1);
        const continuationClosed = yield* Ref.make(false);
        // Quarantine stopped-run events so they cannot wake or attach to later runs.
        const stoppedRunQuarantine = yield* Ref.make(false);
        // Native subagents can outlive interrupts; carry lineage forward to finish their original turn items.
        const carryoverSubagents = yield* Ref.make<AcpCarryoverSubagents | null>(null);
        const handledBackgroundTaskIdsInActiveTurn = yield* Ref.make<ReadonlySet<string>>(
          new Set(),
        );
        const midTurnUnreportedCompletedTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Grok re-prompts on stale monitor notices; suppress output until a genuine terminal or app turn.
        const suppressPostSettleMonitorPrompt = yield* Ref.make(false);
        const runningBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Background command task id → the completed turn that owns its row. Ended commands stay,
        // bounded, so a later authoritative terminal still corrects the row on its run.
        const detachedBackgroundCommands = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        // Released outliving tool calls without a background task id → the completed turn that owns their row.
        const detachedUnawaitedTools = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        // Tombstones prevent mid-stream exit_code 0 and stale monitor events from resurrecting ended tasks.
        const endedBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          Queue.offer(events, event).pipe(Effect.asVoid);
        const { withModelContextWindow, publishProviderThreadState, projectExtractedContextUsage } =
          makeThreadProjection({
            flavor,
            driver,
            activeTurn,
            activeSessionId,
            contextUsageBySessionId,
            nativeMetadataBySessionId,
            providerThreadByNativeSessionId,
            activeSessionSetup,
            activeSelection,
            emitProviderEvent,
          });
        let scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void> = () =>
          Effect.void;
        let refreshModelSwitchCapability: Effect.Effect<void> = Effect.void;
        let reportStartupPhase: (phase: string | undefined) => Effect.Effect<void> = () =>
          Effect.void;
        let reportRuntimeGone: Effect.Effect<void> = Effect.void;
        const requireRuntimeRestart = Effect.gen(function* () {
          yield* Ref.set(runtimeRestartRequired, true);
          yield* reportRuntimeGone;
        });
        // openSession configures the session itself; a late setup that lands
        // first waits here and is adopted once that configuration is in place.
        const lateSessionSetup: {
          openSessionConfigured: boolean;
          pending: Effect.Effect<void> | null;
        } = { openSessionConfigured: false, pending: null };

        const nativeLogging = options.nativeLogging?.(input.threadId);
        const promptInactivityTimeoutMillis =
          flavor.promptInactivityTimeout === undefined
            ? undefined
            : Duration.toMillis(flavor.promptInactivityTimeout);
        // Each runtime owns its unanswered agent requests, so a dead process's leftovers
        // and late callbacks never reach its replacement.
        let openAgentRequests = new Set<string>();
        const {
          notePromptProgress,
          failReleasedTools,
          handleRuntimeTerminationAtGeneration,
          makeRuntimeInput,
        } = makeRuntimeInputHandlers({
          flavor,
          input,
          clientTerminals,
          activeTurn,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          get agentWork() {
            return agentWork;
          },
          set agentWork(value) {
            agentWork = value;
          },
          agentRequests,
          nativeChildren,
          activeSessionId,
          unreadToolCalls,
          nativeResponseAcknowledgements,
          emitNativeResponseLifecycle,
          runRuntimeCallbackAtGeneration,
          wakeBuffer,
          continuationRequested,
          detachedUnawaitedTools,
          requireRuntimeRestart,
          nativeLogging,
          promptInactivityTimeoutMillis,
          get openAgentRequests() {
            return openAgentRequests;
          },
          get publishNativeChildStatus() {
            return publishNativeChildStatus;
          },
          get hasDeferredBackgroundWork() {
            return hasDeferredBackgroundWork;
          },
          get emitTool() {
            return emitTool;
          },
          get cancelPendingRuntimeRequests() {
            return cancelPendingRuntimeRequests;
          },
          get terminalizeOpenForegroundTools() {
            return terminalizeOpenForegroundTools;
          },
          get finalizeTurn() {
            return finalizeTurn;
          },
        });
        let runtimeScope: Scope.Closeable | undefined;
        let runtime!: AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
        yield* Effect.addFinalizer(() =>
          runtimeScope === undefined
            ? Effect.void
            : Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore),
        );

        const {
          resolveItemOrdinal,
          resolveSubagentChildOrdinal,
          emitProviderRetry,
          reportProviderRetry,
        } = makeRetryProjection({ driver, activeTurn, stoppedRunQuarantine, emitProviderEvent });

        const lastCapturedProposedPlan = yield* Ref.make<{
          readonly nativeTurnId: string;
          readonly markdown: string;
          readonly planId: OrchestrationV2PlanArtifact["id"];
        } | null>(null);
        const { captureProposedPlan, lastProposedPlanMarkdown } = makeProposedPlanProjection({
          idAllocator,
          driver,
          activeTurn,
          emitProviderEvent,
          resolveItemOrdinal,
          lastCapturedProposedPlan,
        });

        const rememberSnapshotMessage = (message: OrchestrationV2ConversationMessage) =>
          Ref.update(snapshot, (current) => {
            const key = String(message.id);
            if (!current.messages.has(key)) current.order.push(key);
            current.messages.set(key, message);
            return current;
          });

        const textStreamFor = (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
        ): ActiveTextStream =>
          kind === "user"
            ? context.user
            : kind === "assistant"
              ? context.assistant
              : context.reasoning;

        const textEmissionPermit = yield* Semaphore.make(1);
        const {
          markClosingAssistantSegments,
          closeTextStreams,
          closeTextStreamsForNewTool,
          appendText,
          replaceText,
          emitSubagentAssistant,
          flushPendingSubagentAssistant,
          flushSubagentAssistant,
        } = makeSessionText({
          driver,
          sessionScope,
          providerNodeId,
          providerMessageId,
          providerTurnItemId,
          emitProviderEvent,
          resolveItemOrdinal,
          resolveSubagentChildOrdinal,
          rememberSnapshotMessage,
          textStreamFor,
          textEmissionPermit,
        });

        const {
          projectSubagentNotification,
          projectSubagentTool,
          terminalizeSubagentTools,
          drainSubagentTranscript,
          stopSubagentTranscriptFollower,
          startSubagentTrailingTranscriptDrain,
          emitSubagent,
          hasWorkingDescendant,
          publishNativeChildStatus,
          syncNativeChildren,
          followNativeChild,
        } = makeSessionSubagents({
          idAllocator,
          flavor,
          driver,
          input,
          sessionScope,
          get itemIdentityVersion() {
            return itemIdentityVersion;
          },
          providerNodeId,
          providerMessageId,
          providerTurnItemId,
          embeddedTerminalCommands,
          activeTurn,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          nativeChildren,
          activeSessionId,
          trailingTranscriptDrains,
          loadingSessionId,
          providerThreadByNativeSessionId,
          stoppedRunQuarantine,
          carryoverSubagents,
          emitProviderEvent,
          resolveItemOrdinal,
          resolveSubagentChildOrdinal,
          emitSubagentAssistant,
          flushSubagentAssistant,
          get offerContinuationRun() {
            return offerContinuationRun;
          },
        });

        const {
          isMonitorEndNoticeText,
          hasDeferredBackgroundWork,
          idleReportedSubagents,
          hasSurvivingBackgroundWork,
          rearmDeferredFinalize,
        } = makeBackgroundWorkChecks({
          flavor,
          get defersFinalizeForBackgroundWork() {
            return defersFinalizeForBackgroundWork;
          },
          agentRequests,
          get scheduleDeferredFinalize() {
            return scheduleDeferredFinalize;
          },
          emitSubagent,
        });

        // let breaks circular inference from monitor hydration re-entry.
        let emitTool: (
          context: ActiveAcpTurn,
          incoming: AcpToolCallState,
          projectedStatus?: ProjectedToolStatus,
          rawPayload?: unknown,
        ) => Effect.Effect<void> = () => Effect.void;

        const {
          markAwaitingBackgroundHydration,
          markPendingInjectedReport,
          clearMidTurnUnreportedTaskIds,
        } = makeBackgroundHydration({
          sessionScope,
          midTurnUnreportedCompletedTaskIds,
          rearmDeferredFinalize,
          get emitTool() {
            return emitTool;
          },
        });

        emitTool = makeTurnToolProjection({
          mcpSessions,
          flavor,
          driver,
          providerNodeId,
          providerTurnItemId,
          embeddedTerminalCommands,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          extractSubagentUpdate,
          contextUsageBySessionId,
          markSessionCompacted,
          handledBackgroundTaskIdsInActiveTurn,
          midTurnUnreportedCompletedTaskIds,
          detachedBackgroundCommandTurn,
          setBackgroundTaskRunning,
          applyBackgroundTaskMutationRunning,
          emitProviderEvent,
          resolveItemOrdinal,
          closeTextStreamsForNewTool,
          emitSubagent,
          syncNativeChildren,
          toolOutputText,
          setToolOutputText,
          appendToolOutputText,
          isMonitorEndNoticeText,
          rearmDeferredFinalize,
        });

        const { emitNotice, emitPlan } = makeTurnEvents({
          idAllocator,
          driver,
          providerNodeId,
          providerTurnItemId,
          plansBySessionId,
          emitProviderEvent,
          resolveItemOrdinal,
          closeTextStreams,
        });

        const { recordLoadedHistory } = makeSessionHistory({
          flavor,
          input,
          providerMessageId,
          activeSessionId,
          loadingSessionId,
          snapshot,
          get applyLateBackgroundMutation() {
            return applyLateBackgroundMutation;
          },
        });

        const {
          offerContinuationRun,
          applyLateBackgroundMutation,
          finishRegisteredBackgroundTool,
          projectDetachedBackgroundCommand,
          projectDetachedUnawaitedTool,
          bufferPostSettleWake,
        } = makeContinuations({
          flavor,
          driver,
          continuationRequests,
          input,
          activeTurn,
          get postSettleContinuationEnabled() {
            return postSettleContinuationEnabled;
          },
          activeSessionId,
          lastTurnRoute,
          wakeBuffer,
          wakeReports,
          continuationRequested,
          continuationGeneration,
          continuationPermit,
          continuationClosed,
          stoppedRunQuarantine,
          handledBackgroundTaskIdsInActiveTurn,
          midTurnUnreportedCompletedTaskIds,
          suppressPostSettleMonitorPrompt,
          runningBackgroundTaskIds,
          detachedBackgroundCommands,
          detachedUnawaitedTools,
          backgroundCommandTurn,
          endedBackgroundTaskIds,
          applyBackgroundTaskMutationRunning,
          trackRunningBackgroundTools,
          captureProposedPlan,
          setToolOutputText,
          rearmDeferredFinalize,
          get emitTool() {
            return emitTool;
          },
        });

        let applyFinalizedActiveTurnSubagentTerminal: (
          context: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ) => Effect.Effect<boolean> = () => Effect.succeed(false);

        const { projectAgentTerminalUpdate } = makeAgentTerminalProjection({
          sessionScopedId,
          toolCallIdsByAgentTerminalId,
          agentTerminalsById,
          setToolOutputText,
          get emitTool() {
            return emitTool;
          },
        });

        const { stopReasonFailure, settleIdleWork } = makeIdleSettlement({
          flavor,
          get pendingStopCloseTurn() {
            return pendingStopCloseTurn;
          },
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          get agentWork() {
            return agentWork;
          },
          agentRequests,
          get terminalizeOpenForegroundTools() {
            return terminalizeOpenForegroundTools;
          },
          get finalizeTurn() {
            return finalizeTurn;
          },
        });

        const { awaitRequestTurn, holdingAgentRequest } = makeRequestAdmission({
          flavor,
          activeTurn,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          get postSettleContinuationEnabled() {
            return postSettleContinuationEnabled;
          },
          agentRequests,
          get turnAttached() {
            return turnAttached;
          },
          activeSessionId,
          runRuntimeCallbackAtGeneration,
          stoppedRunQuarantine,
          rearmDeferredFinalize,
          offerContinuationRun,
          settleIdleWork,
        });

        const { handleSessionUpdate } = makeSessionUpdates({
          flavor,
          activeTurn,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          get postSettleContinuationEnabled() {
            return postSettleContinuationEnabled;
          },
          get agentWork() {
            return agentWork;
          },
          set agentWork(value) {
            agentWork = value;
          },
          extractSubagentUpdate,
          activeSessionId,
          contextUsageBySessionId,
          nativeMetadataBySessionId,
          wakeBuffer,
          continuationRequested,
          stoppedRunQuarantine,
          carryoverSubagents,
          handledBackgroundTaskIdsInActiveTurn,
          midTurnUnreportedCompletedTaskIds,
          suppressPostSettleMonitorPrompt,
          runningBackgroundTaskIds,
          applyBackgroundTaskMutationRunning,
          publishProviderThreadState,
          projectExtractedContextUsage,
          emitProviderRetry,
          appendText,
          replaceText,
          projectSubagentNotification,
          projectSubagentTool,
          emitSubagent,
          followNativeChild,
          setToolOutputText,
          appendToolOutputText,
          hasDeferredBackgroundWork,
          idleReportedSubagents,
          rearmDeferredFinalize,
          get emitTool() {
            return emitTool;
          },
          markAwaitingBackgroundHydration,
          markPendingInjectedReport,
          clearMidTurnUnreportedTaskIds,
          emitNotice,
          emitPlan,
          offerContinuationRun,
          applyLateBackgroundMutation,
          projectDetachedBackgroundCommand,
          projectDetachedUnawaitedTool,
          bufferPostSettleWake,
          get applyFinalizedActiveTurnSubagentTerminal() {
            return applyFinalizedActiveTurnSubagentTerminal;
          },
          projectAgentTerminalUpdate,
          settleIdleWork,
          recordLoadedHistory,
          get updateCarryoverSubagentStatus() {
            return updateCarryoverSubagentStatus;
          },
          get finalizeTurn() {
            return finalizeTurn;
          },
        });

        const {
          activeContext,
          beginApprovalRequest,
          requestUserInputWithAdmission,
          cancelPendingRuntimeRequests,
        } = makeRuntimeRequests({
          idAllocator,
          flavor,
          driver,
          input,
          providerNodeId,
          providerTurnItemId,
          activeTurn,
          get turnAttached() {
            return turnAttached;
          },
          set turnAttached(value) {
            turnAttached = value;
          },
          pendingRuntimeRequests,
          runRuntimeCallbackAtGeneration,
          registerNativeResponseAcknowledgement,
          acknowledgeNativeResponse,
          emitProviderEvent,
          get runtimeMcpBridge() {
            return runtimeMcpBridge;
          },
          resolveItemOrdinal,
          closeTextStreams,
          awaitRequestTurn,
        });

        const {
          mutateCarryoverSubagentStatus,
          updateCarryoverSubagentStatus,
          finishSubagentFromNotice,
          projectDeferredCarryoverTerminals,
          terminalizeCarryoverSubagents,
        } = makeCarryoverSubagents({
          driver,
          activeTurn,
          activeSessionId,
          recordWakeReport,
          carryoverSubagents,
          emitProviderEvent,
          flushSubagentAssistant,
          terminalizeSubagentTools,
          drainSubagentTranscript,
          stopSubagentTranscriptFollower,
          startSubagentTrailingTranscriptDrain,
          emitSubagent,
          rearmDeferredFinalize,
        });

        applyFinalizedActiveTurnSubagentTerminal = makeFinalizedSubagentProjection({
          flavor,
          extractSubagentUpdate,
          emitSubagent,
          mutateCarryoverSubagentStatus,
        });

        const { projectAcpRuntimeSessionUpdateEffect, projectAcpRuntimeSessionUpdate } =
          makeRuntimeNotificationHandlers({
            flavor,
            clientTerminals,
            rememberEmbeddedTerminals,
            activeTurn,
            steerInjection,
            publishSessionConfiguration,
            markSessionCompacted,
            advertisedCommandNames,
            runRuntimeCallbackAtGeneration,
            projectExtractedContextUsage,
            notePromptProgress,
            get runtime() {
              return runtime;
            },
            recordLoadedHistory,
            handleSessionUpdate,
          });

        const { clientPolicyContext, wireAcpRuntimeTerminalHandlers, wireAcpRuntimeMcpHandlers } =
          makeClientHandlers({
            clientTerminals,
            clientPolicyGrants,
            get latestRuntimePolicy() {
              return latestRuntimePolicy;
            },
            activeTurn,
          });

        const { adoptLateSessionSetup } = makeLateSessionSetup({
          nativeBuildConfigurationBySessionId,
          activeSessionSetup,
          resetPublishedCatalogKey,
          publishSessionConfiguration,
          activeSelection,
          activeInteractionMode,
          get refreshModelSwitchCapability() {
            return refreshModelSwitchCapability;
          },
        });

        const { wireAcpRuntimeHandlers } = makeRuntimeHandlers({
          flavor,
          input,
          sessionScope,
          clientPolicyGrants,
          get latestRuntimePolicy() {
            return latestRuntimePolicy;
          },
          activeTurn,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          get postSettleContinuationEnabled() {
            return postSettleContinuationEnabled;
          },
          get rootForegroundWork() {
            return rootForegroundWork;
          },
          set rootForegroundWork(value) {
            rootForegroundWork = value;
          },
          activeSessionId,
          unreadToolCalls,
          nativeBuildConfigurationBySessionId,
          markSessionCompacted,
          pendingRuntimeRequests,
          nextElicitationOrdinal,
          runRuntimeCallbackAtGeneration,
          registerNativeResponseAcknowledgement,
          acknowledgeNativeResponse,
          recordWakeReport,
          stoppedRunQuarantine,
          handledBackgroundTaskIdsInActiveTurn,
          backgroundCommandTurn,
          get refreshModelSwitchCapability() {
            return refreshModelSwitchCapability;
          },
          lateSessionSetup,
          get runtimeScope() {
            return runtimeScope;
          },
          get runtimeMcpBridge() {
            return runtimeMcpBridge;
          },
          reportProviderRetry,
          captureProposedPlan,
          lastProposedPlanMarkdown,
          toolOutputText,
          applyLateBackgroundMutation,
          finishRegisteredBackgroundTool,
          awaitRequestTurn,
          holdingAgentRequest,
          activeContext,
          beginApprovalRequest,
          requestUserInputWithAdmission,
          finishSubagentFromNotice,
          projectAcpRuntimeSessionUpdate,
          clientPolicyContext,
          wireAcpRuntimeTerminalHandlers,
          wireAcpRuntimeMcpHandlers,
          adoptLateSessionSetup,
          get finalizeTurn() {
            return finalizeTurn;
          },
        });

        const {
          startAcpRuntime,
          restartAcpRuntime,
          startReplacementAcpRuntime,
          commitReplacementSession,
        } = makeRuntimeLifecycle({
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
          get reportStartupPhase() {
            return reportStartupPhase;
          },
          get openAgentRequests() {
            return openAgentRequests;
          },
          set openAgentRequests(value) {
            openAgentRequests = value;
          },
          failReleasedTools,
          handleRuntimeTerminationAtGeneration,
          makeRuntimeInput,
          get runtimeScope() {
            return runtimeScope;
          },
          set runtimeScope(value) {
            runtimeScope = value;
          },
          get runtime() {
            return runtime;
          },
          set runtime(value) {
            runtime = value;
          },
          get runtimeMcpBridge() {
            return runtimeMcpBridge;
          },
          set runtimeMcpBridge(value) {
            runtimeMcpBridge = value;
          },
          stopSubagentTranscriptFollower,
          cancelPendingRuntimeRequests,
          projectAcpRuntimeSessionUpdateEffect,
          projectAcpRuntimeSessionUpdate,
          wireAcpRuntimeTerminalHandlers,
          wireAcpRuntimeMcpHandlers,
          wireAcpRuntimeHandlers,
        });

        // Read before the session exists: its own config updates replace what the client showed.
        const unsetOptionDefaults = yield* flavor.unsetOptionDefaults ?? Effect.succeed([]);
        const isSessionLoadDisconnect = (err: unknown): boolean => {
          if (!err || typeof err !== "object") return false;
          const record = err as { readonly _tag?: unknown; readonly cause?: unknown };
          if (
            record._tag === "AcpTransportError" ||
            record._tag === "AcpProcessExitedError" ||
            record._tag === "AcpInputStreamEndedError"
          ) {
            return true;
          }
          return record.cause !== undefined && isSessionLoadDisconnect(record.cause);
        };
        const initialStart = yield* Effect.result(
          startAcpRuntime(input.threadId, input.initialNativeThreadId),
        );
        const started = Result.isSuccess(initialStart)
          ? initialStart.success
          : yield* Effect.gen(function* () {
              const failedMethod =
                "method" in initialStart.failure ? initialStart.failure.method : undefined;
              const sessionLoadError =
                failedMethod === "session/load" ||
                failedMethod === "session/resume" ||
                isSessionLoadDisconnect(initialStart.failure);
              if (input.initialNativeThreadId === undefined || !sessionLoadError) {
                return yield* initialStart.failure;
              }
              yield* Ref.set(initialSessionActivationFailure, {
                sessionId: input.initialNativeThreadId,
                error: initialStart.failure,
              });
              itemIdentityVersion = 2;
              yield* Ref.set(runtimeRestartRequired, false);
              prepareClaimableTerminalEnvironment(yield* readMcpContext(input.threadId));
              return yield* startAcpRuntime(input.threadId);
            });
        yield* Ref.set(activeSessionId, started.sessionId);
        yield* Ref.set(loadingSessionId, null);
        yield* setActiveSessionSetup(started);
        rememberTerminalEnvironment(started.sessionId, yield* readMcpContext(input.threadId));
        yield* runtime.drainEvents;
        const steersWithPrompt = flavor.steersWithPrompt?.(started.initializeResult) === true;
        const capabilities = negotiatedCapabilities(
          yield* readCapabilities,
          started,
          flavor.modelOptionArrivesLate === true,
          flavor.forkFromTurn?.supported(started.initializeResult) === true,
          steersWithPrompt,
        );
        const canLoadSession = started.initializeResult.agentCapabilities?.loadSession === true;
        const canResumeSession =
          started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null;
        const supportsImagePrompts = acpSupportsImagePrompts({
          flavorSupportsImagePrompts: flavor.supportsImagePrompts,
          negotiatedImage:
            started.initializeResult.agentCapabilities?.promptCapabilities?.image === true,
        });

        const { activateSession, validateModelSelection, configureSession } = makeConfigureSession({
          flavor,
          readMcpContext,
          driver,
          prepareTerminalEnvironment,
          rememberTerminalEnvironment,
          loadingSessionId,
          nativeBuildConfigurationBySessionId,
          initialSessionActivationFailure,
          activeSessionSetup,
          publishSessionConfiguration,
          activeSelection,
          configuredModes,
          readModes,
          configuredRuntimeMode,
          get reportStartupPhase() {
            return reportStartupPhase;
          },
          get runtime() {
            return runtime;
          },
          canLoadSession,
          canResumeSession,
        });

        yield* configureSession(
          started,
          input.modelSelection,
          input.runtimePolicy,
          started.sessionId !== input.initialNativeThreadId ? unsetOptionDefaults : [],
        );
        yield* Ref.set(activeSelection, input.modelSelection);
        yield* Ref.set(activeInteractionMode, input.runtimePolicy.interactionMode);
        const createdAt = yield* DateTime.now;
        let providerSession: OrchestrationV2ProviderSession = {
          id: input.providerSessionId,
          driver,
          providerInstanceId: options.instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: {
            ...capabilities,
            sessions: {
              ...capabilities.sessions,
              supportsModelSwitchInSession:
                capabilities.sessions.supportsModelSwitchInSession ||
                canSwitchModelInSession(
                  yield* runtime.getConfigOptions,
                  (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
                ),
            },
          },
          createdAt,
          updatedAt: createdAt,
          lastError: null,
        };
        // Config options can first offer a model after setup, e.g. when a
        // session/load response arrives after replay idle. Upgrade-only: a
        // later partial config update must not revoke the switch mid-session.
        refreshModelSwitchCapability = Effect.gen(function* () {
          if (providerSession.capabilities.sessions.supportsModelSwitchInSession) {
            return;
          }
          const supportsModelSwitchInSession = canSwitchModelInSession(
            yield* runtime.getConfigOptions,
            (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
          );
          if (!supportsModelSwitchInSession) {
            return;
          }
          const updatedAt = yield* DateTime.now;
          const { capabilities } = providerSession;
          providerSession = {
            ...providerSession,
            capabilities: {
              ...capabilities,
              sessions: { ...capabilities.sessions, supportsModelSwitchInSession },
            },
            updatedAt,
          };
          yield* emitProviderEvent({ type: "provider_session.updated", driver, providerSession });
        });
        reportStartupPhase = Effect.fn("AcpAdapterV2.reportStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const updatedAt = yield* DateTime.now;
          // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
          const phase =
            requested ??
            (Ref.getUnsafe(runtimeRestartRequired) && Ref.getUnsafe(activeTurn) === null
              ? "launch"
              : undefined);
          if (providerSession.startupPhase === phase) return;
          const { startupPhase: _reported, ...reported } = providerSession;
          providerSession = {
            ...reported,
            ...(phase === undefined ? {} : { startupPhase: phase }),
            updatedAt,
          };
          yield* emitProviderEvent({ type: "provider_session.updated", driver, providerSession });
        });
        reportRuntimeGone = Effect.suspend(() =>
          providerSession.startupPhase === undefined ? reportStartupPhase(undefined) : Effect.void,
        );
        // An agent that exited while the session opened found these reports unset.
        yield* reportRuntimeGone;
        lateSessionSetup.openSessionConfigured = true;
        const pendingLateSessionSetup = lateSessionSetup.pending;
        lateSessionSetup.pending = null;
        if (pendingLateSessionSetup !== null) {
          yield* pendingLateSessionSetup;
        }

        const {
          providerTurnPayload,
          terminalizeOpenForegroundTools,
          promptStillRunsAfterHold,
          quarantineStoppedRun,
          finalizeTurn,
          schedulePostSettleHoldExpiry,
        } = makeTurnSettlement({
          options,
          idAllocator,
          mcpSessions,
          flavor,
          driver,
          input,
          sessionScope,
          activeTurn,
          steerInjections,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          get postSettleContinuationEnabled() {
            return postSettleContinuationEnabled;
          },
          extractSubagentUpdate,
          activeSessionId,
          contextUsageBySessionId,
          providerThreadByNativeSessionId,
          activeSelection,
          configuredModes,
          readModes,
          markSessionCompacted,
          compactsContext,
          lastTurnRoute,
          wakeBuffer,
          noWakeReports,
          wakeReports,
          continuationRequested,
          continuationGeneration,
          continuationPermit,
          stoppedRunQuarantine,
          carryoverSubagents,
          midTurnUnreportedCompletedTaskIds,
          runningBackgroundTaskIds,
          detachedBackgroundCommands,
          detachedUnawaitedTools,
          detachBackgroundCommands,
          emitProviderEvent,
          get reportRuntimeGone() {
            return reportRuntimeGone;
          },
          resolveItemOrdinal,
          emitProviderRetry,
          textEmissionPermit,
          markClosingAssistantSegments,
          closeTextStreams,
          flushPendingSubagentAssistant,
          terminalizeSubagentTools,
          stopSubagentTranscriptFollower,
          emitSubagent,
          hasWorkingDescendant,
          hasDeferredBackgroundWork,
          get emitTool() {
            return emitTool;
          },
          offerContinuationRun,
        });

        scheduleDeferredFinalize = makeDeferredFinalization({
          options,
          flavor,
          sessionScope,
          get defersFinalizeForBackgroundWork() {
            return defersFinalizeForBackgroundWork;
          },
          hasDeferredBackgroundWork,
          finalizeTurn,
        });

        const { watchPromptInactivity } = makePromptInactivity({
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
          get openAgentRequests() {
            return openAgentRequests;
          },
          get runtimeScope() {
            return runtimeScope;
          },
          cancelPendingRuntimeRequests,
          terminalizeOpenForegroundTools,
          finalizeTurn,
        });

        const { imageAttachmentBlocks, promptAttachmentBlocks } = makePromptAttachments({
          fileSystem,
          host,
          flavor,
          driver,
          activeSessionSetup,
          supportsImagePrompts,
        });

        const { resolvePromptParts, commitAcpAppContext, followPrompt, steerWithPrompt } =
          makePromptDelivery({
            options,
            childProcessSpawner,
            host,
            mcpSessions,
            flavor,
            driver,
            input,
            sessionScope,
            activeTurn,
            get pendingStopCloseTurn() {
              return pendingStopCloseTurn;
            },
            get followsAgentWorkState() {
              return followsAgentWorkState;
            },
            get defersFinalizeForBackgroundWork() {
              return defersFinalizeForBackgroundWork;
            },
            agentRequests,
            activeSessionSetup,
            promptInstructionStates,
            promptRuntimeInstructions,
            deliveredAppContext,
            compactionMarkers,
            markSessionCompacted,
            runtimeCallbackGeneration,
            runtimeTransitionPermit,
            pendingRuntimeRequests,
            runRuntimeCallbackAtGeneration,
            get scheduleDeferredFinalize() {
              return scheduleDeferredFinalize;
            },
            requireRuntimeRestart,
            promptInactivityTimeoutMillis,
            get runtime() {
              return runtime;
            },
            reportProviderRetry,
            closeTextStreams,
            hasDeferredBackgroundWork,
            idleReportedSubagents,
            hasSurvivingBackgroundWork,
            finishRegisteredBackgroundTool,
            stopReasonFailure,
            steersWithPrompt,
            terminalizeOpenForegroundTools,
            finalizeTurn,
            schedulePostSettleHoldExpiry,
            watchPromptInactivity,
            promptAttachmentBlocks,
          });

        const { restartRuntimeAfterTeardownIfRequired } = makeRuntimeRestart({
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
          get reportStartupPhase() {
            return reportStartupPhase;
          },
          restartAcpRuntime,
        });

        const { startTurn } = makeTurnStart({
          flavor,
          driver,
          readCapabilities,
          input,
          sessionScope,
          deriveProviderTurnId,
          useProviderThreadIdentity,
          get latestRuntimePolicy() {
            return latestRuntimePolicy;
          },
          set latestRuntimePolicy(value) {
            latestRuntimePolicy = value;
          },
          activeTurn,
          get followsAgentWorkState() {
            return followsAgentWorkState;
          },
          get postSettleContinuationEnabled() {
            return postSettleContinuationEnabled;
          },
          get defersFinalizeForBackgroundWork() {
            return defersFinalizeForBackgroundWork;
          },
          get agentWork() {
            return agentWork;
          },
          set agentWork(value) {
            agentWork = value;
          },
          get rootForegroundWork() {
            return rootForegroundWork;
          },
          get turnAttached() {
            return turnAttached;
          },
          set turnAttached(value) {
            turnAttached = value;
          },
          activeSessionId,
          loadingSessionId,
          contextUsageBySessionId,
          nativeMetadataBySessionId,
          providerThreadByNativeSessionId,
          activeSessionSetup,
          setActiveSessionSetup,
          activeSelection,
          activeInteractionMode,
          configuredRuntimeMode,
          deliveredAppContext,
          compactionMarkers,
          advertisedCommandNames,
          runtimeCallbackGeneration,
          runtimeCallbackPermit,
          runtimeTransitionPermit,
          awaitRuntimeTeardown,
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
          emitProviderEvent,
          get scheduleDeferredFinalize() {
            return scheduleDeferredFinalize;
          },
          promptInactivityTimeoutMillis,
          get runtime() {
            return runtime;
          },
          rememberSnapshotMessage,
          syncNativeChildren,
          hasDeferredBackgroundWork,
          idleReportedSubagents,
          rearmDeferredFinalize,
          settleIdleWork,
          handleSessionUpdate,
          projectDeferredCarryoverTerminals,
          activateSession,
          validateModelSelection,
          configureSession,
          providerTurnPayload,
          finalizeTurn,
          schedulePostSettleHoldExpiry,
          watchPromptInactivity,
          resolvePromptParts,
          restartRuntimeAfterTeardownIfRequired,
          followPrompt,
        });

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                yield* Ref.set(continuationClosed, true);
                yield* Ref.update(continuationGeneration, (value) => value + 1);
              }),
            );
            // A session released mid-prompt (worktree handoff) never sees its prompt settle.
            const openTurn = yield* Ref.get(activeTurn);
            if (openTurn !== null && !openTurn.finalized) {
              openTurn.interrupted = true;
              yield* finalizeTurn(openTurn, "interrupted");
            }
            const requests = [...(yield* Ref.get(pendingRuntimeRequests)).values()];
            yield* Effect.forEach(
              requests,
              (request) =>
                request.type === "approval"
                  ? Deferred.succeed(request.decision, "cancel").pipe(Effect.ignore)
                  : Deferred.succeed(request.answers, null).pipe(Effect.ignore),
              { discard: true },
            );
            const closingError = new EffectAcpErrors.AcpTransportError({
              detail: "The ACP session closed before its admitted response reached the transport",
              cause: "ACP session transport closed",
            });
            yield* Effect.forEach(
              requests,
              (request) => Deferred.fail(request.nativeResponseAcknowledgement, closingError),
              { discard: true },
            );
            const transportHadOutstandingResponses = yield* closeNativeTransport;
            const sessionCapabilities =
              started.initializeResult.agentCapabilities?.sessionCapabilities;
            if (sessionCapabilities?.close != null) {
              yield* runtimeTransitionPermit.withPermitsIfAvailable(1)(
                Effect.gen(function* () {
                  const teardownState = yield* Ref.get(runtimeTeardownState);
                  const restartRequired = yield* Ref.get(runtimeRestartRequired);
                  if (
                    teardownState._tag === "Idle" &&
                    !restartRequired &&
                    !transportHadOutstandingResponses
                  ) {
                    // Finalizers can't be interrupted, so an agent that never
                    // answers would keep its process and this scope open.
                    yield* runtime
                      .closeSession()
                      .pipe(Effect.timeoutOption("10 seconds"), Effect.ignore);
                  }
                }),
              );
            }
            if (flavor.assertComplete !== undefined) {
              yield* flavor.assertComplete.pipe(Effect.orDie);
            }
            if (runtimeScope !== undefined) {
              yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
            }
          }),
        );

        const { canReportBackgroundWork, sessionHasPendingBackgroundWork } =
          makePendingBackgroundWork({
            flavor,
            continuationRequests,
            activeTurn,
            get followsAgentWorkState() {
              return followsAgentWorkState;
            },
            get postSettleContinuationEnabled() {
              return postSettleContinuationEnabled;
            },
            get agentWork() {
              return agentWork;
            },
            agentRequests,
            activeSessionId,
            wakeBuffer,
            continuationRequested,
            carryoverSubagents,
            midTurnUnreportedCompletedTaskIds,
            runningBackgroundTaskIds,
            hasWorkingDescendant,
          });
        const sessionRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: options.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            return providerSession;
          },
          canResumeAfterRestart: canLoadSession || canResumeSession,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          ...(flavor.getModelContextWindow === undefined
            ? {}
            : {
                getModelContextWindow: (selection) => {
                  const session = Ref.getUnsafe(activeSessionSetup);
                  return session === null
                    ? undefined
                    : flavor.getModelContextWindow?.(selection, session);
                },
              }),
          ...(canReportBackgroundWork
            ? { hasPendingBackgroundWork: sessionHasPendingBackgroundWork }
            : {}),
          // Root-subscription probe: only T3's own trailing transcript reads. Replacement checks
          // (includeSubagents) keep the session-wide answer they used before this probe existed.
          hasPendingBackgroundWorkForThread: (providerThread, options) =>
            options?.includeSubagents === true
              ? canReportBackgroundWork
                ? sessionHasPendingBackgroundWork
                : Effect.succeed(false)
              : Effect.sync(() =>
                  [...trailingTranscriptDrains].some(
                    (subagent) =>
                      subagent.rootSessionId === providerThread.nativeThreadRef?.nativeId,
                  ),
                ),
          ensureThread: Effect.fn("AcpAdapterV2.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  if (threadInput.forceNewNativeThread) {
                    const currentTurn = yield* Ref.get(activeTurn);
                    const pendingWork = yield* (
                      sessionRuntime.hasPendingBackgroundWork ?? Effect.succeed(false)
                    );
                    if (currentTurn !== null || pendingWork)
                      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail:
                          "Cannot replace ACP session while a turn or background work is active",
                      });
                    yield* awaitRuntimeTeardown();
                    const previousItemIdentityVersion = itemIdentityVersion;
                    itemIdentityVersion = 2;
                    prepareTerminalEnvironment(yield* readMcpContext(threadInput.threadId));
                    yield* startReplacementAcpRuntime(threadInput.threadId, (candidate) =>
                      commitReplacementSession(threadInput.threadId, candidate),
                    ).pipe(
                      Effect.tapError(() =>
                        Effect.sync(() => {
                          itemIdentityVersion = previousItemIdentityVersion;
                        }),
                      ),
                    );
                  }
                  const now = yield* DateTime.now;
                  const sessionId = yield* Ref.get(activeSessionId);
                  if (sessionId === null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP runtime did not produce a session id",
                    });
                  }
                  const created = makeProviderThread({
                    driver,
                    providerInstanceId: options.instanceId,
                    idAllocator,
                    appThreadId: threadInput.threadId,
                    providerSessionId: input.providerSessionId,
                    nativeThreadId: sessionId,
                    ...(itemIdentityVersion === undefined ? {} : { itemIdentityVersion }),
                    now,
                  });
                  const replayedUsage = (yield* Ref.get(contextUsageBySessionId)).get(sessionId);
                  const contextUsage =
                    replayedUsage === undefined
                      ? null
                      : yield* withModelContextWindow(sessionId, replayedUsage);
                  if (contextUsage !== null) {
                    yield* Ref.update(contextUsageBySessionId, (current) =>
                      new Map(current).set(sessionId, contextUsage),
                    );
                  }
                  const providerThread =
                    threadInput.forceNewNativeThread && threadInput.existingProviderThread
                      ? { ...created, id: threadInput.existingProviderThread.id }
                      : { ...created, contextUsage };
                  yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                    new Map(current).set(sessionId, providerThread),
                  );
                  return providerThread;
                }),
              );
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("AcpAdapterV2.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly modelSelection?: ModelSelection;
              readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
            }) {
              if (threadInput.providerThread.status === "error") {
                // A broken turn left this native history unusable; the caller recovers in a fresh session.
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: "The native session history is unusable.",
                });
              }
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  const sessionId = yield* nativeThreadId(driver, threadInput.providerThread);
                  const previousItemIdentityVersion = itemIdentityVersion;
                  useProviderThreadIdentity(threadInput.providerThread);
                  const restorePreviousItemIdentity = Effect.sync(() => {
                    itemIdentityVersion = previousItemIdentityVersion;
                  });
                  const restartAfterInterrupt = yield* restartRuntimeAfterTeardownIfRequired(
                    threadInput.providerThread.appThreadId,
                  ).pipe(Effect.tapError(() => restorePreviousItemIdentity));
                  if ((yield* Ref.get(activeSessionId)) !== sessionId || restartAfterInterrupt) {
                    yield* Ref.set(snapshot, emptySnapshotState());
                    const activated = yield* activateSession(
                      sessionId,
                      threadInput.providerThread.appThreadId,
                    ).pipe(Effect.tapError(() => restorePreviousItemIdentity));
                    yield* Ref.set(activeSessionId, activated.sessionId);
                    yield* Ref.set(loadingSessionId, null);
                    yield* setActiveSessionSetup(activated);
                    const nextSelection = threadInput.modelSelection ?? input.modelSelection;
                    const nextRuntimePolicy = threadInput.runtimePolicy ?? input.runtimePolicy;
                    yield* configureSession(activated, nextSelection, nextRuntimePolicy);
                    yield* Ref.set(activeSelection, nextSelection);
                    yield* Ref.set(activeInteractionMode, nextRuntimePolicy.interactionMode);
                  }
                  const now = yield* DateTime.now;
                  return {
                    ...threadInput.providerThread,
                    providerSessionId: input.providerSessionId,
                    status: "idle" as const,
                    updatedAt: now,
                  };
                }),
              );
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn,
          ...(compactsContext
            ? {
                compactThread: Effect.fn("AcpAdapterV2.compactThread")(function* (
                  turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
                ) {
                  return yield* startTurn({
                    ...turnInput,
                    message: { ...turnInput.message, text: "/compact" },
                  });
                }),
              }
            : {}),
          steerTurn: Effect.fn("AcpAdapterV2.steerTurn")(
            function* (turnInput) {
              if (steersWithPrompt) return yield* steerWithPrompt(turnInput);
              const steering = flavor.steering;
              // A text-only steer leaves attachments to the orchestrator's restart.
              if (
                steering === undefined ||
                (turnInput.message.attachments.length > 0 &&
                  flavor.capabilities.turns.activeSteeringAcceptsAttachments === false)
              ) {
                return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                });
              }
              const context = yield* Ref.get(activeTurn);
              if (
                context === null ||
                context.finalized ||
                context.providerTurnId !== turnInput.providerTurnId
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
                });
              }
              // An agent that drops an early cancel drops an early steer too.
              const startHold = flavor.cancelAfterPromptStarts;
              if (startHold !== undefined) {
                yield* Deferred.await(context.promptStarted).pipe(
                  Effect.timeoutOption(startHold.bound),
                );
              }
              const text = yield* providerMessageTextWithAttachmentPaths({
                text: turnInput.message.text,
                attachments: turnInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                resolveExtractedTextPath: host.resolveExtractedTextPath,
              });
              const images = yield* imageAttachmentBlocks(turnInput.message.attachments);
              const isNativeSlashCommand = turnInput.message.text.trimStart().startsWith("/");
              const compactionMarker = (yield* Ref.get(compactionMarkers)).get(
                context.nativeThreadId,
              );
              const seenAppContext =
                context.appContextOffered ??
                (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId);
              const appContextEntries = unsentAcpAppContext(
                turnInput.appContext,
                seenAppContext,
                isNativeSlashCommand,
              );
              const steerText =
                appContextEntries.length === 0
                  ? text
                  : text.length > 0
                    ? `${appContextEntries.map(formatAcpAppContextEntry).join("\n")}\n\n${text}`
                    : appContextEntries.map(formatAcpAppContextEntry).join("\n");
              const appContextSequence =
                appContextEntries.length === 0 ? 0 : ++context.appContextSequence;
              const steerId = yield* steering.send(
                runtime,
                context.nativeThreadId,
                steerText,
                images,
              );
              let steerConfirmed = true;
              if (steerId !== undefined) {
                const injected = steerInjection(steerId);
                // The agent reads a steer at its next step. One that lands after the last
                // step is dropped, and the turn settles right after; the orchestrator then
                // sends it as a follow-up. The bound keeps Stop from queueing behind a tool.
                const outcome = yield* Effect.raceFirst(
                  Deferred.await(injected).pipe(Effect.as("injected" as const)),
                  Deferred.await(context.promptWireSettled).pipe(Effect.as("settled" as const)),
                ).pipe(Effect.timeoutOption(STEER_DELIVERY_BOUND));
                steerInjections.delete(steerId);
                if (Option.contains(outcome, "settled") && !(yield* Deferred.isDone(injected))) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `Provider turn ${turnInput.providerTurnId} ended before it read the steering message.`,
                  });
                }
                // A steer still unread at the bound may yet be dropped, so its notes stay unsent.
                steerConfirmed = yield* Deferred.isDone(injected);
              }
              if (
                steerConfirmed &&
                appContextEntries.length > 0 &&
                !context.interrupted &&
                (yield* Ref.get(compactionMarkers)).get(context.nativeThreadId) === compactionMarker
              ) {
                context.appContextOffered = mergeAcpAppContext(
                  context.appContextOffered ??
                    (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId),
                  appContextEntries,
                );
                yield* commitAcpAppContext({
                  context,
                  entries: appContextEntries,
                  compactionMarker,
                  sequence: appContextSequence,
                });
              }
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterSteerRunUnsupportedError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          // The held turn already waits on these commands; their tool calls carry no task id,
          // so any id matches while one runs on this thread.
          ...(flavor.toolOutlivesPrompt === undefined
            ? {}
            : {
                awaitBackgroundTasks: Effect.fn("AcpAdapterV2.awaitBackgroundTasks")(function* ({
                  providerThread,
                  taskIds,
                  awaited,
                }) {
                  const outlives = flavor.toolOutlivesPrompt;
                  const context = yield* Ref.get(activeTurn);
                  if (
                    outlives === undefined ||
                    !defersFinalizeForBackgroundWork ||
                    context === null ||
                    context.finalized ||
                    context.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
                  ) {
                    return { matched: [] };
                  }
                  const runningOutliving = [...context.tools.values()].filter(
                    (tool) => toolStatus(tool.status) === "running" && outlives(tool),
                  );
                  if (awaited) {
                    if (runningOutliving.length === 0) return { matched: [] };
                    for (const tool of runningOutliving) {
                      context.unawaitedToolCallIds.delete(tool.toolCallId);
                    }
                    return { matched: [...new Set(taskIds)] };
                  }
                  const held = runningOutliving.filter(
                    (tool) => !context.unawaitedToolCallIds.has(tool.toolCallId),
                  );
                  if (held.length === 0) return { matched: [] };
                  for (const tool of held) {
                    context.unawaitedToolCallIds.add(tool.toolCallId);
                  }
                  yield* rearmDeferredFinalize(context);
                  return { matched: [...new Set(taskIds)] };
                }),
              }),
          interruptTurn: Effect.fn("AcpAdapterV2.interruptTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
              return yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  yield* restore(runtimeTransitionPermit.take(1));
                  // Stop's caller times out on this call. The transition runs in its own fiber so
                  // a stalled hard teardown keeps its state and permit without holding the caller.
                  const transitionFiber = yield* Effect.gen(function* () {
                    const transition = yield* Effect.gen(function* () {
                      const interruptContext = yield* Ref.get(activeTurn);
                      if (
                        followsAgentWorkState &&
                        turnInput.requestRuntimeRestart === true &&
                        (interruptContext === null ||
                          interruptContext.providerTurnId === turnInput.providerTurnId)
                      ) {
                        // ACP cancel leaves native children alive; close confirms session-wide Stop.
                        pendingStopCloseTurn = interruptContext;
                        // Interruptible, or neither this timeout nor the caller's could end a hung close.
                        const closed = yield* restore(
                          runtime
                            .closeSession()
                            .pipe(Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS)),
                        ).pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterProtocolError({
                                driver,
                                detail:
                                  "The agent refused to close its session; background work may still run",
                                cause,
                              }),
                          ),
                        );
                        if (Option.isNone(closed)) {
                          return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                            driver,
                            providerThreadId: turnInput.providerThread.id,
                            providerTurnId: turnInput.providerTurnId,
                            timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                          });
                        }
                        yield* runtimeCallbackPermit.withPermit(
                          Effect.gen(function* () {
                            // Callbacks can settle the turn while close is awaiting confirmation.
                            const context = yield* Ref.get(activeTurn);
                            const carryover = yield* Ref.get(carryoverSubagents);
                            yield* Ref.set(stoppedRunQuarantine, true);
                            yield* requireRuntimeRestart;
                            agentWork = null;
                            agentRequests.clear();
                            nativeChildren.clear();
                            yield* quarantineStoppedRun();
                            if (context !== null) context.interrupted = true;
                            yield* cancelPendingRuntimeRequests();
                            yield* terminalizeCarryoverSubagents(carryover);
                            if (context !== null) {
                              yield* finalizeTurn(context, "interrupted");
                            }
                          }),
                        );
                        return undefined;
                      }
                      const softSteerCandidate =
                        flavor.preserveRuntimeOnSettledInterrupt === true &&
                        turnInput.requestRuntimeRestart !== true &&
                        interruptContext?.providerTurnId === turnInput.providerTurnId;
                      // Native return can precede its callback; drain responses under the permit and check wire settlement before cancel.
                      let settledSoftInterrupt = false;
                      if (softSteerCandidate && interruptContext !== null) {
                        const promptSettledUnderPermit = yield* runtimeCallbackPermit.withPermit(
                          awaitAdmittedNativeResponses.pipe(
                            Effect.andThen(
                              Effect.sync(() => interruptContext.promptSettled === true),
                            ),
                          ),
                        );
                        const wireSettled = yield* Deferred.isDone(
                          interruptContext.promptWireSettled,
                        );
                        settledSoftInterrupt = promptSettledUnderPermit || wireSettled;
                      }
                      const restartRuntime =
                        !settledSoftInterrupt &&
                        (turnInput.requestRuntimeRestart === true ||
                          flavor.restartRuntimeOnEveryInterrupt === true);
                      const hardRestart =
                        restartRuntime && flavor.terminateRuntimeProcessGroupOnInterrupt === true;
                      if (hardRestart) {
                        const teardownState = yield* Ref.get(runtimeTeardownState);
                        if (teardownState._tag === "Failed") {
                          return yield* teardownState.error;
                        }
                        if (teardownState._tag === "InProgress") {
                          yield* Effect.logInfo(
                            "ACP interrupt awaiting in-progress hard teardown",
                            {
                              driver,
                              providerTurnId: turnInput.providerTurnId,
                            },
                          );
                          yield* Deferred.await(teardownState.completed);
                          return undefined;
                        }
                      }
                      const context = interruptContext;
                      if (context?.providerTurnId !== turnInput.providerTurnId) {
                        // Contain orphan runtimes on Stop; session-wide teardown must not touch another active turn.
                        const containOrphanRuntime =
                          context === null &&
                          hardRestart &&
                          turnInput.requestRuntimeRestart === true;
                        yield* Effect.logWarning(
                          containOrphanRuntime
                            ? "ACP Stop raced a soft interrupt that cleared the turn; containing the orphan runtime"
                            : "ACP interrupt raced transport teardown or a prior Stop; treating as already interrupted",
                          {
                            driver,
                            requestedProviderTurnId: turnInput.providerTurnId,
                            activeProviderTurnId: context?.providerTurnId ?? null,
                            hardRestart,
                            requestRuntimeRestart: turnInput.requestRuntimeRestart === true,
                            teardownState: (yield* Ref.get(runtimeTeardownState))._tag,
                          },
                        );
                        if (containOrphanRuntime) {
                          const teardownBarrier = yield* Deferred.make<
                            void,
                            ProviderAdapter.ProviderAdapterProtocolError
                          >();
                          yield* runtimeCallbackPermit.withPermit(
                            Effect.gen(function* () {
                              yield* awaitAdmittedNativeResponses;
                              const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                              yield* quarantineNativeTransportAtGeneration(stoppedGeneration);
                              yield* Ref.set(runtimeTeardownState, {
                                _tag: "InProgress",
                                completed: teardownBarrier,
                              });
                              yield* advanceRuntimeCallbackGeneration;
                            }),
                          );
                          const orphanCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                          yield* quarantineStoppedRun();
                          yield* cancelPendingRuntimeRequests();
                          yield* terminalizeCarryoverSubagents(orphanCarryover);
                          if (runtime.terminateProcessGroup === undefined) {
                            const error = new ProviderAdapter.ProviderAdapterProtocolError({
                              driver,
                              detail:
                                "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                            });
                            yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                            yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                            return yield* error;
                          }
                          const teardownExit = yield* runtime.terminateProcessGroup.pipe(
                            Effect.exit,
                          );
                          if (Exit.isFailure(teardownExit)) {
                            const error = new ProviderAdapter.ProviderAdapterProtocolError({
                              driver,
                              detail:
                                "ACP orphan runtime process-group teardown failed; the session is poisoned",
                              payload: Cause.squash(teardownExit.cause),
                            });
                            yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                            yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                            return yield* error;
                          }
                          yield* requireRuntimeRestart;
                          yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                          yield* Deferred.succeed(teardownBarrier, undefined).pipe(Effect.ignore);
                        }
                        return undefined;
                      }
                      const teardownBarrier = hardRestart
                        ? yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>()
                        : null;
                      if (teardownBarrier !== null) {
                        yield* runtimeCallbackPermit.withPermit(
                          Effect.gen(function* () {
                            yield* awaitAdmittedNativeResponses;
                            const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                            yield* quarantineNativeTransportAtGeneration(stoppedGeneration);
                            yield* Ref.set(runtimeTeardownState, {
                              _tag: "InProgress",
                              completed: teardownBarrier,
                            });
                            yield* advanceRuntimeCallbackGeneration;
                          }),
                        );
                      }
                      return {
                        context,
                        restartRuntime,
                        hardRestart,
                        teardownBarrier,
                        settledSoftInterrupt,
                      };
                    }).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          pendingStopCloseTurn = null;
                        }),
                      ),
                    );
                    if (transition === undefined) return;
                    const {
                      context,
                      restartRuntime,
                      hardRestart,
                      teardownBarrier,
                      settledSoftInterrupt,
                    } = transition;
                    const poisonTeardown = Effect.fnUntraced(function* (
                      detail: string,
                      payload?: unknown,
                    ) {
                      const error = new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail,
                        ...(payload === undefined ? {} : { payload }),
                      });
                      yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                      yield* Deferred.fail(teardownBarrier!, error).pipe(Effect.ignore);
                      return error;
                    });
                    const runTransition = Effect.gen(function* () {
                      context.interrupted = true;
                      if (hardRestart || turnInput.requestRuntimeRestart === true) {
                        yield* quarantineStoppedRun();
                      }
                      // A settled soft interrupt keeps background subagents, and with them their MCP calls.
                      yield* cancelPendingRuntimeRequests({ stopMcpCalls: !settledSoftInterrupt });
                      // Finalize before killing so projection catches up and concurrent interrupts see activeTurn cleared.
                      if (
                        (hardRestart || context.promptSettled || settledSoftInterrupt) &&
                        !context.finalized
                      ) {
                        yield* finalizeTurn(context, "interrupted");
                      }
                      if (hardRestart) {
                        if (runtime.terminateProcessGroup === undefined) {
                          return yield* poisonTeardown(
                            "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                          ).pipe(Effect.flatMap(Effect.fail));
                        }
                        const teardownExit = yield* runtime.terminateProcessGroup!.pipe(
                          Effect.exit,
                        );
                        if (Exit.isFailure(teardownExit)) {
                          return yield* poisonTeardown(
                            "ACP runtime process-group teardown failed; the session is poisoned",
                            Cause.squash(teardownExit.cause),
                          ).pipe(Effect.flatMap(Effect.fail));
                        }
                        yield* requireRuntimeRestart;
                        yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                        yield* Deferred.succeed(teardownBarrier!, undefined).pipe(Effect.ignore);
                      } else {
                        // Settled soft interrupts have no prompt to cancel; cancel could kill background subagents.
                        if (!settledSoftInterrupt && (yield* promptStillRunsAfterHold(context))) {
                          yield* runtime.cancel;
                        }
                        if (restartRuntime && flavor.restartRuntimeAfterInterrupt === true) {
                          yield* requireRuntimeRestart;
                        }
                      }
                      const stopped = yield* Deferred.await(context.completed).pipe(
                        Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS),
                      );
                      // The turn stays open: the agent may still be working, and the user
                      // decides whether to Force stop it.
                      if (Option.isNone(stopped)) {
                        return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId: turnInput.providerTurnId,
                          timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                        });
                      }
                    });
                    if (!hardRestart) {
                      return yield* restore(runTransition);
                    }
                    return yield* runTransition.pipe(
                      Effect.catchCause((cause) =>
                        Effect.gen(function* () {
                          const state = yield* Ref.get(runtimeTeardownState);
                          if (state._tag === "InProgress") {
                            yield* poisonTeardown(
                              "ACP hard teardown failed unexpectedly; the session is poisoned",
                              Cause.squash(cause),
                            );
                          }
                          return yield* Effect.failCause(cause);
                        }),
                      ),
                    );
                  }).pipe(
                    Effect.ensuring(runtimeTransitionPermit.release(1)),
                    Effect.forkIn(sessionScope, { startImmediately: true, uninterruptible: true }),
                  );
                  return yield* restore(Fiber.join(transitionFiber)).pipe(
                    Effect.onInterrupt(() =>
                      Fiber.interrupt(transitionFiber).pipe(Effect.forkDetach, Effect.asVoid),
                    ),
                  );
                }),
              );
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterInterruptTimeoutError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterInterruptError({
                        driver,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          respondToRuntimeRequest: (requestInput) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                yield* restore(runtimeTransitionPermit.take(1));
                return yield* Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  const generation = yield* Ref.get(runtimeCallbackGeneration);
                  const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                    String(requestInput.requestId),
                  );
                  if (pending === undefined || pending.generation !== generation) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `No pending ACP runtime request ${requestInput.requestId}`,
                    });
                  }
                  const settled =
                    pending.type === "user_input"
                      ? yield* Deferred.succeed(pending.answers, requestInput.answers ?? null)
                      : requestInput.decision === undefined
                        ? yield* new ProviderAdapter.ProviderAdapterProtocolError({
                            driver,
                            detail: `ACP approval request ${requestInput.requestId} requires a decision`,
                          })
                        : yield* Deferred.succeed(pending.decision, requestInput.decision);
                  if (!settled) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `ACP runtime request ${requestInput.requestId} was already resolved`,
                    });
                  }
                  yield* awaitNativeResponseAcknowledgements([
                    [pending.transportRequestId, pending.nativeResponseAcknowledgement],
                  ]);
                  yield* Deferred.await(pending.nativeResponseAcknowledgement);
                }).pipe(Effect.ensuring(runtimeTransitionPermit.release(1)));
              }),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver,
                    requestId: requestInput.requestId,
                    cause,
                  }),
              ),
            ),
          readThreadSnapshot: Effect.fn("AcpAdapterV2.readThreadSnapshot")(
            function* (snapshotInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  useProviderThreadIdentity(snapshotInput.providerThread);
                  yield* restartRuntimeAfterTeardownIfRequired(
                    snapshotInput.providerThread.appThreadId,
                  ).pipe(Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))));
                  const sessionId = yield* nativeThreadId(driver, snapshotInput.providerThread);
                  if ((yield* Ref.get(activeSessionId)) !== sessionId) {
                    if (!capabilities.threads.canReadThreadSnapshot) {
                      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail: "ACP driver does not support session/load snapshots",
                      });
                    }
                    yield* Ref.set(snapshot, emptySnapshotState());
                    const mcpContext = yield* readMcpContext(
                      snapshotInput.providerThread.appThreadId,
                    );
                    prepareTerminalEnvironment(mcpContext, sessionId);
                    yield* Ref.set(loadingSessionId, sessionId);
                    const activated = yield* runtime
                      .loadSession(sessionId, acpMcpActivation(mcpContext))
                      .pipe(Effect.onError(() => Ref.set(loadingSessionId, null)));
                    rememberTerminalEnvironment(
                      activated.sessionId,
                      yield* readMcpContext(snapshotInput.providerThread.appThreadId),
                    );
                    yield* Ref.set(activeSessionId, activated.sessionId);
                    yield* Ref.set(loadingSessionId, null);
                    yield* setActiveSessionSetup(activated);
                    yield* Ref.set(activeSelection, null);
                    yield* Ref.set(activeInteractionMode, null);
                  }
                  const state = yield* Ref.get(snapshot);
                  const messages = state.order.flatMap((key) => {
                    const message = state.messages.get(key);
                    return message === undefined ||
                      (message.text.trim().length === 0 && message.attachments.length === 0)
                      ? []
                      : [message];
                  });
                  const now = yield* DateTime.now;
                  return {
                    providerThread: {
                      ...snapshotInput.providerThread,
                      providerSessionId: input.providerSessionId,
                      status: "idle" as const,
                      updatedAt: now,
                    },
                    // Imports read only the transcript; turns reach orchestration as events.
                    messages,
                    reasoningMessageIds: [...state.reasoningIds],
                    runtimeRequests: [],
                    providerPayload: { protocol: ACP_PROTOCOL, sessionId },
                  };
                }),
              );
            },
            (effect, snapshotInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver,
                      providerThreadId: snapshotInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: (rollbackInput) =>
            runtimeTransitionPermit
              .withPermit(
                Effect.gen(function* () {
                  const currentTurn = yield* Ref.get(activeTurn);
                  if (currentTurn !== null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `Cannot roll back ACP provider thread ${rollbackInput.providerThread.id} while turn ${currentTurn.providerTurnId} is active`,
                    });
                  }
                  yield* awaitRuntimeTeardown();
                  itemIdentityVersion = 2;
                  prepareTerminalEnvironment(
                    yield* readMcpContext(rollbackInput.providerThread.appThreadId),
                  );
                  const replacement = yield* startReplacementAcpRuntime(
                    rollbackInput.providerThread.appThreadId,
                    (candidate) =>
                      commitReplacementSession(rollbackInput.providerThread.appThreadId, candidate),
                  ).pipe(Effect.retry({ times: 1 }));
                  const now = yield* DateTime.now;
                  return {
                    providerThread: {
                      ...rollbackInput.providerThread,
                      nativeThreadRef: {
                        driver,
                        nativeId: replacement.sessionId,
                        strength: "strong" as const,
                      },
                      nativeConversationHeadRef: null,
                      nativeMetadata: {
                        ...rollbackInput.providerThread.nativeMetadata,
                        itemIdentityVersion: 2 as const,
                      },
                      status: "idle" as const,
                      updatedAt: now,
                    },
                    messages: [],
                    runtimeRequests: [],
                  };
                }),
              )
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          forkThread: Effect.fn("AcpAdapterV2.forkThread")(
            function* (forkInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  useProviderThreadIdentity(forkInput.sourceProviderThread);
                  yield* restartRuntimeAfterTeardownIfRequired(
                    forkInput.sourceProviderThread.appThreadId,
                  ).pipe(Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))));
                  if (!capabilities.threads.canForkThread) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP driver did not negotiate session/fork",
                    });
                  }
                  const forkMeta = forkFromTurnMetaFor({
                    driver,
                    flavor,
                    canForkFromTurn: capabilities.threads.canForkFromTurn,
                    forkInput,
                  });
                  if (forkMeta === null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP session/fork can only fork the current session head",
                    });
                  }
                  const sourceSessionId = yield* nativeThreadId(
                    driver,
                    forkInput.sourceProviderThread,
                  );
                  const mcpContext = yield* readMcpContext(forkInput.targetThreadId);
                  prepareTerminalEnvironment(mcpContext);
                  const forked = yield* runtime.forkSession(
                    sourceSessionId,
                    acpMcpActivation(mcpContext),
                    forkMeta,
                  );
                  rememberTerminalEnvironment(
                    forked.sessionId,
                    yield* readMcpContext(forkInput.targetThreadId),
                  );
                  yield* Ref.set(activeSessionId, forked.sessionId);
                  yield* setActiveSessionSetup(forked);
                  yield* Ref.set(activeSelection, null);
                  yield* Ref.set(activeInteractionMode, null);
                  itemIdentityVersion = 2;
                  const now = yield* DateTime.now;
                  const providerThread = makeProviderThread({
                    driver,
                    providerInstanceId: options.instanceId,
                    idAllocator,
                    appThreadId: forkInput.targetThreadId,
                    providerSessionId: input.providerSessionId,
                    nativeThreadId: forked.sessionId,
                    itemIdentityVersion: 2,
                    ...(forkInput.ownerNodeId === undefined
                      ? {}
                      : { ownerNodeId: forkInput.ownerNodeId }),
                    forkedFrom: {
                      providerThreadId: forkInput.sourceProviderThread.id,
                      ...(forkInput.providerTurnId === undefined
                        ? {}
                        : { providerTurnId: forkInput.providerTurnId }),
                    },
                    now,
                  });
                  yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                    new Map(current).set(forked.sessionId, providerThread),
                  );
                  return providerThread;
                }),
              );
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };
        return sessionRuntime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                ...(flavor.requiresSignIn?.(cause) === true ? { requiresSignIn: true } : {}),
                cause,
              }),
          ),
        ),
    ),
  });
});
