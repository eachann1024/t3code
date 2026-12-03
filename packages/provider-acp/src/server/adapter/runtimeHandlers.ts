import { type OrchestrationV2ProviderFailure, type RuntimeRequestId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import { type AcpMcpOverAcpBridge } from "../mcpOverAcpBridge.ts";
import {
  parsePermissionRequest,
  withTrackedChangedPaths,
  withUnknownChangedPaths,
  withTrackedPermissionToolCall,
  type AcpToolCallState,
  type AcpUnreadToolCalls,
} from "../runtimeModel.ts";
import {
  acpClientExecuteDisposition,
  acpMcpToolApprovalElicitationDisposition,
  acpPermissionDisposition,
  unknownRecord,
  type AcpClientPolicyGrants,
} from "../clientPolicy.ts";
import {
  parseElicitationForm,
  withOptionalChoices,
  type ElicitationQuestionForm,
} from "../elicitationForm.ts";
import { type AcpClientTerminals } from "../clientTerminals.ts";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { type BackgroundWorkReport } from "@t3tools/provider-core/server/notification";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  selectPermissionOptionId,
  selectAutoApprovedPermissionOption,
  type PendingRuntimeRequest,
} from "./sessionRequests.ts";
import { type AcpNativeBuildConfiguration, type ActiveAcpTurn } from "./sessionState.ts";
import { type AcpAdapterV2UserInputRequest, type AcpAdapterV2Flavor } from "./types.ts";
import { type makeTurnSettlement } from "./turnSettlement.ts";

export function makeClientHandlers(deps: {
  readonly clientTerminals: AcpClientTerminals | undefined;
  readonly clientPolicyGrants: AcpClientPolicyGrants;
  readonly latestRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
}) {
  const { clientTerminals, clientPolicyGrants, activeTurn } = deps;

  // Post-settle background work retains the latest turn policy.
  const clientPolicyContext = Effect.map(Ref.get(activeTurn), (context) => ({
    policy: context?.input.runtimePolicy ?? deps.latestRuntimePolicy,
    turnKey: context === null ? null : String(context.providerTurnId),
  }));

  const denyClientRequest = (operation: string, disposition: "ask" | "deny") =>
    Effect.logWarning("ACP client policy denied a client-mediated operation", {
      operation,
      disposition,
    }).pipe(
      Effect.andThen(
        Effect.fail(
          EffectAcpErrors.AcpRequestError.internalError(
            disposition === "ask"
              ? `The active T3 runtime policy requires approval for ${operation}. Request permission with session/request_permission before retrying.`
              : `The active T3 runtime policy does not allow ${operation}.`,
          ),
        ),
      ),
    );

  const guardClientTerminalCreate = clientPolicyContext.pipe(
    Effect.flatMap(({ policy, turnKey }) => {
      const disposition = acpClientExecuteDisposition(policy);
      if (
        disposition === "allow" ||
        (disposition === "ask" && clientPolicyGrants.allowsExecute(turnKey))
      ) {
        return Effect.void;
      }
      return denyClientRequest("terminal/create", disposition);
    }),
  );

  const wireAcpRuntimeTerminalHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) {
    if (clientTerminals === undefined) return;
    yield* targetRuntime.handleCreateTerminal((request) =>
      guardClientTerminalCreate.pipe(Effect.andThen(clientTerminals.create(request))),
    );
    yield* targetRuntime.handleTerminalOutput(clientTerminals.output);
    yield* targetRuntime.handleTerminalWaitForExit(clientTerminals.waitForExit);
    yield* targetRuntime.handleTerminalKill(clientTerminals.kill);
    yield* targetRuntime.handleTerminalRelease(clientTerminals.release);
  });

  const wireAcpRuntimeMcpHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    mcpBridge: AcpMcpOverAcpBridge | undefined,
  ) {
    if (mcpBridge === undefined) return;
    const mapMcpBridgeError = Effect.mapError(
      (error: Error) =>
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: error.message,
          cause: error,
        }),
    );
    yield* targetRuntime.handleMcpConnect((request) =>
      mcpBridge.connect(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpMessage((request) =>
      mcpBridge.message(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpNotification((request) =>
      mcpBridge.notification(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpDisconnect((request) =>
      mcpBridge.disconnect(request).pipe(mapMcpBridgeError),
    );
  });

  return { clientPolicyContext, wireAcpRuntimeTerminalHandlers, wireAcpRuntimeMcpHandlers };
}

export function makeRuntimeHandlers(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly sessionScope: Scope.Scope;
  readonly clientPolicyGrants: AcpClientPolicyGrants;
  readonly latestRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly followsAgentWorkState: boolean;
  readonly postSettleContinuationEnabled: boolean;
  rootForegroundWork: "idle" | "running" | undefined;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly unreadToolCalls: AcpUnreadToolCalls;
  readonly nativeBuildConfigurationBySessionId: Map<string, AcpNativeBuildConfiguration>;
  readonly markSessionCompacted: (
    sessionId: string,
    compactionId?: string | undefined,
  ) => Effect.Effect<void>;
  readonly pendingRuntimeRequests: Ref.Ref<Map<string, PendingRuntimeRequest>>;
  readonly nextElicitationOrdinal: Ref.Ref<number>;
  readonly runRuntimeCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly registerNativeResponseAcknowledgement: (
    generation: number,
    transportRequestId: string,
    acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<void>;
  readonly acknowledgeNativeResponse: (
    generation: number,
    transportRequestId: string,
  ) => Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
  readonly recordWakeReport: (key: string, report: BackgroundWorkReport) => Effect.Effect<void>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly handledBackgroundTaskIdsInActiveTurn: Ref.Ref<ReadonlySet<string>>;
  readonly backgroundCommandTurn: (taskId: string) => Effect.Effect<ActiveAcpTurn | undefined>;
  readonly refreshModelSwitchCapability: Effect.Effect<void>;
  readonly lateSessionSetup: {
    openSessionConfigured: boolean;
    pending: Effect.Effect<void> | null;
  };
  readonly runtimeScope: Scope.Closeable | undefined;
  readonly runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
  readonly reportProviderRetry: (notice: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) => Effect.Effect<void>;
  readonly captureProposedPlan: (input: { readonly planMarkdown: string }) => Effect.Effect<void>;
  readonly lastProposedPlanMarkdown: Effect.Effect<string | undefined>;
  readonly toolOutputText: (toolCall: AcpToolCallState) => string;
  readonly applyLateBackgroundMutation: (
    sessionId: string,
    mutation: { readonly taskId: string; readonly status: "running" | "completed" | "failed" },
  ) => Effect.Effect<void>;
  readonly finishRegisteredBackgroundTool: (mutation: {
    readonly taskId: string;
    readonly status: "completed" | "failed";
    readonly output?: string;
  }) => Effect.Effect<void>;
  readonly awaitRequestTurn: (generation: number) => Effect.Effect<boolean>;
  readonly holdingAgentRequest: (
    generation: number,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly activeContext: Effect.Effect<ActiveAcpTurn, EffectAcpErrors.AcpTransportError>;
  readonly beginApprovalRequest: (
    context: ActiveAcpTurn,
    params: EffectAcpSchema.RequestPermissionRequest,
    generation: number,
    transportRequestId: string,
  ) => Effect.Effect<
    {
      readonly context: ActiveAcpTurn;
      readonly decision: Deferred.Deferred<
        "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel",
        never
      >;
      readonly nativeResponseAcknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
      readonly requestId: RuntimeRequestId;
      readonly transportRequestId: string;
    },
    IdAllocator.IdAllocatorV2AllocationError
  >;
  readonly requestUserInputWithAdmission: (
    generation: number,
    request: Effect.Effect<AcpAdapterV2UserInputRequest>,
    transportRequestId: string,
  ) => Effect.Effect<
    {
      acknowledgeNativeResponse: Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
      answers: { readonly [x: string]: unknown } | null;
    },
    EffectAcpErrors.AcpTransportError
  >;
  readonly finishSubagentFromNotice: (notice: {
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) => Effect.Effect<void>;
  readonly projectAcpRuntimeSessionUpdate: (
    handlerGeneration: number,
    rawNotification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
  readonly clientPolicyContext: Effect.Effect<{
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    turnKey: string | null;
  }>;
  readonly wireAcpRuntimeTerminalHandlers: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<void>;
  readonly wireAcpRuntimeMcpHandlers: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    bridge: AcpMcpOverAcpBridge | undefined,
  ) => Effect.Effect<void>;
  readonly adoptLateSessionSetup: (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    provisionalBuildSnapshot: AcpNativeBuildConfiguration | undefined,
  ) => Effect.Effect<void>;
  readonly finalizeTurn: ReturnType<typeof makeTurnSettlement>["finalizeTurn"];
}) {
  const {
    flavor,
    input,
    sessionScope,
    clientPolicyGrants,
    activeTurn,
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
    lateSessionSetup,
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
  } = deps;

  const wireAcpRuntimeHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    handlerGeneration: number,
    handlerOptions: {
      readonly sessionUpdates?: boolean;
      readonly terminals?: boolean;
      readonly mcp?: boolean;
      readonly scope?: Scope.Scope;
    } = {},
  ) {
    yield* targetRuntime.getEvents().pipe(
      Stream.runForEach((event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        return runRuntimeCallbackAtGeneration(
          handlerGeneration,
          Effect.andThen(
            event._tag === "ConfigOptionsUpdated"
              ? deps.refreshModelSwitchCapability
              : event._tag === "SessionSetupAdopted"
                ? Effect.suspend(() => {
                    const adopt = adoptLateSessionSetup(
                      targetRuntime,
                      event.result,
                      nativeBuildConfigurationBySessionId.get(event.result.sessionId),
                    );
                    if (lateSessionSetup.openSessionConfigured) return adopt;
                    lateSessionSetup.pending = adopt;
                    return Effect.void;
                  })
                : Effect.void,
            flavor.onSessionEvent?.(event, input.runtimePolicy.cwd ?? process.cwd()) ?? Effect.void,
          ),
        ).pipe(Effect.asVoid);
      }),
      Effect.forkIn(handlerOptions.scope ?? deps.runtimeScope ?? sessionScope),
    );
    const requestUserInput = (
      request: AcpAdapterV2UserInputRequest,
      requestContext: EffectAcpProtocol.AcpRequestContext,
    ) =>
      requestUserInputWithAdmission(
        handlerGeneration,
        Effect.succeed(request),
        requestContext.requestId,
      );
    const clientFileSystem = flavor.clientFileSystem;
    if (clientFileSystem !== undefined) {
      yield* targetRuntime.handleReadTextFile((request) =>
        clientPolicyContext.pipe(
          Effect.flatMap(({ policy }) => clientFileSystem.readTextFile(request, policy.cwd)),
        ),
      );
      const writeTextFile = clientFileSystem.writeTextFile;
      if (writeTextFile !== undefined) {
        yield* targetRuntime.handleWriteTextFile((request) =>
          clientPolicyContext.pipe(
            Effect.flatMap(({ policy }) => writeTextFile(request, policy.cwd)),
          ),
        );
      }
    }
    if (handlerOptions.mcp !== false) {
      yield* wireAcpRuntimeMcpHandlers(targetRuntime, deps.runtimeMcpBridge);
    }
    if (handlerOptions.terminals !== false) {
      yield* wireAcpRuntimeTerminalHandlers(targetRuntime);
    }
    if (handlerOptions.sessionUpdates !== false) {
      yield* targetRuntime.handleSessionUpdate((rawNotification) =>
        projectAcpRuntimeSessionUpdate(handlerGeneration, rawNotification),
      );
    }
    yield* targetRuntime.handleRequestPermission((nativeParams, requestContext) =>
      Effect.gen(function* () {
        if (
          deps.postSettleContinuationEnabled &&
          flavor.wakeOnDetachedRequest &&
          nativeParams.sessionId !== (yield* Ref.get(activeSessionId))
        ) {
          return { outcome: { outcome: "cancelled" } } as const;
        }
        const trackedTurn = yield* Ref.get(activeTurn);
        const params =
          trackedTurn !== null && nativeParams.sessionId === (yield* Ref.get(activeSessionId))
            ? withTrackedPermissionToolCall(
                nativeParams,
                trackedTurn.tools.get(nativeParams.toolCall.toolCallId),
              )
            : nativeParams;
        const transportRequestId = requestContext.requestId;
        const permissionQuestion = flavor.extractPermissionQuestion?.(params);
        if (permissionQuestion !== undefined) {
          const userInput = yield* requestUserInputWithAdmission(
            handlerGeneration,
            Effect.succeed({
              nativeItemId: `${params.sessionId}:question:${params.toolCall.toolCallId}`,
              nativeMethod: "session/request_permission",
              nativeRequestId: params.toolCall.toolCallId,
              nativeSessionId: params.sessionId,
              questions: [permissionQuestion.question],
            }),
            transportRequestId,
          );
          const response =
            userInput.answers === null ? undefined : permissionQuestion.respond(userInput.answers);
          yield* userInput.acknowledgeNativeResponse;
          return response ?? ({ outcome: { outcome: "cancelled" } } as const);
        }
        const answerableParams =
          flavor.answerablePermissionOptions === undefined
            ? params
            : { ...params, options: flavor.answerablePermissionOptions(params) };
        const dispositionFor = (
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          request: EffectAcpSchema.RequestPermissionRequest,
        ) => (flavor.permissionDisposition ?? acpPermissionDisposition)(policy, request);
        // Kiro leaves the kind off the permission request for a `tool_call` it already
        // sent, so policy takes it and the call's changed paths from that tool. Tool ids
        // are only unique within a session and these are the root session's tools, so
        // callers pass no tool for another session's request.
        const policyRequest = (knownTool: AcpToolCallState | undefined) =>
          withTrackedChangedPaths(
            params.toolCall.kind == null && knownTool?.kind !== undefined
              ? { ...params, toolCall: { ...params.toolCall, kind: knownTool.kind } }
              : params,
            unreadToolCalls.has(params.sessionId, params.toolCall.toolCallId)
              ? withUnknownChangedPaths(knownTool, params.toolCall.toolCallId)
              : knownTool,
          );
        const arrivalTool =
          trackedTurn !== null && params.sessionId === (yield* Ref.get(activeSessionId))
            ? trackedTurn.tools.get(params.toolCall.toolCallId)
            : undefined;
        if (
          (deps.followsAgentWorkState &&
            dispositionFor(deps.latestRuntimePolicy, policyRequest(arrivalTool)) === "ask") ||
          (deps.postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
        ) {
          if (!(yield* awaitRequestTurn(handlerGeneration)))
            return { outcome: { outcome: "cancelled" } } as const;
        }
        const admitted = yield* runRuntimeCallbackAtGeneration(
          handlerGeneration,
          Effect.gen(function* () {
            const context = deps.followsAgentWorkState
              ? yield* Ref.get(activeTurn)
              : yield* activeContext;
            const disposition = dispositionFor(
              context?.input.runtimePolicy ?? deps.latestRuntimePolicy,
              policyRequest(
                params.sessionId === (yield* Ref.get(activeSessionId))
                  ? context?.tools.get(params.toolCall.toolCallId)
                  : undefined,
              ),
            );
            if (disposition === "allow") {
              const optionId = selectAutoApprovedPermissionOption(answerableParams);
              return {
                _tag: "Immediate" as const,
                response:
                  optionId === undefined
                    ? ({ outcome: { outcome: "cancelled" } } as const)
                    : ({ outcome: { outcome: "selected", optionId } } as const),
              };
            }
            if (disposition === "deny") {
              const optionId = selectPermissionOptionId(answerableParams, "decline");
              return {
                _tag: "Immediate" as const,
                response:
                  optionId === undefined
                    ? ({ outcome: { outcome: "cancelled" } } as const)
                    : ({ outcome: { outcome: "selected", optionId } } as const),
              };
            }
            return {
              _tag: "Pending" as const,
              pending: yield* beginApprovalRequest(
                yield* activeContext,
                params,
                handlerGeneration,
                transportRequestId,
              ),
            };
          }),
        );
        if (Option.isNone(admitted)) {
          return yield* Effect.never;
        }
        if (admitted.value._tag === "Immediate") {
          const response = admitted.value.response;
          const checked = yield* runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              return response;
            }),
          );
          return Option.isSome(checked) ? checked.value : yield* Effect.never;
        }
        const {
          context,
          decision: pendingDecision,
          requestId,
          transportRequestId: pendingTransportRequestId,
        } = admitted.value.pending;
        const parsedPermission = parsePermissionRequest(params);
        const answered = yield* Deferred.await(pendingDecision).pipe(
          Effect.ensuring(
            runRuntimeCallbackAtGeneration(
              handlerGeneration,
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(requestId));
                return updated;
              }),
            ).pipe(Effect.asVoid),
          ),
        );
        // A card that never offered "this session" (Kiro's, whose
        // allow_always saves a workspace rule) cannot be answered with
        // it by a stale client or a hand-made respond call.
        const offeredOptions = flavor.approvalOptions?.(params);
        const decision =
          answered === "acceptForSession" &&
          offeredOptions !== undefined &&
          !offeredOptions.some((option) => option.decision === "acceptForSession")
            ? "accept"
            : answered;
        if (decision === "accept" || decision === "acceptForSession") {
          clientPolicyGrants.recordApproval({
            toolKind: parsedPermission.kind,
            scope: decision === "acceptForSession" ? "session" : "turn",
            turnKey: String(context.providerTurnId),
          });
        }
        const response = (() => {
          if (decision === "cancel") {
            return { outcome: { outcome: "cancelled" } } as const;
          }
          const optionId = selectPermissionOptionId(answerableParams, decision);
          return optionId === undefined
            ? ({ outcome: { outcome: "cancelled" } } as const)
            : ({ outcome: { outcome: "selected", optionId } } as const);
        })();
        const checked = yield* runRuntimeCallbackAtGeneration(
          handlerGeneration,
          Effect.succeed(response),
        );
        if (Option.isNone(checked)) return yield* Effect.never;
        yield* acknowledgeNativeResponse(handlerGeneration, pendingTransportRequestId);
        return checked.value;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpTransportError({
              detail: "Failed to handle an ACP permission request",
              cause,
            }),
        ),
        holdingAgentRequest(handlerGeneration),
      ),
    );
    yield* targetRuntime.handleElicitation((params, requestContext) =>
      Effect.gen(function* () {
        const transportRequestId = requestContext.requestId;
        if (
          params.mode === "form" &&
          (unknownRecord(params._meta)?.codex_approval_kind === "mcp_tool_call" ||
            transportRequestId.startsWith("mcp_tool_call_approval_"))
        ) {
          const mcpApprovalDisposition = yield* runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const context = yield* activeContext;
              const disposition = acpMcpToolApprovalElicitationDisposition(
                context.input.runtimePolicy,
                params,
                transportRequestId,
              );
              if (disposition === undefined || disposition === "ask") {
                return disposition;
              }
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              return disposition;
            }),
          );
          if (Option.isNone(mcpApprovalDisposition)) return yield* Effect.never;
          if (mcpApprovalDisposition.value === "allow") {
            return { action: "accept", content: {} } as const;
          }
        }
        if (
          params.mode === "url" &&
          "url" in params &&
          typeof params.url === "string" &&
          "elicitationId" in params &&
          typeof params.elicitationId === "string"
        ) {
          const { elicitationId, url } = params;
          const admitted = yield* runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              const accepted = yield* (
                flavor.onUrlElicitation?.({
                  elicitationId,
                  url,
                  message: params.message,
                }) ?? Effect.succeed(false)
              );
              return accepted ? ({ action: "accept" } as const) : ({ action: "decline" } as const);
            }),
          );
          if (Option.isNone(admitted)) return yield* Effect.never;
          return admitted.value;
        }
        if (params.mode !== "form" || !("requestedSchema" in params)) {
          return { action: "decline" } as const;
        }
        const nativeForm = flavor.extractElicitationForm?.(params);
        const parsedForm =
          nativeForm === undefined
            ? parseElicitationForm(params.requestedSchema, params.message, {
                allowOther: unknownRecord(params._meta)?.["cognition.ai/allowOther"] === true,
              })
            : undefined;
        const form: ElicitationQuestionForm | undefined =
          nativeForm !== undefined
            ? withOptionalChoices(nativeForm, params.requestedSchema)
            : parsedForm === undefined
              ? undefined
              : {
                  questions: parsedForm.questions,
                  respond: (answers) => {
                    const content = parsedForm.content(answers);
                    return content === undefined
                      ? { action: "cancel" }
                      : { action: "accept", content };
                  },
                };
        if (form === undefined) return { action: "decline" } as const;
        const elicitationScopeId =
          "sessionId" in params ? params.sessionId : `request:${params.requestId}`;

        const userInput = yield* requestUserInputWithAdmission(
          handlerGeneration,
          Effect.gen(function* () {
            const ordinal = yield* Ref.getAndUpdate(
              nextElicitationOrdinal,
              (current) => current + 1,
            );
            const nativeRequestId = `${elicitationScopeId}:elicitation:${ordinal}`;
            return {
              nativeItemId: nativeRequestId,
              nativeRequestId,
              questions: form.questions,
            };
          }),
          transportRequestId,
        );
        const response =
          userInput.answers === null
            ? ({ action: "cancel" } as const)
            : form.respond(userInput.answers);
        yield* userInput.acknowledgeNativeResponse;
        return response;
      }).pipe(holdingAgentRequest(handlerGeneration)),
    );
    if (flavor.registerExtensions !== undefined) {
      yield* flavor.registerExtensions({
        runtime: targetRuntime,
        reportProviderRetry: (notice) =>
          runRuntimeCallbackAtGeneration(handlerGeneration, reportProviderRetry(notice)).pipe(
            Effect.asVoid,
          ),
        requestUserInput,
        captureProposedPlan,
        lastProposedPlanMarkdown,
        finishSubagent: (notice) =>
          runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              if (yield* Ref.get(stoppedRunQuarantine)) return;
              if ((yield* Ref.get(activeSessionId)) !== notice.sessionId) return;
              yield* finishSubagentFromNotice(notice);
            }),
          ).pipe(Effect.asVoid),
        markSessionCompacted: (sessionId) =>
          runRuntimeCallbackAtGeneration(handlerGeneration, markSessionCompacted(sessionId)).pipe(
            Effect.asVoid,
          ),
        reportForegroundWork: (notice) =>
          runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              if (yield* Ref.get(stoppedRunQuarantine)) return;
              if ((yield* Ref.get(activeSessionId)) === notice.sessionId) {
                deps.rootForegroundWork = notice.state;
              }
              const context = yield* Ref.get(activeTurn);
              if (
                context === null ||
                context.finalized ||
                context.interrupted ||
                context.nativeThreadId !== notice.sessionId
              )
                return;
              if (notice.state === "running") {
                context.workAccepted = true;
              } else if (context.workAccepted) {
                yield* Deferred.succeed(context.foregroundIdle, undefined);
                yield* deps.finalizeTurn(context, "completed");
              }
            }),
          ).pipe(Effect.asVoid),
        applyBackgroundTaskMutation: (incoming) =>
          runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              if (yield* Ref.get(stoppedRunQuarantine)) return;
              if ((yield* Ref.get(activeSessionId)) !== incoming.sessionId) return;
              const context = yield* backgroundCommandTurn(incoming.taskId);
              let mutation = incoming;
              if (
                incoming.status !== "running" &&
                context !== undefined &&
                (incoming.report?.kind === "command" ||
                  context.backgroundCommands.has(incoming.taskId))
              ) {
                const previous = context.backgroundCommands.get(incoming.taskId);
                const toolCallId = context.toolCallIdsByBackgroundTaskId.get(incoming.taskId);
                const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
                const output =
                  incoming.output ??
                  previous?.output ??
                  (tool === undefined ? undefined : toolOutputText(tool));
                // Missing exit codes decode as success; they cannot undo a known failure.
                const completion = {
                  status: previous?.status === "failed" ? "failed" : incoming.status,
                  ...(output === undefined ? {} : { output }),
                };
                context.backgroundCommands.set(incoming.taskId, completion);
                mutation = { ...incoming, ...completion };
              }
              if (
                mutation.status !== "running" &&
                mutation.report !== undefined &&
                !(yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(mutation.taskId)
              ) {
                yield* recordWakeReport(mutation.taskId, {
                  ...mutation.report,
                  outcome: mutation.status,
                });
              }
              yield* applyLateBackgroundMutation(mutation.sessionId, mutation);
              if (mutation.status !== "running") {
                yield* finishRegisteredBackgroundTool({
                  taskId: mutation.taskId,
                  status: mutation.status,
                  ...(mutation.output === undefined ? {} : { output: mutation.output }),
                });
              }
            }),
          ).pipe(Effect.asVoid),
      });
    }
  });

  return { wireAcpRuntimeHandlers };
}
