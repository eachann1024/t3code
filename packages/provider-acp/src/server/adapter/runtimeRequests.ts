import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderDriverKind,
  type ProviderUserInputAnswers,
  type NodeId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { type AcpMcpOverAcpBridge } from "../mcpOverAcpBridge.ts";
import { parsePermissionRequest } from "../runtimeModel.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { providerRequestKind, type PendingRuntimeRequest } from "./sessionRequests.ts";
import { type ActiveAcpTurn } from "./sessionState.ts";
import { type AcpAdapterV2UserInputRequest, type AcpAdapterV2Flavor } from "./types.ts";

export function makeRequestAdmission(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly followsAgentWorkState: boolean;
  readonly postSettleContinuationEnabled: boolean;
  readonly agentRequests: Set<object>;
  readonly turnAttached: Deferred.Deferred<boolean, never>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly runRuntimeCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly offerContinuationRun: (_sessionId: string) => Effect.Effect<boolean>;
  readonly settleIdleWork: (context: ActiveAcpTurn) => Effect.Effect<void>;
}) {
  const {
    flavor,
    activeTurn,
    agentRequests,
    activeSessionId,
    runRuntimeCallbackAtGeneration,
    stoppedRunQuarantine,
    rearmDeferredFinalize,
    offerContinuationRun,
    settleIdleWork,
  } = deps;

  const awaitRequestTurn = Effect.fnUntraced(function* (generation: number) {
    if (
      !deps.followsAgentWorkState &&
      !(deps.postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
    )
      return true;
    while (true) {
      const waiting = yield* runRuntimeCallbackAtGeneration(
        generation,
        Effect.gen(function* () {
          if (yield* Ref.get(stoppedRunQuarantine)) return false;
          if ((yield* Ref.get(activeTurn)) !== null) return null;
          const sessionId = yield* Ref.get(activeSessionId);
          if (sessionId !== null) yield* offerContinuationRun(sessionId);
          return deps.turnAttached;
        }),
      );
      if (Option.isNone(waiting)) return yield* Effect.never;
      if (waiting.value === false) return false;
      if (waiting.value === null) return true;
      if (!(yield* Deferred.await(waiting.value))) return false;
    }
  });

  const holdingAgentRequest =
    (generation: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() =>
        !deps.followsAgentWorkState &&
        !(deps.postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
          ? effect
          : Effect.acquireUseRelease(
              runRuntimeCallbackAtGeneration(
                generation,
                Effect.sync(() => {
                  const token = {};
                  agentRequests.add(token);
                  return token;
                }),
              ),
              (token) => (Option.isNone(token) ? Effect.never : effect),
              (token) =>
                runRuntimeCallbackAtGeneration(
                  generation,
                  Effect.gen(function* () {
                    if (Option.isSome(token)) agentRequests.delete(token.value);
                    const context = yield* Ref.get(activeTurn);
                    if (context !== null) yield* settleIdleWork(context);
                    if (context !== null && flavor.wakeOnDetachedRequest) {
                      // The agent goes on with its reply once the request is answered.
                      if (flavor.replyEndsWithUsageUpdate === true) context.replyOpen = true;
                      yield* rearmDeferredFinalize(context);
                    }
                  }),
                ).pipe(Effect.asVoid),
            ),
      );

  return { awaitRequestTurn, holdingAgentRequest };
}

export function makeRuntimeRequests(deps: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly providerNodeId: (nativeItemId: string) => NodeId;
  readonly providerTurnItemId: (nativeItemId: string) => TurnItemId;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  turnAttached: Deferred.Deferred<boolean, never>;
  readonly pendingRuntimeRequests: Ref.Ref<Map<string, PendingRuntimeRequest>>;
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
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
  readonly resolveItemOrdinal: (
    context: ActiveAcpTurn,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly closeTextStreams: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly awaitRequestTurn: (generation: number) => Effect.Effect<boolean>;
}) {
  const {
    idAllocator,
    flavor,
    driver,
    input,
    providerNodeId,
    providerTurnItemId,
    activeTurn,
    pendingRuntimeRequests,
    runRuntimeCallbackAtGeneration,
    registerNativeResponseAcknowledgement,
    acknowledgeNativeResponse,
    emitProviderEvent,
    resolveItemOrdinal,
    closeTextStreams,
    awaitRequestTurn,
  } = deps;

  const activeContext = Effect.gen(function* () {
    const context = yield* Ref.get(activeTurn);
    if (context === null) {
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP agent requested input without an active turn",
        cause: "No active ACP turn",
      });
    }
    return context;
  });

  const beginApprovalRequest = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    params: EffectAcpSchema.RequestPermissionRequest,
    generation: number,
    transportRequestId: string,
  ) {
    yield* closeTextStreams(context);
    const parsed = parsePermissionRequest(params);
    const approvalOptions = flavor.approvalOptions?.(params);
    const nativeRequestId = params.toolCall.toolCallId;
    const requestId = yield* idAllocator.allocate.runtimeRequest({
      driver,
      providerTurnId: context.providerTurnId,
      nativeRequestId,
    });
    const decision = yield* Deferred.make<ProviderApprovalDecision>();
    const nativeResponseAcknowledgement = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
    yield* registerNativeResponseAcknowledgement(
      generation,
      transportRequestId,
      nativeResponseAcknowledgement,
    );
    const now = yield* DateTime.now;
    const nodeId = idAllocator.derive.approvalNode({ requestId });
    const requestKind = providerRequestKind(parsed.kind);
    const nativeItemRef = { driver, nativeId: nativeRequestId, strength: "weak" as const };
    const ordinal = yield* resolveItemOrdinal(
      context,
      `${context.nativeTurnId}:approval:${nativeRequestId}`,
    );
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: context.providerTurnId,
      nativeRequestRef: nativeItemRef,
      kind: requestKind,
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: input.providerSessionId,
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      parentNodeId: context.input.rootNodeId,
      rootNodeId: context.input.rootNodeId,
      kind: "approval_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.approvalTurnItem({ requestId }),
      threadId: context.input.threadId,
      runId: context.input.runId,
      nodeId,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "approval_request",
      requestId,
      requestKind,
      ...(parsed.detail === undefined ? {} : { prompt: parsed.detail }),
      ...(approvalOptions === undefined ? {} : { options: approvalOptions }),
    };
    yield* Ref.update(pendingRuntimeRequests, (current) => {
      const updated = new Map(current);
      updated.set(String(requestId), {
        type: "approval",
        generation,
        nativeResponseAcknowledgement,
        requestId,
        transportRequestId,
        decision,
        runtimeRequest,
        node,
        turnItem,
      });
      return updated;
    });
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node,
    });
    yield* emitProviderEvent({
      type: "runtime_request.updated",
      driver,
      threadId: context.input.threadId,
      runtimeRequest,
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem,
    });
    return {
      context,
      decision,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
    } as const;
  });

  const beginUserInputRequest = Effect.fnUntraced(function* (
    request: AcpAdapterV2UserInputRequest,
    generation: number,
    transportRequestId: string,
  ) {
    const context = yield* activeContext;
    yield* closeTextStreams(context);
    const requestId = yield* idAllocator.allocate.runtimeRequest({
      driver,
      providerTurnId: context.providerTurnId,
      nativeRequestId: request.nativeRequestId,
    });
    const answers = yield* Deferred.make<ProviderUserInputAnswers | null>();
    const nativeResponseAcknowledgement = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
    yield* registerNativeResponseAcknowledgement(
      generation,
      transportRequestId,
      nativeResponseAcknowledgement,
    );
    const now = yield* DateTime.now;
    const nodeId = providerNodeId(request.nativeItemId);
    const turnItemId = providerTurnItemId(request.nativeItemId);
    const nativeItemRef = {
      driver,
      nativeId: request.nativeItemId,
      strength: "weak" as const,
    };
    const ordinal = yield* resolveItemOrdinal(context, request.nativeItemId);
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: context.providerTurnId,
      nativeRequestRef: {
        driver,
        nativeId: request.nativeRequestId,
        strength: "weak",
      },
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: input.providerSessionId,
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      parentNodeId: context.input.rootNodeId,
      rootNodeId: context.input.rootNodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: turnItemId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      nodeId,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId,
      questions: [...request.questions],
    };
    yield* Ref.update(pendingRuntimeRequests, (current) => {
      const updated = new Map(current);
      updated.set(String(requestId), {
        type: "user_input",
        generation,
        nativeResponseAcknowledgement,
        requestId,
        transportRequestId,
        answers,
        runtimeRequest,
        node,
        turnItem,
      });
      return updated;
    });
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node,
    });
    yield* emitProviderEvent({
      type: "runtime_request.updated",
      driver,
      threadId: context.input.threadId,
      runtimeRequest,
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem,
    });
    return {
      answers,
      context,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
    } as const;
  });

  const requestUserInputWithAdmission = Effect.fn("AcpAdapterV2.requestUserInputWithAdmission")(
    function* (
      generation: number,
      request: Effect.Effect<AcpAdapterV2UserInputRequest>,
      transportRequestId: string,
    ) {
      if (!(yield* awaitRequestTurn(generation))) {
        return { answers: null, acknowledgeNativeResponse: Effect.void };
      }
      return yield* runRuntimeCallbackAtGeneration(
        generation,
        request.pipe(
          Effect.flatMap((value) => beginUserInputRequest(value, generation, transportRequestId)),
        ),
      ).pipe(
        Effect.flatMap((pending) => {
          if (Option.isNone(pending)) return Effect.never;
          const { answers, requestId, transportRequestId } = pending.value;
          return Deferred.await(answers).pipe(
            Effect.flatMap((result) =>
              runRuntimeCallbackAtGeneration(generation, Effect.succeed(result)).pipe(
                Effect.flatMap((checked) =>
                  Option.isSome(checked)
                    ? Effect.succeed({
                        acknowledgeNativeResponse: acknowledgeNativeResponse(
                          generation,
                          transportRequestId,
                        ),
                        answers: checked.value,
                      })
                    : Effect.never,
                ),
              ),
            ),
            Effect.ensuring(
              runRuntimeCallbackAtGeneration(
                generation,
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(requestId));
                  return updated;
                }),
              ).pipe(Effect.asVoid),
            ),
          );
        }),
      );
    },
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed to handle ACP user input request",
          cause,
        }),
    ),
  );

  const cancelPendingRuntimeRequests = Effect.fnUntraced(function* (
    options: { readonly stopMcpCalls: boolean } = { stopMcpCalls: true },
  ) {
    const waiting = deps.turnAttached;
    deps.turnAttached = yield* Deferred.make<boolean>();
    yield* Deferred.succeed(waiting, false);
    // session/cancel does not end the agent's MCP calls; T3 runs them, so it stops them.
    if (options.stopMcpCalls && deps.runtimeMcpBridge !== undefined) {
      yield* deps.runtimeMcpBridge.stopCalls;
    }
    const requests = yield* Ref.modify(pendingRuntimeRequests, (current) => [
      [...current.values()],
      new Map<string, PendingRuntimeRequest>(),
    ]);
    if (requests.length === 0) return;

    const now = yield* DateTime.now;
    yield* Effect.forEach(
      requests,
      (request) =>
        Effect.gen(function* () {
          const cancelled = yield* request.type === "approval"
            ? Deferred.succeed(request.decision, "cancel")
            : Deferred.succeed(request.answers, null);
          if (!cancelled) return;

          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver,
            threadId: request.node.threadId,
            runtimeRequest: {
              ...request.runtimeRequest,
              status: "cancelled",
              resolvedAt: now,
            },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              ...request.node,
              status: "cancelled",
              completedAt: now,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...request.turnItem,
              status: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }),
      { concurrency: 1, discard: true },
    );
  });

  return {
    activeContext,
    beginApprovalRequest,
    requestUserInputWithAdmission,
    cancelPendingRuntimeRequests,
  };
}
