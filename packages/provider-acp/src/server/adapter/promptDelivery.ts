import {
  type ChatAttachment,
  type OrchestrationV2ProviderFailure,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { type AcpToolCallState } from "../runtimeModel.ts";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import {
  t3AcpPromptWithInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  type AcpAppContextEntry,
  formatAcpAppContextEntry,
  unsentAcpAppContext,
  mergeAcpAppContext,
  sendPromptWhenIdle,
  addAcpUsage,
  type PromptOutcomeCheck,
} from "./promptSupport.ts";
import { mcpToolExposureMode } from "./sessionMcp.ts";
import { type PendingRuntimeRequest } from "./sessionRequests.ts";
import { type ActiveAcpTurn } from "./sessionState.ts";
import { toolStatus } from "./toolProjection.ts";
import { type AcpAdapterV2Flavor, type AcpAdapterV2Options } from "./types.ts";
import { type makeTurnSettlement } from "./turnSettlement.ts";

export function makePromptDelivery(deps: {
  readonly options: AcpAdapterV2Options;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly sessionScope: Scope.Scope;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly pendingStopCloseTurn: ActiveAcpTurn | null;
  readonly followsAgentWorkState: boolean;
  readonly defersFinalizeForBackgroundWork: boolean;
  readonly agentRequests: Set<object>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly promptInstructionStates: Ref.Ref<Map<string, T3AcpInstructionState>>;
  readonly promptRuntimeInstructions: Ref.Ref<Map<string, string>>;
  readonly deliveredAppContext: Ref.Ref<Map<string, ReadonlyMap<string, string>>>;
  readonly compactionMarkers: Ref.Ref<Map<string, symbol>>;
  readonly markSessionCompacted: (
    sessionId: string,
    compactionId?: string | undefined,
  ) => Effect.Effect<void>;
  readonly runtimeCallbackGeneration: Ref.Ref<number>;
  readonly runtimeTransitionPermit: Semaphore.Semaphore;
  readonly pendingRuntimeRequests: Ref.Ref<Map<string, PendingRuntimeRequest>>;
  readonly runRuntimeCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly requireRuntimeRestart: Effect.Effect<void>;
  readonly promptInactivityTimeoutMillis: number | undefined;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly reportProviderRetry: (notice: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) => Effect.Effect<void>;
  readonly closeTextStreams: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly hasDeferredBackgroundWork: (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => boolean;
  readonly idleReportedSubagents: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly hasSurvivingBackgroundWork: (context: ActiveAcpTurn) => boolean;
  readonly finishRegisteredBackgroundTool: (mutation: {
    readonly taskId: string;
    readonly status: "completed" | "failed";
    readonly output?: string;
  }) => Effect.Effect<void>;
  readonly stopReasonFailure: (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    error: EffectAcpSchema.PromptResponse["error"],
  ) => OrchestrationV2ProviderFailure | undefined;
  readonly steersWithPrompt: boolean;
  readonly terminalizeOpenForegroundTools: (
    context: ActiveAcpTurn,
    status?: "failed" | "completed" | undefined,
    options?: { readonly unstartedOnly?: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly finalizeTurn: ReturnType<typeof makeTurnSettlement>["finalizeTurn"];
  readonly schedulePostSettleHoldExpiry: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly watchPromptInactivity: (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
    checkPromptOutcome: PromptOutcomeCheck | undefined,
  ) => Effect.Effect<void>;
  readonly promptAttachmentBlocks: (
    messageText: string,
    attachments: ReadonlyArray<ChatAttachment>,
  ) => Effect.Effect<
    ReadonlyArray<EffectAcpSchema.ContentBlock>,
    ProviderAdapter.ProviderAdapterProtocolError
  >;
}) {
  const {
    options,
    childProcessSpawner,
    host,
    mcpSessions,
    flavor,
    driver,
    input,
    sessionScope,
    activeTurn,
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
    requireRuntimeRestart,
    promptInactivityTimeoutMillis,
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
  } = deps;

  const resolvePromptParts = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    sessionId: string,
  ) {
    const mcpSession = yield* mcpSessions.read(turnInput.threadId);
    const toolExposure = mcpToolExposureMode(flavor.deferMcpTools);
    const instructionState = {
      interactionMode: turnInput.runtimePolicy.interactionMode,
      hasT3Mcp: mcpSession !== undefined,
      hasDeviceTools: mcpSession?.capabilities?.has("device") === true,
      ...(toolExposure === undefined ? {} : { toolExposure }),
    } satisfies T3AcpInstructionState;
    const userText =
      flavor.rewriteUserText === undefined
        ? turnInput.message.text
        : yield* flavor
            .rewriteUserText(turnInput.message.text, turnInput)
            .pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            );
    const messageText = yield* providerMessageTextWithAttachmentPaths({
      text: userText,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: host.resolveAttachmentPath,
      resolveExtractedTextPath: host.resolveExtractedTextPath,
    });
    const isNativeSlashCommand = userText.trimStart().startsWith("/");
    const attachmentBlocks = yield* promptAttachmentBlocks(
      messageText,
      turnInput.message.attachments,
    );
    // Read delivery state after the awaits above, so a compaction that lands
    // while the prompt is prepared still resends the notes in this prompt.
    const previousInstructionState = (yield* Ref.get(promptInstructionStates)).get(sessionId);
    const compactionMarker = (yield* Ref.get(compactionMarkers)).get(sessionId);
    const deliveredContext = (yield* Ref.get(deliveredAppContext)).get(sessionId);
    const appContextEntries = unsentAcpAppContext(
      turnInput.appContext,
      deliveredContext,
      isNativeSlashCommand,
    );
    const text = t3AcpPromptWithInstructions({
      prompt: messageText,
      state: instructionState,
      ...(previousInstructionState === undefined || compactionMarker !== undefined
        ? {}
        : { previousState: previousInstructionState }),
    });
    const sessionSetup = yield* Ref.get(activeSessionSetup);
    const runtimeInstructions = buildRuntimeInstructions({
      agentFeedback: instructionState.hasT3Mcp ? (turnInput.agentFeedback ?? "off") : "off",
      harness: flavor.runtimeHarness ?? driver,
      model: turnInput.modelSelection.model,
      runtimePolicy: turnInput.runtimePolicy,
      pullRequestLinking:
        sessionSetup === null ||
        flavor.sessionCarriesPullRequestLinking?.(sessionSetup.initializeResult) !== true,
    });
    // The agent keeps its own history, so resend only after compaction or when the text changes.
    const sendRuntimeInstructions =
      !isNativeSlashCommand &&
      (compactionMarker !== undefined ||
        (yield* Ref.get(promptRuntimeInstructions)).get(sessionId) !== runtimeInstructions);
    const promptText = flavor.buildAttachmentPrompt ? text.trim() : text;
    const prompt: Array<EffectAcpSchema.ContentBlock> =
      promptText.length > 0 ? [{ type: "text", text: promptText }] : [];
    prompt.push(...attachmentBlocks);
    if (prompt.length === 0) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: "ACP turn requires non-empty text or attachments",
      });
    }
    if (appContextEntries.length > 0) {
      prompt.unshift(
        ...appContextEntries.map((entry) => ({
          type: "text" as const,
          text: formatAcpAppContextEntry(entry),
        })),
      );
    }
    if (sendRuntimeInstructions) {
      prompt.push({ type: "text", text: runtimeInstructions });
    }
    return {
      prompt,
      instructionState: text === messageText ? undefined : instructionState,
      runtimeInstructions: sendRuntimeInstructions ? runtimeInstructions : undefined,
      appContextEntries,
      compactionMarker,
    };
  });

  const commitAcpAppContext = Effect.fnUntraced(function* (input: {
    readonly context: ActiveAcpTurn;
    readonly entries: ReadonlyArray<AcpAppContextEntry>;
    readonly compactionMarker: symbol | undefined;
    readonly sequence: number;
  }) {
    if (input.entries.length === 0) return;
    if (
      (yield* Ref.get(compactionMarkers)).get(input.context.nativeThreadId) !==
      input.compactionMarker
    ) {
      return;
    }
    const freshEntries = input.entries.filter(
      (entry) => (input.context.appContextCommittedSequence.get(entry.key) ?? 0) < input.sequence,
    );
    if (freshEntries.length === 0) return;
    for (const entry of freshEntries) {
      input.context.appContextCommittedSequence.set(entry.key, input.sequence);
    }
    yield* Ref.update(deliveredAppContext, (current) => {
      const updated = new Map(current);
      updated.set(
        input.context.nativeThreadId,
        mergeAcpAppContext(current.get(input.context.nativeThreadId), freshEntries),
      );
      return updated;
    });
  });

  /** Follows a turn's `session/prompt`; a prompt-steer's prompt supersedes the one before. */
  const followPrompt = (
    context: ActiveAcpTurn,
    prompt: (
      superseded: () => boolean,
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
    settle: {
      readonly generation: number;
      readonly checkPromptOutcome:
        | Effect.Success<ReturnType<NonNullable<AcpAdapterV2Flavor["watchPromptOutcome"]>>>
        | undefined;
      readonly promptParts: Effect.Success<ReturnType<typeof resolvePromptParts>> | null;
      readonly appContext?:
        | {
            readonly entries: ReadonlyArray<AcpAppContextEntry>;
            readonly offered: ReadonlyMap<string, string> | undefined;
            readonly before: ReadonlyMap<string, string> | undefined;
            readonly compactionMarker: symbol | undefined;
            readonly sequence: number;
          }
        | undefined;
      readonly compactSession: AcpAdapterV2Flavor["compactSession"];
    },
  ): Effect.Effect<void> => {
    const sequence = ++context.promptSequence;
    const superseded = () => context.promptSequence !== sequence;
    const rollbackOfferedAppContext = () => {
      if (
        settle.appContext?.offered !== undefined &&
        context.appContextOffered === settle.appContext.offered
      ) {
        context.appContextOffered = settle.appContext.before;
      }
    };
    return prompt(superseded).pipe(
      // Settle the wire before the completion callback's permit so a settled-soft
      // Stop sees the native return. Capture usage only before finalize: a late
      // response must not flip a settled turn.
      Effect.tap((result) =>
        Effect.suspend(() => {
          if (flavor.reportsPerTurnPromptUsage === true && !context.finalized) {
            context.promptUsage = addAcpUsage(context.promptUsage, result.usage);
          }
          return superseded()
            ? Effect.void
            : Deferred.succeed(context.promptWireSettled, undefined).pipe(Effect.asVoid);
        }),
      ),
      Effect.tap(() => options.testHooks?.afterPromptWireSettled?.() ?? Effect.void),
      Effect.flatMap((result) =>
        runRuntimeCallbackAtGeneration(
          settle.generation,
          Effect.gen(function* () {
            // Record delivery only for this runtime: a replacement can reuse the session id.
            // Grok cancels locally, refusals discard the prompt, and errors need a retry.
            // Native compaction sends no prompt, and the compacted session needs the notes.
            if (settle.compactSession !== undefined) {
              yield* markSessionCompacted(context.nativeThreadId);
            } else if (
              result.stopReason !== "cancelled" &&
              result.stopReason !== "refusal" &&
              result.stopReason !== "error"
            ) {
              const promptParts = settle.promptParts;
              yield* Ref.update(promptInstructionStates, (current) => {
                if (promptParts?.instructionState === undefined) return current;
                const updated = new Map(current);
                updated.set(context.nativeThreadId, promptParts.instructionState);
                return updated;
              });
              yield* Ref.update(promptRuntimeInstructions, (current) => {
                if (promptParts?.runtimeInstructions === undefined) return current;
                const updated = new Map(current);
                updated.set(context.nativeThreadId, promptParts.runtimeInstructions);
                return updated;
              });
              if (
                !context.interrupted &&
                !(context.finalized && context.finalizedStatus !== "completed")
              ) {
                if (settle.appContext !== undefined) {
                  yield* commitAcpAppContext({
                    context,
                    entries: settle.appContext.entries,
                    compactionMarker: settle.appContext.compactionMarker,
                    sequence: settle.appContext.sequence,
                  });
                }
              } else {
                rollbackOfferedAppContext();
              }
              yield* Ref.update(compactionMarkers, (current) => {
                if (promptParts?.instructionState === undefined) return current;
                const observedMarker = promptParts.compactionMarker;
                if (
                  observedMarker === undefined ||
                  current.get(context.nativeThreadId) !== observedMarker
                )
                  return current;
                const updated = new Map(current);
                updated.delete(context.nativeThreadId);
                return updated;
              });
            } else {
              rollbackOfferedAppContext();
            }
            if (context.finalized || deps.followsAgentWorkState || superseded()) return;
            // ACP v2 reports a failed prompt through its idle stop reason, not an RPC error.
            const outcome =
              settle.checkPromptOutcome === undefined ||
              context.interrupted ||
              result.stopReason === "error" ||
              result.stopReason === "cancelled"
                ? undefined
                : yield* settle.checkPromptOutcome(result);
            const hiddenFailure = outcome === "completed" ? undefined : outcome;
            const resumeWith = hiddenFailure?.resumeWith;
            if (
              hiddenFailure !== undefined &&
              resumeWith !== undefined &&
              steersWithPrompt &&
              !context.outcomeResumed
            ) {
              context.outcomeResumed = true;
              yield* reportProviderRetry({
                sessionId: context.nativeThreadId,
                failure: hiddenFailure.failure,
              });
              yield* steerWithPrompt({
                threadId: context.input.threadId,
                runId: context.input.runId,
                providerThread: context.input.providerThread,
                providerTurnId: context.providerTurnId,
                message: { ...context.input.message, text: resumeWith, attachments: [] },
              }).pipe(
                Effect.catchCause(() =>
                  runRuntimeCallbackAtGeneration(
                    settle.generation,
                    Effect.gen(function* () {
                      if (context.finalized || context.interrupted) return;
                      yield* requireRuntimeRestart;
                      yield* terminalizeOpenForegroundTools(context, "failed");
                      yield* finalizeTurn(context, "failed", hiddenFailure.failure, {
                        childTurnsContinue: hasSurvivingBackgroundWork(context),
                        threadDisposition: hiddenFailure.threadDisposition,
                      });
                    }),
                  ),
                ),
                Effect.forkIn(sessionScope),
              );
              return;
            }
            if (hiddenFailure !== undefined) {
              yield* requireRuntimeRestart;
            }
            const failure =
              hiddenFailure?.failure ??
              (context.interrupted
                ? undefined
                : stopReasonFailure(result.stopReason, result.error));
            const status =
              failure !== undefined
                ? "failed"
                : result.stopReason === "cancelled"
                  ? context.interrupted
                    ? "interrupted"
                    : "cancelled"
                  : "completed";
            if (deps.defersFinalizeForBackgroundWork && !context.interrupted) {
              context.promptSettled = true;
              context.promptSettledStatus = status;
              for (const [taskId, completion] of context.backgroundCommands) {
                if (completion === null) continue;
                yield* finishRegisteredBackgroundTool({ taskId, ...completion });
              }
            }
            if (failure !== undefined) {
              yield* terminalizeOpenForegroundTools(context, "failed");
              // Unlike an RPC failure, the agent survives an idle error, so its
              // background tools and subagents keep reporting to this run.
              yield* finalizeTurn(context, "failed", failure, {
                childTurnsContinue: hasSurvivingBackgroundWork(context),
                ...(hiddenFailure === undefined
                  ? {}
                  : { threadDisposition: hiddenFailure.threadDisposition }),
              });
              return;
            }
            yield* idleReportedSubagents(context);
            if (context.finalized) return;
            const deferredBackgroundWork =
              deps.defersFinalizeForBackgroundWork &&
              !context.interrupted &&
              hasDeferredBackgroundWork(context);
            const pendingReply =
              deps.defersFinalizeForBackgroundWork &&
              status === "completed" &&
              !context.interrupted &&
              flavor.hasPendingReply !== undefined
                ? yield* flavor.hasPendingReply(context.nativeThreadId)
                : false;
            if (context.finalized) return;
            if (
              deferredBackgroundWork &&
              flavor.releaseTurnOnDetachedBackgroundWork === true &&
              steersWithPrompt &&
              status === "completed" &&
              !pendingReply &&
              agentRequests.size === 0 &&
              (yield* Ref.get(pendingRuntimeRequests)).size === 0 &&
              context.awaitingBackgroundHydration.size === 0 &&
              context.pendingInjectedReport.size === 0 &&
              [...context.tools.values()].every(
                (tool) =>
                  toolStatus(tool.status) !== "running" ||
                  flavor.toolOutlivesPrompt?.(tool) === true,
              )
            ) {
              for (const tool of context.tools.values()) {
                if (
                  toolStatus(tool.status) === "running" &&
                  flavor.toolOutlivesPrompt?.(tool) === true
                ) {
                  context.unawaitedToolCallIds.add(tool.toolCallId);
                }
              }
              const hasSurvivingBackground =
                hasSurvivingBackgroundWork(context) || context.unawaitedToolCallIds.size > 0;
              yield* Effect.logInfo("acp.turn.released_early_for_detached_background_work").pipe(
                Effect.annotateLogs({
                  driver,
                  nativeThreadId: context.nativeThreadId,
                  providerTurnId: context.providerTurnId,
                  childTurnsContinue: hasSurvivingBackground,
                  unawaitedToolCalls: context.unawaitedToolCallIds.size,
                }),
              );
              yield* finalizeTurn(context, "completed", undefined, {
                childTurnsContinue: hasSurvivingBackground,
              });
              return;
            }
            if (deferredBackgroundWork || pendingReply) {
              yield* closeTextStreams(context);
              yield* schedulePostSettleHoldExpiry(context);
              if (pendingReply) {
                context.replyOpen = true;
                yield* deps.scheduleDeferredFinalize(context);
              }
              yield* options.testHooks?.afterPromptSettledWithBackgroundWork?.() ?? Effect.void;
              return;
            }
            yield* finalizeTurn(context, status);
          }),
        ).pipe(
          Effect.andThen(() => options.testHooks?.afterPromptCallback?.() ?? Effect.void),
          Effect.asVoid,
        ),
      ),
      Effect.catchCause((cause) =>
        runRuntimeCallbackAtGeneration(
          settle.generation,
          Effect.gen(function* () {
            rollbackOfferedAppContext();
            if (context.finalized || superseded()) return;
            const error = Cause.findError(cause);
            // Native close rejects prompts cancelled before insertion with -32800.
            const interrupted =
              context.interrupted ||
              (deps.pendingStopCloseTurn === context &&
                Result.isSuccess(error) &&
                error.success._tag === "AcpRequestError" &&
                error.success.code === -32800);
            const failure = Cause.squash(cause);
            // A resumed prompt stands in for an outcome failure, which always restarts.
            if (
              !interrupted &&
              (context.outcomeResumed || flavor.restartRuntimeAfterPromptError?.(failure) === true)
            ) {
              yield* requireRuntimeRestart;
            }
            // An agent that answered with an error may still finish tools it started,
            // never pending ones; any other failure means its process or pipe is gone.
            const agentAnswered =
              Result.isSuccess(error) && error.success._tag === "AcpRequestError";
            if (!interrupted) {
              yield* terminalizeOpenForegroundTools(context, "failed", {
                unstartedOnly: agentAnswered,
              });
            }
            yield* finalizeTurn(
              context,
              interrupted ? "interrupted" : "failed",
              flavor.promptFailure?.(failure) ??
                makeProviderFailure({
                  cause: failure,
                  class: "provider_error",
                }),
            ).pipe(
              Effect.andThen(
                Effect.logWarning("orchestration-v2.acp-prompt-failed", {
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: context.input.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  cause,
                }),
              ),
            );
          }),
        ).pipe(Effect.asVoid),
      ),
    );
  };

  const steerWithPrompt = Effect.fn("AcpAdapterV2.steerWithPrompt")(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) {
    const isNativeSlashCommand = turnInput.message.text.trimStart().startsWith("/");
    const text = yield* providerMessageTextWithAttachmentPaths({
      text: turnInput.message.text,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: host.resolveAttachmentPath,
      resolveExtractedTextPath: host.resolveExtractedTextPath,
    });
    const attachmentBlocks = yield* promptAttachmentBlocks(text, turnInput.message.attachments);
    const [dispatched, context] = yield* runtimeTransitionPermit.withPermit(
      Effect.gen(function* () {
        const context = yield* Ref.get(activeTurn);
        if (
          context === null ||
          context.finalized ||
          context.interrupted ||
          context.providerTurnId !== turnInput.providerTurnId
        ) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
          });
        }
        const generation = yield* Ref.get(runtimeCallbackGeneration);
        const checkPromptOutcome =
          flavor.watchPromptOutcome === undefined
            ? undefined
            : yield* flavor.watchPromptOutcome(context.nativeThreadId);
        const dispatched = yield* Deferred.make<void, never>();
        const steered = yield* runRuntimeCallbackAtGeneration(
          generation,
          Effect.gen(function* () {
            if (context.finalized || context.interrupted) return false;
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
            const appContextBefore = context.appContextOffered;
            const appContextOffered =
              appContextEntries.length === 0
                ? undefined
                : mergeAcpAppContext(seenAppContext, appContextEntries);
            const steerAppContext =
              appContextOffered === undefined
                ? undefined
                : {
                    entries: appContextEntries,
                    offered: appContextOffered,
                    before: appContextBefore,
                    compactionMarker,
                    sequence: ++context.appContextSequence,
                  };
            if (appContextOffered !== undefined) {
              context.appContextOffered = appContextOffered;
            }
            const steerPrompt: Array<EffectAcpSchema.ContentBlock> = [
              ...appContextEntries.map((entry) => ({
                type: "text" as const,
                text: formatAcpAppContextEntry(entry),
              })),
              { type: "text", text },
              ...attachmentBlocks,
            ];
            // The steer prompt carries the turn on, also past a prompt that already settled.
            const released = context.foregroundIdle;
            context.foregroundIdle = yield* Deferred.make<void>();
            if (yield* Deferred.isDone(context.promptWireSettled)) {
              context.promptWireSettled = yield* Deferred.make<void, never>();
            }
            context.promptSettled = false;
            context.promptSettledStatus = null;
            context.backgroundFinalizeGeneration += 1;
            context.promptSentAt = yield* Clock.currentTimeMillis;
            context.lastProgressAt = context.promptSentAt;
            const watchdog = context.inactivityWatchdog;
            context.inactivityWatchdog = undefined;
            if (watchdog !== undefined) {
              yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
            }
            if (promptInactivityTimeoutMillis !== undefined) {
              context.inactivityWatchdog = yield* watchPromptInactivity(
                context,
                generation,
                promptInactivityTimeoutMillis,
                checkPromptOutcome,
              ).pipe(Effect.forkIn(sessionScope));
            }
            const releasedForSteer = context.foregroundIdle;
            yield* followPrompt(
              context,
              (superseded) =>
                sendPromptWhenIdle(
                  context,
                  () =>
                    deps.runtime.prompt(
                      { prompt: steerPrompt },
                      { dispatched, released: releasedForSteer },
                    ),
                  superseded,
                ),
              {
                generation,
                checkPromptOutcome,
                promptParts: null,
                appContext: steerAppContext,
                compactSession: undefined,
              },
            ).pipe(Effect.forkIn(sessionScope));
            yield* Deferred.succeed(released, undefined);
            return true;
          }),
        );
        if (!Option.contains(steered, true)) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: `Provider turn ${turnInput.providerTurnId} ended before it could be steered.`,
          });
        }
        return [dispatched, context] as const;
      }),
    );
    yield* Deferred.await(dispatched);
    // A wake run sent no prompt, so its inactivity watchdog waits for this one.
    yield* Deferred.succeed(context.promptDispatched, undefined);
  });

  return { resolvePromptParts, commitAcpAppContext, followPrompt, steerWithPrompt };
}
