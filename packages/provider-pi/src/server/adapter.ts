import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import {
  ProviderSetupError,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderInstanceId,
  type OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts";
import { PiSettings } from "../settings.ts";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { parsePiCompactCommand, type PiCompactCommand } from "./commands.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  findReportedPiModel,
  makePiRpcConnection,
  resolvePiModelSlug,
  piRecordField as recordField,
  piRecordString as recordString,
  type PiRpcError,
  type PiRpcRecord,
} from "./rpc.ts";
import {
  buildPiRpcLaunch,
  materializePiT3McpExtension,
  resolvePiLaunchArgs,
} from "./mcpInjection.ts";
import {
  PI_T3_SERVICE_TIER_COMMAND,
  PI_T3_LEAN_SYSTEM_CONTEXT_PREFIX,
  PI_T3_SYSTEM_CONTEXT_COMMAND,
} from "./mcpExtensionSource.ts";
import { PI_STANDARD_SERVICE_TIER } from "./modelCapabilities.ts";
import {
  PI_PROVIDER,
  PiProviderCapabilitiesV2,
  providerRef,
  protocolError,
  nonNegativeInteger,
  PI_REQUEST_TIMEOUT_MS,
  PI_SESSION_TIMEOUT_MS,
  MAX_EXTENSION_STATUSES,
} from "./adapter/protocol.ts";
import { piFailureMessage, piFailureReason, makeTurnFailure } from "./adapter/failure.ts";
import {
  type ActivePiTurn,
  type PiMessageTokenUsage,
  type PiThreadState,
  type PiWake,
  type PiPromptSend,
  isLiveSessionOf,
  type PiSessionState,
  type PiPromptQueue,
  type PiModelState,
} from "./adapter/state.ts";
import { makeTurnItems } from "./adapter/turnItems.ts";
import { makeExtensionRequests } from "./adapter/extensionRequests.ts";
import { makeSessionHistory, decodeSessionLine } from "./adapter/sessionHistory.ts";
import { makeSessionEvents } from "./adapter/sessionEvents.ts";

export { PI_PROVIDER } from "./adapter/protocol.ts";

const PI_DRIVER_KIND = PI_PROVIDER;
const DEFAULT_PI_SETTINGS = Schema.decodeSync(PiSettings)({});

// Inherit Pi's configured defaultProvider/defaultModel without calling set_model.
const PI_INHERIT_MODEL_SLUG = "default";

export interface PiAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: PiSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

const PI_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const makePiAdapterV2 = Effect.fn("makePiAdapterV2")(function* (
  options: PiAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const { continuationRequests } = options;

  const startupFailure = (model: string, reason: string, cause: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation: "session",
      detail: piFailureMessage("startup", model, piFailureReason(cause) ?? reason),
      cause,
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: PI_PROVIDER,
    getCapabilities: Effect.fn("PiAdapter.getCapabilities")(function () {
      return Effect.succeed(PiProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("PiAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("PiAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const openSessionFailure = (reason: string, cause: unknown) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: PI_PROVIDER,
          providerSessionId: input.providerSessionId,
          cause: startupFailure(input.modelSelection.model, reason, cause),
        });
      const mcpSession = yield* mcpSessions.read(input.threadId);
      // Always inject the permission hook, including sessions with no MCP credentials.
      const extensionPath = yield* materializePiT3McpExtension(
        host.paths.providerStatusCacheDir,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.mapError((cause) =>
          openSessionFailure("Pi's extension could not be prepared.", cause),
        ),
      );
      const resolvedLaunchArgs = resolvePiLaunchArgs(options.settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* openSessionFailure(
          "Pi launch arguments are invalid.",
          protocolError(resolvedLaunchArgs.message),
        );
      }
      // A workspace handoff restarts Pi in a new cwd, but the session header still names the old one.
      const sessionHeaderNamesCwd = Effect.fnUntraced(function* (sessionFile: string) {
        const header = yield* fileSystem.stream(sessionFile).pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        if (header === undefined) return true;
        const sessionCwd = recordString(Option.getOrUndefined(decodeSessionLine(header)), "cwd");
        if (sessionCwd === undefined || sessionCwd === cwd) return true;
        const realCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
        return sessionCwd === realCwd;
      });
      // Spawning on a session from another cwd would skip the handoff fork in registerThread.
      const initialSessionPath =
        input.initialNativeThreadId !== undefined &&
        (yield* sessionHeaderNamesCwd(input.initialNativeThreadId))
          ? input.initialNativeThreadId
          : undefined;
      const startConnection = Effect.fnUntraced(function* (sessionPath?: string) {
        const connectionScope = yield* Scope.fork(scope, "sequential");
        return yield* Effect.gen(function* () {
          const launch = buildPiRpcLaunch({
            launchArgs: resolvedLaunchArgs.args,
            // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
            environment: { ...options.environment, T3CODE_THREAD_ID: input.threadId },
            mcpSession,
            extensionPath,
            sessionPath,
            runtimeMode: input.runtimePolicy.runtimeMode,
          });
          const scopedLaunch = yield* agentScope.wrap({
            command: options.settings.binaryPath || "pi",
            args: launch.args,
            name: "pi",
            threadId: input.threadId,
            env: launch.env,
          });
          // Finalizers run in reverse order: reap detached work after terminating Pi.
          const scopeUnit = scopedLaunch.unit;
          const stopScope =
            scopeUnit === undefined
              ? Effect.void
              : yield* Effect.cached(agentScope.stop(scopeUnit));
          yield* Effect.addFinalizer(() => stopScope);
          const connection = yield* makePiRpcConnection({
            command: scopedLaunch.command,
            args: scopedLaunch.args,
            cwd,
            env: launch.env,
          });
          // Its tools carry T3CODE_THREAD_ID, so port discovery must scan while Pi runs.
          const trackAgent = host.trackAgent;
          if (trackAgent !== undefined) {
            yield* Effect.acquireRelease(Effect.sync(trackAgent), (release) =>
              Effect.sync(release),
            );
          }
          // Detached children can keep stdout open after Pi exits.
          if (scopeUnit !== undefined) {
            yield* connection.exited.pipe(
              Effect.matchEffect({ onFailure: () => stopScope, onSuccess: () => stopScope }),
              Effect.forkIn(connectionScope),
            );
          }
          return { connection, scope: connectionScope };
        }).pipe(
          Effect.provideService(Scope.Scope, connectionScope),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(connectionScope, exit) : Effect.void,
          ),
        );
      });
      let started = yield* startConnection(initialSessionPath).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) => openSessionFailure("Pi could not launch.", cause)),
      );
      const initialActivationDone = yield* Deferred.make<void>();
      let initialRequestStarted = false;
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      // Pi can settle immediately after dialog response; serialize so terminal cannot overtake request resolution.
      const sessionEventPermit = yield* Semaphore.make(1);
      const session: PiSessionState = {
        connection: started.connection,
        initialActivationPending: initialSessionPath !== undefined,
        sessionEntity: {
          id: input.providerSessionId,
          driver: PI_PROVIDER,
          providerInstanceId: options.instanceId,
          status: "ready",
          cwd,
          model: input.modelSelection.model,
          capabilities: PiProviderCapabilitiesV2,
          extensionStatuses: [],
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        threadState: null,
        registrationInProgress: false,
        stopRequested: false,
        unsolicitedActivityDetected: false,
        runtimeRetired: false,
        pendingWake: null,
        extensionStatusReset: null,
        rollbackBarrier: null,
        closed: false,
      };
      const promptQueue: PiPromptQueue = {
        pendingPromptResponsesDrained: null,
        pendingPromptResponses: [],
        pendingCompactResponses: [],
        nativeCompacting: false,
        heldPrompts: [],
        rejectedHeldCount: 0,
        releasedPromptTurnId: null,
      };
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          session.closed = true;
          session.sessionEntity = { ...session.sessionEntity, extensionStatuses: [] };
          session.pendingWake = null;
          if (promptQueue.pendingPromptResponsesDrained !== null)
            yield* Deferred.fail(
              promptQueue.pendingPromptResponsesDrained,
              protocolError("Pi session closed while awaiting prompt acknowledgment"),
            );
          if (session.extensionStatusReset !== null)
            yield* Deferred.fail(
              session.extensionStatusReset.ready,
              protocolError("Pi session closed during status reset"),
            );
          if (session.rollbackBarrier !== null)
            yield* Deferred.fail(
              session.rollbackBarrier,
              protocolError("Pi session closed during rollback"),
            );
        }),
      );
      const modelState: PiModelState = {
        appliedModel: null,
        appliedThinking: null,
        appliedSessionName: null,
        baselineModel: null,
        baselineThinking: null,
        contextWindow: null,
        discoveredModels: null,
      };
      // Pi reloads extensions (resetting the tier) on paths the adapter cannot see, so a chosen tier
      // is resent every turn; Standard sends a clear only when an earlier tier may still be set.
      let serviceTierMayBeSet = false;
      // The T3 extension keeps this text across reloads in the same Pi process.
      let appliedSystemContext: string | undefined = "";
      // App context (such as a Bot's soul and memory) already sent, per native thread, by entry key.
      const sentAppContext = new Map<string, Map<string, string>>();
      const withAppContext = (
        state: PiThreadState,
        message: string,
        appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
      ) => {
        const unsent = ProviderAdapter.unseenAppContextEntries(
          appContext?.filter((entry) => entry.system !== true),
          sentAppContext.get(state.providerThread.id),
          message.trimStart().startsWith("/"),
        );
        if (unsent.length === 0) return message;
        sentAppContext.set(
          state.providerThread.id,
          new Map(
            ProviderAdapter.mergeAppContextMap(sentAppContext.get(state.providerThread.id), unsent),
          ),
        );
        return `${unsent.map(ProviderAdapter.formatAppContextEntry).join("\n\n")}\n\n${message}`;
      };
      // Pi has no unset commands; capture initial defaults so Pi default can replay them.
      const modelInUse = (selectedModel: string) =>
        selectedModel === PI_INHERIT_MODEL_SLUG && modelState.baselineModel !== null
          ? `${modelState.baselineModel.provider}/${modelState.baselineModel.modelId}`
          : selectedModel;
      const turnFailure = makeTurnFailure({ modelInUse });
      const modelContextWindows = new Map<string, number>();
      let nextPromptId = 0;

      const sendPrompt = Effect.fnUntraced(function* (prompt: PiPromptSend) {
        if (promptQueue.nativeCompacting) {
          promptQueue.heldPrompts.push(prompt);
          return;
        }
        const id = `t3-prompt-${nextPromptId++}`;
        yield* session.connection.send({ ...prompt.record, id });
        promptQueue.pendingPromptResponsesDrained ??= yield* Deferred.make<
          void,
          ProviderAdapter.ProviderAdapterProtocolError
        >();
        promptQueue.pendingPromptResponses.push({ ...prompt, id });
      });

      const compactRpcRecord = (command: PiCompactCommand): PiRpcRecord =>
        command.customInstructions === undefined
          ? { type: "compact" }
          : { type: "compact", customInstructions: command.customInstructions };

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const turnItems = makeTurnItems({
        session,
        scope,
        instanceId: options.instanceId,
        idAllocator,
        emit,
      });
      const {
        baseItemFields,
        itemOrdinal,
        emitSteerStatus,
        completeOpenStreamItems,
        emitCompaction,
        emitProviderRetry,
        emitSystemNotice,
        piAsyncRuns,
        outOfTurnExtensionErrors,
      } = turnItems;

      const updateProviderSession =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          status: OrchestrationV2ProviderSession["status"],
          lastError: string | null = session.sessionEntity.lastError,
        ) {
          const updatedAt = yield* DateTime.now;
          session.sessionEntity = {
            ...session.sessionEntity,
            status,
            lastError,
            updatedAt,
            ...(status === "stopped" ||
            session.runtimeRetired ||
            session.unsolicitedActivityDetected
              ? { extensionStatuses: [] }
              : {}),
          };
          yield* emit({
            type: "provider_session.updated",
            driver: PI_PROVIDER,
            providerSession: session.sessionEntity,
          });
        });

      const reportStartupPhase = Effect.fn("PiAdapterV2.reportStartupPhase")(function* (
        phase: string | undefined,
      ) {
        if (session.sessionEntity.startupPhase === phase) return;
        const { startupPhase: _reported, ...current } = session.sessionEntity;
        session.sessionEntity = {
          ...current,
          ...(phase === undefined ? {} : { startupPhase: phase }),
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: PI_PROVIDER,
          providerSession: session.sessionEntity,
        });
      });
      const reportingResume = <A, E, R>(resume: Effect.Effect<A, E, R>) =>
        reportStartupPhase("resume").pipe(
          Effect.andThen(resume),
          Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))),
        );

      const updateProviderThread =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          state: PiThreadState,
          patch: Partial<OrchestrationV2ProviderThread>,
          retainedNativeTurnIds?: ReadonlyArray<string>,
        ) {
          const updatedAt = yield* DateTime.now;
          state.providerThread = { ...state.providerThread, ...patch, updatedAt };
          yield* emit({
            type: "provider_thread.updated",
            driver: PI_PROVIDER,
            providerThread: state.providerThread,
            ...(retainedNativeTurnIds === undefined ? {} : { retainedNativeTurnIds }),
          });
        });

      const extensionRequests = makeExtensionRequests({
        session,
        scope,
        input,
        idAllocator,
        emit,
        sessionEventPermit,
        emitSystemNotice,
        itemOrdinal,
        updateAsyncSubagents: turnItems.updateAsyncSubagents,
      });
      const { cancelPendingPrompts, respondToRuntimeRequest } = extensionRequests;

      const request = Effect.fnUntraced(function* (
        record: PiRpcRecord,
        timeoutMs = PI_REQUEST_TIMEOUT_MS,
      ) {
        if (!session.initialActivationPending || initialRequestStarted)
          return yield* session.connection.request(record, timeoutMs);
        initialRequestStarted = true;
        return yield* session.connection.request(record, timeoutMs).pipe(
          Effect.catchTags({
            PiRpcError: Effect.fn("PiAdapter.recoverSpawnSession")(function* (error: PiRpcError) {
              if (
                session.closed ||
                session.stopRequested ||
                session.unsolicitedActivityDetected ||
                (error.operation !== "read" && error.operation !== "write")
              )
                return yield* error;
              // Pi can exit on an unusable --session before RPC starts.
              // Finish failing its queue before retiring the readers.
              yield* Queue.fail(session.connection.events, error);
              yield* Scope.close(started.scope, Exit.void);
              yield* sessionEventPermit.withPermits(1)(cancelPendingPrompts(yield* DateTime.now));
              started = yield* startConnection().pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              );
              session.connection = started.connection;
              if (session.closed || session.stopRequested) {
                yield* session.connection.terminate;
                return yield* error;
              }
              return yield* session.connection.request(record, timeoutMs);
            }),
          }),
          Effect.ensuring(
            Effect.gen(function* () {
              session.initialActivationPending = false;
              yield* Deferred.succeed(initialActivationDone, undefined);
            }),
          ),
        );
      });

      // Pi counts uncached input, cache reads and cache writes separately; input includes all three.
      const piMessageTokenUsage = (usage: unknown): PiMessageTokenUsage => {
        const uncachedInputTokens = nonNegativeInteger(usage, "input");
        const cachedInputTokens = nonNegativeInteger(usage, "cacheRead");
        const outputTokens = nonNegativeInteger(usage, "output");
        return {
          ...(uncachedInputTokens === undefined
            ? {}
            : {
                inputTokens:
                  uncachedInputTokens +
                  (cachedInputTokens ?? 0) +
                  (nonNegativeInteger(usage, "cacheWrite") ?? 0),
              }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
        };
      };

      const rememberModelContextWindow = (model: unknown): number | null => {
        const provider = recordString(model, "provider");
        const id = recordString(model, "id");
        const capacity = nonNegativeInteger(model, "contextWindow");
        if (provider !== undefined && id !== undefined && capacity !== undefined && capacity > 0) {
          modelContextWindows.set(`${provider}/${id}`, capacity);
          return capacity;
        }
        return null;
      };

      const lifecycleRequest = Effect.fn("PiAdapter.lifecycleRequest")(
        function* (record: PiRpcRecord) {
          if (session.extensionStatusReset !== null)
            return yield* protocolError("A Pi session lifecycle request is already pending");
          const reset = {
            previous: session.sessionEntity.extensionStatuses ?? [],
            touched: new Set<string>(),
            ready: yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>(),
          };
          session.extensionStatusReset = reset;
          return yield* Effect.gen(function* () {
            // RPC responses bypass the pump. Reset after all earlier native notifications.
            if (
              !(yield* Queue.offer(session.connection.events, {
                type: "t3.extension_status_reset",
                reset,
              }))
            )
              return yield* protocolError("Pi transport closed during status reset");
            yield* Deferred.await(reset.ready);
            const result = yield* request(record, PI_SESSION_TIMEOUT_MS);
            if (recordField(result, "cancelled") === true) {
              yield* sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (session.closed || session.stopRequested) return;
                  const current = session.sessionEntity.extensionStatuses ?? [];
                  // A veto keeps the old session. Preserve updates and clears from its lifecycle hooks.
                  const restored = reset.previous.flatMap((status) => {
                    if (!reset.touched.has(status.key)) return [status];
                    const updated = current.find((candidate) => candidate.key === status.key);
                    return updated === undefined ? [] : [updated];
                  });
                  restored.push(
                    ...current.filter(
                      (status) => !reset.previous.some((previous) => previous.key === status.key),
                    ),
                  );
                  const statuses = restored.slice(0, MAX_EXTENSION_STATUSES);
                  if (
                    statuses.length === current.length &&
                    statuses.every(
                      (status, index) =>
                        status.key === current[index]?.key && status.text === current[index]?.text,
                    )
                  )
                    return;
                  session.sessionEntity = { ...session.sessionEntity, extensionStatuses: statuses };
                  yield* updateProviderSession(session.sessionEntity.status);
                }),
              );
            }
            return result;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (session.extensionStatusReset === reset) session.extensionStatusReset = null;
              }),
            ),
          );
        },
        (effect, record) =>
          effect.pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Pi session lifecycle request failed", {
                providerSessionId: input.providerSessionId,
                operation: record["type"],
                errorTag: error._tag,
              }),
            ),
            // A failed lifecycle RPC can leave Pi's previous native session disposed.
            Effect.tapError((error) =>
              error._tag === "PiRpcError" || error._tag === "PiRpcTimeoutError"
                ? session.connection.terminate
                : Effect.void,
            ),
            Effect.onInterrupt(() => session.connection.terminate),
          ),
      );

      const tokenUsageFromStats = (
        stats: unknown,
        fallbackUsedTokens: number | null,
        messageUsage: PiMessageTokenUsage | undefined,
        updatedAt: DateTime.Utc,
      ): OrchestrationV2ProviderTurnTokenUsage | undefined => {
        const contextUsage = recordField(stats, "contextUsage");
        const maxTokens = nonNegativeInteger(contextUsage, "contextWindow");
        const usedTokens =
          nonNegativeInteger(contextUsage, "tokens") ?? fallbackUsedTokens ?? undefined;
        if (usedTokens === undefined || maxTokens === undefined || maxTokens === 0)
          return undefined;
        // Stats `tokens` are whole-session totals; the breakdown comes from the turn's last message.
        return { usedTokens, maxTokens, ...messageUsage, updatedAt: DateTime.formatIso(updatedAt) };
      };

      const readTokenUsage = (turn: ActivePiTurn, updatedAt: DateTime.Utc) =>
        request({ type: "get_session_stats" }, 2_000).pipe(
          Effect.map((stats) =>
            tokenUsageFromStats(
              stats,
              turn.latestCompactionAfterTokens,
              turn.lastMessageUsage,
              updatedAt,
            ),
          ),
          Effect.orElseSucceed(() => undefined),
        );

      /**
       * Pi attaches the current message's cumulative usage to every streaming update (0.84.2+).
       */
      const reportLiveUsage =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (turn: ActivePiTurn, usage: unknown) {
          const usedTokens = nonNegativeInteger(usage, "totalTokens");
          if (usedTokens !== undefined && usedTokens > 0) {
            turn.lastMessageUsage = piMessageTokenUsage(usage);
          }
          if (
            usedTokens === undefined ||
            usedTokens === 0 ||
            usedTokens === turn.lastLiveUsedTokens ||
            modelState.contextWindow === null ||
            modelState.contextWindow === 0
          ) {
            return;
          }
          turn.lastLiveUsedTokens = usedTokens;
          const updatedAt = yield* DateTime.now;
          yield* emit({
            type: "provider_turn.updated",
            driver: PI_PROVIDER,
            threadId: turn.turnInput.threadId,
            providerTurn: {
              ...turn.providerTurn,
              tokenUsage: {
                usedTokens,
                maxTokens: modelState.contextWindow,
                ...turn.lastMessageUsage,
                updatedAt: DateTime.formatIso(updatedAt),
              },
            },
          });
        });

      // Abort leaves queued steers and follow-ups for Pi's next prompt, and Pi before 0.86 starts them
      // as soon as abort lands, so Stop clears them first. Pi before 0.84.4 rejects clear_queue.
      const clearNativeQueue = Effect.fnUntraced(function* (turn: ActivePiTurn) {
        const cleared = yield* request({ type: "clear_queue" }, 2_000).pipe(
          Effect.map((data) =>
            ["steering", "followUp"].flatMap((key) => {
              const texts = recordField(data, key);
              return Array.isArray(texts)
                ? texts.filter((text): text is string => typeof text === "string")
                : [];
            }),
          ),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        );
        if (cleared.length === 0) return;
        yield* sessionEventPermit.withPermits(1)(
          session.threadState?.activeTurn === turn
            ? emitSystemNotice(
                turn,
                `queue-cleared:${turn.providerTurn.id}`,
                [
                  `Stop cleared ${cleared.length} queued ${cleared.length === 1 ? "message" : "messages"} Pi had not read:`,
                  // Image-only messages come back as empty text.
                  ...cleared.filter((text) => text.length > 0),
                ]
                  .join("\n\n")
                  .slice(0, 2_000),
              )
            : Effect.void,
        );
      });

      const discoverModels = Effect.fnUntraced(function* () {
        const modelsData = yield* request({ type: "get_available_models" }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const models = recordField(modelsData, "models");
        if (Array.isArray(models)) {
          for (const model of models) rememberModelContextWindow(model);
          modelState.discoveredModels = models;
        }
      });
      const stopPendingWake = Effect.fnUntraced(function* (wake: PiWake) {
        if (session.pendingWake !== wake || session.threadState !== wake.state || session.closed)
          return;
        session.pendingWake = null;
        session.stopRequested = true;
        yield* cancelPendingPrompts(yield* DateTime.now);
        yield* session.connection.terminate;
      });
      const {
        registerThread,
        captureTurnTreeRefs,
        adoptLiveSessionFile,
        readThreadSnapshot,
        rollbackThread,
        forkThread,
      } = makeSessionHistory({
        session,
        modelState,
        cwd,
        input,
        instanceId: options.instanceId,
        settings: options.settings,
        environment: options.environment,
        resolvedLaunchArgs,
        initialSessionPath,
        fileSystem,
        path,
        spawner,
        idAllocator,
        sessionEventPermit,
        request,
        lifecycleRequest,
        reportingResume,
        stopPendingWake,
        sessionHeaderNamesCwd,
        emit,
        updateProviderThread,
        discoverModels,
        rememberModelContextWindow,
      });

      const finalizeTurn = Effect.fnUntraced(function* (state: PiThreadState, readUsage = true) {
        const turn = state.activeTurn;
        if (turn === null) return;
        state.activeTurn = null;
        const interrupted = turn.interrupted || turn.nativeAborted;
        const completedAt = yield* DateTime.now;
        yield* completeOpenStreamItems(turn);
        if (turn.activeCompaction !== null) {
          const status = interrupted ? "cancelled" : turn.failure === null ? "completed" : "failed";
          yield* emitCompaction(turn, turn.activeCompaction, status);
          turn.activeCompaction = null;
        }
        if (turn.activeProviderRetry !== null) {
          if (interrupted) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "interrupted", completedAt);
            turn.activeProviderRetry = null;
          } else if (turn.failure === null) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "completed", completedAt);
            turn.activeProviderRetry = null;
          }
        }
        yield* cancelPendingPrompts(completedAt);
        // Stop clears Pi's queue, so an unread steer was dropped; otherwise Pi read it before settling.
        for (const messageId of turn.unreadSteers.splice(0)) {
          yield* emitSteerStatus(turn, messageId, interrupted ? "cancelled" : "completed");
        }
        const treeRefs =
          turn.stopTreeRefs !== undefined ? turn.stopTreeRefs : yield* captureTurnTreeRefs();
        const tokenUsage = readUsage ? yield* readTokenUsage(turn, completedAt) : undefined;
        const failure = interrupted ? null : (turn.rejectedPromptFailure ?? turn.failure);
        yield* emit({
          type: "provider_turn.updated",
          driver: PI_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: {
            ...turn.providerTurn,
            ...(treeRefs === null || treeRefs.nativeTurnRef === undefined
              ? {}
              : { nativeTurnRef: treeRefs.nativeTurnRef }),
            ...(state.providerThread.nativeThreadRef === null
              ? {}
              : { nativeThreadRef: state.providerThread.nativeThreadRef }),
            status: interrupted ? "interrupted" : failure !== null ? "failed" : "completed",
            completedAt,
            ...(tokenUsage === undefined ? {} : { tokenUsage }),
            ...(turn.reportedModel === undefined ? {} : { model: turn.reportedModel }),
          },
        });
        yield* updateProviderThread(
          state,
          {
            status: "idle",
            ...(treeRefs === null
              ? {}
              : {
                  nativeConversationHeadRef:
                    treeRefs.leafId === null ? null : providerRef(treeRefs.leafId),
                }),
          },
          treeRefs?.retainedNativeTurnIds,
        );
        yield* updateProviderSession(
          failure !== null ? "error" : "ready",
          failure?.message ?? null,
        );
        if (failure !== null) {
          const failureItemId = `terminal-failure:${turn.providerTurn.id}`;
          if (turn.activeProviderRetry !== null) {
            yield* emitProviderRetry(
              turn,
              { ...turn.activeProviderRetry, failure },
              "failed",
              completedAt,
            );
          } else {
            yield* emit({
              type: "turn_item.updated",
              driver: PI_PROVIDER,
              turnItem: {
                ...baseItemFields(turn, failureItemId, completedAt, completedAt),
                status: "failed",
                title: null,
                completedAt,
                type: "error",
                failure,
              },
            });
          }
          yield* emit({
            type: "turn.terminal",
            driver: PI_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            failureItemOrdinal: itemOrdinal(turn, failureItemId),
            status: "failed",
            failure,
            ...(!session.closed && [...piAsyncRuns.values()].some((run) => run.turn === turn)
              ? { childTurnsContinue: true }
              : {}),
            ...(turn.activeProviderRetry === null
              ? {}
              : {
                  retry: turn.activeProviderRetry.retry,
                  retryStartedAt: turn.activeProviderRetry.startedAt,
                }),
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: PI_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            status: interrupted ? "interrupted" : "completed",
            failure: null,
            threadDisposition: "reusable",
          });
        }
      });

      const { handleSessionEvent, eventPump } = makeSessionEvents({
        session,
        promptQueue,
        input,
        scope,
        continuationRequests,
        events,
        initialActivationDone,
        sessionEventPermit,
        request,
        updateProviderSession,
        stopPendingWake,
        adoptLiveSessionFile,
        turnItems,
        extensionRequests,
        sendPrompt,
        reportLiveUsage,
        finalizeTurn,
        modelInUse,
        turnFailure,
      });
      yield* eventPump;

      // Re-attaching the live session file rebuilds Pi's runtime, which re-reads models.json.
      const reloadModelCatalog = Effect.fnUntraced(function* (state: unknown) {
        if (session.pendingWake !== null) return false;
        const sessionFile = recordString(state, "sessionFile");
        if (sessionFile === undefined) return false;
        const result = yield* lifecycleRequest({
          type: "switch_session",
          sessionPath: sessionFile,
        });
        if (recordField(result, "cancelled") === true) return false;
        // The rebuilt runtime restores the session's own model, thinking level and extension state.
        modelState.appliedModel = null;
        modelState.appliedThinking = null;
        serviceTierMayBeSet = true;
        modelState.discoveredModels = null;
        yield* discoverModels();
        return true;
      });

      const applySelection = Effect.fnUntraced(function* (modelSelection: ModelSelection) {
        const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
        // pi.setModel and /preset can change the model without an RPC event.
        // Confirm cached selections against Pi before skipping them.
        const modelCached =
          modelSelection.model !== PI_INHERIT_MODEL_SLUG &&
          modelSelection.model === modelState.appliedModel;
        let modelDrifted = false;
        let state: unknown;
        if (modelCached || (thinking !== undefined && thinking === modelState.appliedThinking)) {
          state = yield* request({ type: "get_state" });
          const stateModel = recordField(state, "model");
          const piModel = `${recordString(stateModel, "provider")}/${recordString(stateModel, "id")}`;
          modelDrifted = modelCached && piModel !== modelState.appliedModel;
          modelState.appliedThinking = recordString(state, "thinkingLevel") ?? null;
        }
        if (modelSelection.model === PI_INHERIT_MODEL_SLUG) {
          if (modelState.appliedModel !== null && modelState.baselineModel !== null) {
            const restoredModel = yield* request({
              type: "set_model",
              ...modelState.baselineModel,
            });
            modelState.appliedThinking = null;
            modelState.contextWindow = rememberModelContextWindow(restoredModel);
            modelState.appliedModel = null;
            const updatedAt = yield* DateTime.now;
            session.sessionEntity = {
              ...session.sessionEntity,
              model: PI_INHERIT_MODEL_SLUG,
              updatedAt,
            };
            yield* emit({
              type: "provider_session.updated",
              driver: PI_PROVIDER,
              providerSession: session.sessionEntity,
            });
          }
          if (
            thinking === undefined &&
            modelState.baselineThinking !== null &&
            modelState.appliedThinking !== modelState.baselineThinking
          ) {
            yield* request({ type: "set_thinking_level", level: modelState.baselineThinking });
            modelState.appliedThinking = modelState.baselineThinking;
          }
        } else if (modelDrifted || modelSelection.model !== modelState.appliedModel) {
          // Extensions and models.json edits can add providers after the first discovery.
          if (
            findReportedPiModel(modelSelection.model, modelState.discoveredModels) === undefined
          ) {
            yield* discoverModels();
          }
          const setModel = Effect.fnUntraced(function* () {
            const parsed = resolvePiModelSlug(modelSelection.model, modelState.discoveredModels);
            if (parsed === null) {
              return yield* protocolError("Pi model IDs must use provider/model format.");
            }
            return yield* request({
              type: "set_model",
              provider: parsed.provider,
              modelId: parsed.modelId,
            });
          });
          const selectedModel = yield* setModel().pipe(
            Effect.catchTags({
              PiRpcError: Effect.fnUntraced(function* (error) {
                // Only the exact local catalog error can be fixed by reattaching.
                const detail = typeof error.cause === "string" ? error.cause : error.detail;
                if (
                  error.operation !== "set_model" ||
                  (detail !== `Model not found: ${modelSelection.model}` &&
                    detail !== "Model not found") ||
                  session.pendingWake !== null
                ) {
                  return yield* error;
                }
                state ??= yield* request({ type: "get_state" });
                if (!(yield* reloadModelCatalog(state))) return yield* error;
                return yield* setModel();
              }),
            }),
          );
          // Pi resets thinking to the target model's configured default on set_model.
          modelState.appliedThinking = null;
          modelState.contextWindow = rememberModelContextWindow(selectedModel);
          modelState.appliedModel = modelSelection.model;
          const updatedAt = yield* DateTime.now;
          session.sessionEntity = {
            ...session.sessionEntity,
            model: modelSelection.model,
            updatedAt,
          };
          yield* emit({
            type: "provider_session.updated",
            driver: PI_PROVIDER,
            providerSession: session.sessionEntity,
          });
        }
        if (
          thinking !== undefined &&
          thinking !== modelState.appliedThinking &&
          PI_THINKING_LEVELS.has(thinking)
        ) {
          yield* request({ type: "set_thinking_level", level: thinking });
          modelState.appliedThinking = thinking;
        }
        const requestedTier = getModelSelectionStringOptionValue(modelSelection, "serviceTier");
        const serviceTier =
          requestedTier === undefined || requestedTier === PI_STANDARD_SERVICE_TIER
            ? null
            : requestedTier;
        if (serviceTier !== null || serviceTierMayBeSet) {
          serviceTierMayBeSet = true;
          const result = yield* request({
            type: "prompt",
            message: `/${PI_T3_SERVICE_TIER_COMMAND} ${serviceTier ?? ""}`.trimEnd(),
          });
          // Pi before 0.99 acknowledges a handled extension command without a disposition.
          const disposition = recordString(result, "disposition");
          if (disposition !== undefined && disposition !== "handled") {
            return yield* protocolError("T3 Code's Pi extension did not apply the service tier");
          }
          serviceTierMayBeSet = serviceTier !== null;
        }
      });

      const applySystemContext = Effect.fnUntraced(function* (
        appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
      ) {
        const systemEntries = (appContext ?? []).filter((entry) => entry.system === true);
        const joined = systemEntries.map((entry) => entry.text).join("\n\n");
        const residentTools = systemEntries.find(
          (entry) => entry.lean === true && entry.residentTools !== undefined,
        )?.residentTools;
        const text =
          joined !== "" && systemEntries.some((entry) => entry.lean === true)
            ? `${PI_T3_LEAN_SYSTEM_CONTEXT_PREFIX}${
                residentTools === undefined ? "" : `[t3-resident ${residentTools.join(",")}]\n`
              }${joined}`
            : joined;
        if (text === appliedSystemContext) return;
        // A lost response leaves the extension's state unknown until the next acknowledged write.
        appliedSystemContext = undefined;
        const result = yield* request({
          type: "prompt",
          message:
            `/${PI_T3_SYSTEM_CONTEXT_COMMAND} ${Buffer.from(text, "utf8").toString("base64")}`.trimEnd(),
        });
        const disposition = recordString(result, "disposition");
        if (disposition !== undefined && disposition !== "handled") {
          return yield* protocolError(
            "T3 Code's Pi extension did not apply its standing instructions",
          );
        }
        appliedSystemContext = text;
      });

      const resolvePromptPayload = Effect.fnUntraced(function* (
        text: string,
        attachments: ReadonlyArray<ChatAttachment>,
      ) {
        const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
        const message = yield* providerMessageTextWithAttachmentPaths({
          text,
          attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        for (const attachment of attachments) {
          const path = host.resolveAttachmentPath(attachment);
          if (path === null) continue;
          if (attachment.mimeType.startsWith("image/")) {
            const bytes = yield* fileSystem.readFile(path);
            images.push({
              type: "image",
              data: Buffer.from(bytes).toString("base64"),
              mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
            });
          }
        }
        return { message, images };
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: PI_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return session.sessionEntity;
        },
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        // An async pi-subagents run dies with the Pi process, so the session stays loaded for it.
        hasPendingBackgroundWork: Effect.sync(
          () => session.pendingWake !== null || piAsyncRuns.size > 0,
        ),
        hasPendingBackgroundWorkForThread: (providerThread, probe) =>
          Effect.sync(
            () =>
              (session.pendingWake !== null &&
                session.pendingWake.state.providerThread.id === providerThread.id) ||
              (probe?.includeSubagents === true &&
                [...piAsyncRuns.values()].some(
                  (run) => run.turn.turnInput.providerThread.id === providerThread.id,
                )),
          ),
        getModelContextWindow: (selection) => {
          if (selection.instanceId !== options.instanceId) return undefined;
          const slug =
            selection.model === PI_INHERIT_MODEL_SLUG
              ? modelState.baselineModel === null
                ? undefined
                : `${modelState.baselineModel.provider}/${modelState.baselineModel.modelId}`
              : selection.model;
          return slug === undefined ? undefined : modelContextWindows.get(slug);
        },
        ensureThread: (threadInput) =>
          registerThread(threadInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: PI_PROVIDER,
                  threadId: threadInput.threadId,
                  cause: startupFailure(
                    modelInUse(threadInput.modelSelection.model),
                    "Pi could not attach the conversation.",
                    cause,
                  ),
                }),
            ),
          ),
        resumeThread: (threadInput) =>
          registerThread({
            threadId:
              threadInput.threadId ?? threadInput.providerThread.appThreadId ?? input.threadId,
            modelSelection: threadInput.modelSelection ?? input.modelSelection,
            runtimePolicy: threadInput.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: threadInput.providerThread,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: PI_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause: startupFailure(
                    modelInUse((threadInput.modelSelection ?? input.modelSelection).model),
                    "Pi could not resume the conversation.",
                    cause,
                  ),
                }),
            ),
          ),
        compactThread: (turnInput) =>
          runtime.startTurn({
            ...turnInput,
            message: { ...turnInput.message, text: "/compact" },
          }),
        startTurn: Effect.fn("PiAdapter.startTurn")(
          function* (turnInput) {
            if (session.registrationInProgress)
              return yield* protocolError("Cannot start a Pi turn during registration");
            if (session.rollbackBarrier !== null)
              return yield* protocolError("Cannot start a Pi turn during rollback");
            const state = session.threadState;
            if (state === null) {
              return yield* protocolError("Pi session has no registered thread");
            }
            while (true) {
              if (state.activeTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: PI_PROVIDER,
                  detail: `Pi provider thread ${turnInput.providerThread.id} already has an active turn`,
                  reason: "previous_turn_active",
                });
              }
              if (session.closed || session.stopRequested)
                return yield* protocolError("Cannot start a Pi turn after session closure");
              if (promptQueue.pendingPromptResponsesDrained === null) break;
              yield* Deferred.await(promptQueue.pendingPromptResponsesDrained);
            }
            if (!isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)) {
              return yield* protocolError("Pi turn requested for a different native session");
            }
            // Fork adoption uses the orchestrator-allocated row; preserve that identity in later updates.
            const continuation =
              turnInput.message.createdBy === "agent" &&
              turnInput.message.creationSource === "provider";
            if (!continuation) {
              yield* applySelection(turnInput.modelSelection);
              yield* applySystemContext(turnInput.appContext);
            }
            if (turnInput.appThread.title !== modelState.appliedSessionName) {
              yield* request({
                type: "set_session_name",
                name: turnInput.appThread.title,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => (modelState.appliedSessionName = turnInput.appThread.title)),
                ),
                Effect.ignore,
              );
            }
            // Resolve attachments before turn installation so failures cannot strand activeTurn.
            // Inject instructions through before_agent_start; wrapping user text breaks slash-command expansion.
            const compactCommand = continuation
              ? null
              : parsePiCompactCommand(turnInput.message.text);
            const payload =
              !continuation && compactCommand === null
                ? yield* resolvePromptPayload(turnInput.message.text, turnInput.message.attachments)
                : null;
            const startedAt = yield* DateTime.now;
            const syntheticNativeTurnId = `${state.providerThread.id}:attempt:${turnInput.attemptId}`;
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: idAllocator.derive.providerTurn({
                driver: PI_PROVIDER,
                nativeTurnId: syntheticNativeTurnId,
              }),
              providerThreadId: turnInput.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: providerRef(syntheticNativeTurnId, "weak"),
              ...(state.providerThread.nativeThreadRef === null
                ? {}
                : { nativeThreadRef: state.providerThread.nativeThreadRef }),
              ordinal: turnInput.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            };
            const activeTurn: ActivePiTurn = {
              turnInput,
              providerTurn,
              startedAt,
              itemOrdinals: new Map(),
              nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
              messageOrdinal: 0,
              streamItems: new Map(),
              toolArgs: new Map(),
              toolStartedAt: new Map(),
              commandOutputBytes: new Map(),
              interrupted: false,
              nativeAborted: false,
              sawAgentActivity: false,
              sawModelOutput: false,
              adoptedWake: false,
              promptMayBeCommandOnly:
                compactCommand !== null || (payload?.message.trimStart().startsWith("/") ?? false),
              latestCompactionAfterTokens: null,
              lastLiveUsedTokens: null,
              lastMessageUsage: undefined,
              settleProbeGeneration: 0,
              settleWhenIdle: false,
              compactionCancelled: false,
              manualCompactInFlight: compactCommand !== null,
              activeCompaction: null,
              activeProviderRetry: null,
              failure: null,
              rejectedPromptFailure: null,
              unreadSteers: [],
            };
            // Lock only install/send/start events; correlated setup must leave the pump free for dialogs.
            while (true) {
              const pendingAck = yield* Effect.gen(function* () {
                if (
                  session.threadState !== state ||
                  session.registrationInProgress ||
                  state.activeTurn !== null ||
                  session.closed ||
                  session.stopRequested ||
                  session.rollbackBarrier !== null ||
                  !isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)
                ) {
                  return yield* protocolError("Pi turn ownership changed before it could start");
                }
                if (promptQueue.pendingPromptResponsesDrained !== null)
                  return promptQueue.pendingPromptResponsesDrained;
                const wake = session.pendingWake?.state === state ? session.pendingWake : null;
                if (wake !== null && wake.state.providerThread.appThreadId !== turnInput.threadId) {
                  return yield* protocolError("Pi native wake belongs to a different app thread");
                }
                session.pendingWake = null;
                state.providerThread = {
                  ...turnInput.providerThread,
                  nativeThreadRef: state.providerThread.nativeThreadRef,
                };
                state.activeTurn = activeTurn;
                activeTurn.adoptedWake = wake !== null && !continuation;
                if (compactCommand !== null) {
                  yield* session.connection.send(compactRpcRecord(compactCommand));
                  promptQueue.pendingCompactResponses.push({
                    providerTurnId: providerTurn.id,
                    kind: "turn_start",
                  });
                } else if (payload !== null) {
                  yield* sendPrompt({
                    providerTurnId: providerTurn.id,
                    kind: "turn_start",
                    record: {
                      type: "prompt",
                      message: withAppContext(state, payload.message, turnInput.appContext),
                      streamingBehavior: "steer",
                      ...(payload.images.length === 0 ? {} : { images: payload.images }),
                    },
                  });
                }
                yield* emit({
                  type: "provider_turn.updated",
                  driver: PI_PROVIDER,
                  threadId: turnInput.threadId,
                  providerTurn,
                });
                yield* updateProviderThread(state, {
                  status: "active",
                  firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
                  lastRunOrdinal: turnInput.runOrdinal,
                });
                yield* updateProviderSession("running", null);
                if (wake !== null) {
                  for (const event of wake.events) {
                    if (!continuation && event["type"] === "agent_settled") {
                      activeTurn.nativeAborted = event["aborted"] === true;
                      activeTurn.settleWhenIdle = true;
                      continue;
                    }
                    yield* handleSessionEvent(event);
                  }
                } else if (continuation) {
                  yield* finalizeTurn(state);
                }
                if (outOfTurnExtensionErrors.length > 0) {
                  yield* Queue.offer(session.connection.events, {
                    type: "t3.flush_extension_errors",
                  });
                }
                return null;
              }).pipe(
                sessionEventPermit.withPermits(1),
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (state.activeTurn === activeTurn) state.activeTurn = null;
                  }),
                ),
              );
              if (pendingAck === null) break;
              // The native event pump needs the permit to consume the actual ACK.
              yield* Deferred.await(pendingAck);
            }
            // Pi acks `prompt` only after slash-command expansion completes,
            // and extension commands may block on user dialogs indefinitely.
            // Correlated responses therefore return later through the event pump.
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: PI_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause: startupFailure(
                      modelInUse(turnInput.modelSelection.model),
                      "Pi could not prepare the turn.",
                      cause,
                    ),
                  }),
              ),
            ),
        ),
        steerTurn: Effect.fn("PiAdapter.steerTurn")(
          function* (steerInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
            const turn = session.threadState?.activeTurn ?? null;
            if (turn === null || turn.providerTurn.id !== steerInput.providerTurnId) {
              return yield* protocolError(`Pi turn ${steerInput.providerTurnId} is not active`);
            }
            const compactCommand = parsePiCompactCommand(steerInput.message.text);
            const payload =
              compactCommand === null
                ? yield* resolvePromptPayload(
                    steerInput.message.text,
                    steerInput.message.attachments,
                  )
                : null;
            // prompt with steer atomically queues or starts; fire-and-forget under the permit avoids dialog deadlocks.
            // /compact uses its RPC, which aborts the agent first.
            yield* sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (session.threadState?.activeTurn !== turn) {
                  return yield* protocolError(`Pi turn ${steerInput.providerTurnId} is not active`);
                }
                if (compactCommand !== null) {
                  turn.manualCompactInFlight = true;
                  yield* session.connection.send(compactRpcRecord(compactCommand));
                  promptQueue.pendingCompactResponses.push({
                    providerTurnId: turn.providerTurn.id,
                    kind: "steer",
                  });
                } else if (payload !== null && session.threadState !== null) {
                  yield* sendPrompt({
                    providerTurnId: turn.providerTurn.id,
                    kind: "steer",
                    messageId: steerInput.message.messageId,
                    record: {
                      type: "prompt",
                      message: withAppContext(
                        session.threadState,
                        payload.message,
                        steerInput.appContext,
                      ),
                      streamingBehavior: "steer",
                      ...(payload.images.length === 0 ? {} : { images: payload.images }),
                    },
                  });
                }
                turn.settleProbeGeneration += 1;
              }),
            );
          },
          (effect, steerInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: PI_PROVIDER,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("PiAdapter.interruptTurn")(
          function* (interruptInput) {
            const turn = session.threadState?.activeTurn ?? null;
            if (turn === null && interruptInput.requestRuntimeRestart === true) {
              if (session.pendingWake !== null)
                yield* sessionEventPermit.withPermits(1)(stopPendingWake(session.pendingWake));
              return;
            }
            if (turn === null || turn.providerTurn.id !== interruptInput.providerTurnId) {
              return yield* protocolError(`Pi turn ${interruptInput.providerTurnId} is not active`);
            }
            turn.interrupted = true;
            if (
              interruptInput.requestRuntimeRestart === true ||
              turn.settleWhenIdle ||
              turn.activeCompaction !== null ||
              turn.manualCompactInFlight ||
              promptQueue.nativeCompacting
            ) {
              // Generic abort misses manual compaction; terminate so Stop covers /compact and recovery.
              session.stopRequested = true;
              if (interruptInput.requestRuntimeRestart === true && !turn.settleWhenIdle) {
                yield* clearNativeQueue(turn);
                yield* request({ type: "abort" }, 2_000).pipe(Effect.ignore);
              }
              // Capture session identity and rollback refs while Pi can still answer; serialize with settlement.
              yield* sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  const state = session.threadState;
                  if (state?.activeTurn === turn) {
                    // Probes answered before Stop may carry a session file the extension already left.
                    turn.settleProbeGeneration += 1;
                    const liveState = yield* request({ type: "get_state" }, 2_000).pipe(
                      Effect.orElseSucceed(() => undefined),
                    );
                    adoptLiveSessionFile(state, liveState);
                    if (turn.stopTreeRefs === undefined) {
                      turn.stopTreeRefs = yield* captureTurnTreeRefs(2_000);
                    }
                  }
                  yield* session.connection.terminate;
                }),
              );
              return;
            }
            yield* clearNativeQueue(turn);
            yield* request({ type: "abort" }).pipe(
              Effect.tapError(() => Effect.sync(() => (turn.interrupted = false))),
            );
          },
          (effect, interruptInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: PI_PROVIDER,
                    providerThreadId: interruptInput.providerThread.id,
                    providerTurnId: interruptInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest,
        readThreadSnapshot,
        rollbackThread,
        forkThread,
      };
      return runtime;
    }),
  });
});

export type PiAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const PiAdapterV2Driver: ProviderAdapterDriver<PiSettings, PiAdapterV2DriverEnv> = {
  driverKind: PI_DRIVER_KIND,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => DEFAULT_PI_SETTINGS,
  create: Effect.fn("PiAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<PiSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      return yield* makePiAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        continuationRequests,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: PI_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create Pi adapter.",
              cause,
            }),
        ),
      ),
  ),
};
