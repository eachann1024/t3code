import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  unreadToolCallUpdate,
  type AcpToolCallState,
  type AcpUnreadToolCalls,
} from "../runtimeModel.ts";
import { type AcpClientTerminals } from "../clientTerminals.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ACP_PROMPT_ACTIVITY_UPDATES } from "./promptSupport.ts";
import { type AcpMcpContext } from "./sessionMcp.ts";
import { type ActiveAcpTurn, type AcpNativeChildSession } from "./sessionState.ts";
import { acpSubagentStatusIsTerminal } from "./subagentSupport.ts";
import { toolStatus, type ProjectedToolStatus } from "./toolProjection.ts";
import {
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2NativeLogging,
  type AcpAdapterV2Flavor,
} from "./types.ts";
import { type makeTurnSettlement } from "./turnSettlement.ts";

export function makeRuntimeInputHandlers(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly clientTerminals: AcpClientTerminals | undefined;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly followsAgentWorkState: boolean;
  agentWork: Extract<
    EffectAcpSchema.SessionUpdate,
    { readonly sessionUpdate: "state_update" }
  > | null;
  readonly agentRequests: Set<object>;
  readonly nativeChildren: Map<string, AcpNativeChildSession>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly unreadToolCalls: AcpUnreadToolCalls;
  readonly nativeResponseAcknowledgements: Ref.Ref<
    Map<
      string,
      {
        readonly acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
        readonly generation: number;
      }
    >
  >;
  readonly emitNativeResponseLifecycle: (event: {
    readonly generation?: number;
    readonly requestId?: string;
    readonly type:
      | "admission_rejected"
      | "failed"
      | "late_noop"
      | "registered"
      | "removed"
      | "timer_exited"
      | "timer_started"
      | "watcher_exited"
      | "watcher_started";
  }) => Effect.Effect<void>;
  readonly runRuntimeCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly wakeBuffer: Ref.Ref<EffectAcpSchema.SessionNotification[]>;
  readonly continuationRequested: Ref.Ref<boolean>;
  readonly detachedUnawaitedTools: Ref.Ref<ReadonlyMap<string, ActiveAcpTurn>>;
  readonly requireRuntimeRestart: Effect.Effect<void>;
  readonly nativeLogging: AcpAdapterV2NativeLogging | undefined;
  readonly promptInactivityTimeoutMillis: number | undefined;
  readonly openAgentRequests: Set<string>;
  readonly publishNativeChildStatus: (
    child: AcpNativeChildSession,
    status: "idle" | "pending" | "failed" | "running" | "completed" | "interrupted" | "cancelled",
  ) => Effect.Effect<void>;
  readonly hasDeferredBackgroundWork: (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => boolean;
  readonly emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
    rawPayload?: unknown,
  ) => Effect.Effect<void>;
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
    input,
    clientTerminals,
    activeTurn,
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
  } = deps;

  const notePromptProgress =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (notification?: EffectAcpSchema.SessionNotification) {
      if (
        promptInactivityTimeoutMillis === undefined &&
        flavor.postSettleCommandHold === undefined
      ) {
        return;
      }
      if (
        notification !== undefined &&
        !ACP_PROMPT_ACTIVITY_UPDATES.has(notification.update.sessionUpdate)
      ) {
        return;
      }
      const context = yield* Ref.get(activeTurn);
      if (
        context === null ||
        (notification !== undefined &&
          notification.sessionId !== context.nativeThreadId &&
          !context.subagentsBySessionId.has(notification.sessionId))
      ) {
        return;
      }
      context.lastProgressAt = yield* Clock.currentTimeMillis;
    });
  const closeAgentRequest = (agentRequests: Set<string>, requestId: string) =>
    Effect.suspend(() =>
      agentRequests.delete(requestId) && agentRequests === deps.openAgentRequests
        ? notePromptProgress()
        : Effect.void,
    );
  // Released commands die with their agent; nothing else ends their rows.
  const failReleasedTools = Effect.fnUntraced(function* () {
    const active = yield* Ref.get(activeTurn);
    const owners = new Map(yield* Ref.getAndSet(detachedUnawaitedTools, new Map()));
    if (active !== null) {
      for (const toolCallId of active.unawaitedToolCallIds) owners.set(toolCallId, active);
    }
    for (const [toolCallId, owner] of owners) {
      const tool = owner.tools.get(toolCallId);
      const status = tool === undefined ? undefined : toolStatus(tool.status);
      if (tool !== undefined && (status === "pending" || status === "running"))
        yield* deps.emitTool(owner, tool, "failed");
    }
  });
  const handleRuntimeTerminationAtGeneration = (runtimeGeneration: number) =>
    runRuntimeCallbackAtGeneration(
      runtimeGeneration,
      Effect.gen(function* () {
        yield* requireRuntimeRestart;
        yield* failReleasedTools();
        if (!deps.followsAgentWorkState) {
          // An open prompt fails with its transport. A turn held open after the prompt
          // settled (running tool, pending request, or open reply) has no prompt to fail it.
          const held = yield* Ref.get(activeTurn);
          if (
            flavor.toolOutlivesPrompt === undefined ||
            held === null ||
            !held.promptSettled ||
            held.finalized ||
            (!deps.hasDeferredBackgroundWork(held) && !held.replyOpen)
          )
            return;
          // Releasing the request hold below would let a sleeping deferred finalize
          // complete this turn before it is failed, so stale that timer first.
          held.backgroundFinalizeGeneration += 1;
          agentRequests.clear();
          yield* Ref.set(wakeBuffer, []);
          yield* Ref.set(continuationRequested, false);
          yield* deps.cancelPendingRuntimeRequests();
          for (const tool of held.tools.values()) {
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") {
              yield* deps.emitTool(held, tool, "failed");
            }
          }
          yield* deps.finalizeTurn(
            held,
            "failed",
            makeProviderFailure({ class: "transport_error" }),
          );
          return;
        }
        deps.agentWork = { sessionUpdate: "state_update", state: "idle", stopReason: "error" };
        for (const child of nativeChildren.values()) {
          if (child.status !== "running") continue;
          child.status = "failed";
          child.result = null;
        }
        for (const child of nativeChildren.values()) {
          if (
            child.subagent === undefined ||
            acpSubagentStatusIsTerminal(child.subagent.task.status)
          )
            continue;
          child.result = null;
          yield* deps.publishNativeChildStatus(child, "failed");
        }
        agentRequests.clear();
        yield* Ref.set(wakeBuffer, []);
        yield* Ref.set(continuationRequested, false);
        yield* deps.cancelPendingRuntimeRequests();
        const context = yield* Ref.get(activeTurn);
        if (context !== null) {
          if (!context.finalized && !context.interrupted) {
            yield* deps.terminalizeOpenForegroundTools(context, "failed");
          }
          yield* deps.finalizeTurn(
            context,
            "failed",
            makeProviderFailure({ class: "transport_error" }),
          );
        }
      }),
    ).pipe(Effect.asVoid);
  // A tool-call notification that was dropped may have named a path, so the calls it
  // could describe are recorded before the next message is read.
  const noteUndecodableNotification = Effect.fn("AcpAdapterV2.noteUndecodableNotification")(
    function* (method: string, payload: unknown) {
      const unread = unreadToolCallUpdate(method, payload);
      if (unread === undefined) return;
      const fromRootSession =
        unread.sessionId === undefined || unread.sessionId === (yield* Ref.get(activeSessionId));
      unreadToolCalls.add(
        unread,
        fromRootSession ? ((yield* Ref.get(activeTurn))?.tools.keys() ?? []) : [],
      );
    },
  );
  const makeRuntimeInput = (
    runtimeGeneration: number,
    agentRequests: Set<string>,
    mcpContext: AcpMcpContext,
    resumeSessionId?: string,
    onTermination: AcpAdapterV2RuntimeInput["onTermination"] = () =>
      handleRuntimeTerminationAtGeneration(runtimeGeneration),
  ): AcpAdapterV2RuntimeInput => {
    return {
      cwd: input.runtimePolicy.cwd ?? process.cwd(),
      runtimePolicy: input.runtimePolicy,
      ...(input.runtimePolicy.workspace === undefined
        ? {}
        : { extraRoots: input.runtimePolicy.workspace.extraRoots }),
      mcpServers: mcpContext.servers,
      acpMcpServers: mcpContext.acpServers,
      httpMcpServers: mcpContext.httpServers,
      ...(mcpContext.processEnvironment === undefined
        ? {}
        : { processEnvironment: mcpContext.processEnvironment }),
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      interruptPromptOnCancel: flavor.interruptPromptOnCancel ?? false,
      clientCapabilities: {
        fs: {
          readTextFile: flavor.clientFileSystem !== undefined,
          writeTextFile: flavor.clientFileSystem?.writeTextFile !== undefined,
        },
        terminal: clientTerminals !== undefined,
        elicitation: { form: {}, ...(flavor.onUrlElicitation ? { url: {} } : {}) },
        ...(flavor.clientCapabilitiesMeta ? { _meta: flavor.clientCapabilitiesMeta } : {}),
      },
      clientInfo: { name: "t3-code", version: "0.0.0" },
      onTermination: (error) =>
        Effect.sync(() => agentRequests.clear()).pipe(Effect.andThen(onTermination(error))),
      ...(promptInactivityTimeoutMillis === undefined
        ? {}
        : {
            onIncomingRequest: (requestId: string) =>
              Effect.sync(() => {
                agentRequests.add(requestId);
              }),
          }),
      onUndecodableNotification: noteUndecodableNotification,
      onOutgoingResponseFailure: (requestId, error) =>
        Ref.modify(nativeResponseAcknowledgements, (current) => {
          const entry = current.get(requestId);
          if (entry === undefined || entry.generation !== runtimeGeneration) {
            return [
              emitNativeResponseLifecycle({
                type: "late_noop",
                generation: runtimeGeneration,
                requestId,
              }),
              current,
            ] as const;
          }
          const updated = new Map(current);
          updated.delete(requestId);
          return [
            Deferred.fail(entry.acknowledgement, error).pipe(
              Effect.andThen(
                emitNativeResponseLifecycle({
                  type: "removed",
                  generation: runtimeGeneration,
                  requestId,
                }),
              ),
              Effect.asVoid,
            ),
            updated,
          ] as const;
        }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
      onOutgoingResponse: (requestId) =>
        Ref.modify(nativeResponseAcknowledgements, (current) => {
          const entry = current.get(requestId);
          if (entry === undefined || entry.generation !== runtimeGeneration) {
            return [
              emitNativeResponseLifecycle({
                type: "late_noop",
                generation: runtimeGeneration,
                requestId,
              }),
              current,
            ] as const;
          }
          const updated = new Map(current);
          updated.delete(requestId);
          return [
            Deferred.succeed(entry.acknowledgement, undefined).pipe(
              Effect.andThen(
                emitNativeResponseLifecycle({
                  type: "removed",
                  generation: runtimeGeneration,
                  requestId,
                }),
              ),
              Effect.asVoid,
            ),
            updated,
          ] as const;
        }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
      ...(nativeLogging?.requestLogger === undefined
        ? {}
        : { requestLogger: nativeLogging.requestLogger }),
      protocolLogging: nativeLogging?.protocolLogging ?? {
        logIncoming: false,
        logOutgoing: false,
        logger: () => Effect.void,
      },
    };
  };

  return {
    notePromptProgress,
    failReleasedTools,
    handleRuntimeTerminationAtGeneration,
    makeRuntimeInput,
  };
}
