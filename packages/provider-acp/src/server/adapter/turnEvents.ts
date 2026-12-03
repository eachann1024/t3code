import {
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderFailure,
  type ProviderDriverKind,
  type NodeId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { type AcpPlanUpdate } from "../runtimeModel.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderRetryTurnItem } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type ActiveAcpTurn, type ActiveAcpSubagent } from "./sessionState.ts";
import { nonEmptyText } from "./toolProjection.ts";

export function makeRetryProjection(deps: {
  readonly driver: ProviderDriverKind;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
}) {
  const { driver, activeTurn, stoppedRunQuarantine, emitProviderEvent } = deps;

  const resolveItemOrdinal = (context: ActiveAcpTurn, nativeItemId: string) =>
    Effect.sync(() => {
      const existing = context.itemOrdinals.get(nativeItemId);
      if (existing !== undefined) return existing;
      const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
      context.itemOrdinals.set(nativeItemId, ordinal);
      return ordinal;
    });

  const resolveSubagentChildOrdinal = (subagent: ActiveAcpSubagent, nativeItemId: string) => {
    const existing = subagent.childItemOrdinals.get(nativeItemId);
    if (existing !== undefined) return existing;
    const ordinal = subagent.nextChildOrdinal++;
    subagent.childItemOrdinals.set(nativeItemId, ordinal);
    return ordinal;
  };

  const emitProviderRetry = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    status: "running" | "completed" | "interrupted" | "cancelled",
  ) {
    const state = context.providerRetry;
    if (state === undefined) return;
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: makeProviderRetryTurnItem({
        driver,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        ...state,
        status,
        updatedAt: yield* DateTime.now,
      }),
    });
    if (status !== "running") context.providerRetry = undefined;
  });

  const reportProviderRetry = Effect.fnUntraced(function* (notice: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) {
    const context = yield* Ref.get(activeTurn);
    if (
      context === null ||
      context.finalized ||
      context.interrupted ||
      context.nativeThreadId !== notice.sessionId ||
      (yield* Ref.get(stoppedRunQuarantine))
    )
      return;
    const previous = context.providerRetry;
    context.providerRetry = {
      failure: notice.failure,
      retry: {
        attempt: (previous?.retry.attempt ?? 0) + 1,
        maxAttempts: null,
        retryDelayMs: null,
      },
      startedAt: previous?.startedAt ?? (yield* DateTime.now),
      itemOrdinal:
        previous?.itemOrdinal ??
        (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`)),
    };
    yield* emitProviderRetry(context, "running");
  });

  return {
    resolveItemOrdinal,
    resolveSubagentChildOrdinal,
    emitProviderRetry,
    reportProviderRetry,
  };
}

export function makeProposedPlanProjection(deps: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly driver: ProviderDriverKind;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly resolveItemOrdinal: (
    context: ActiveAcpTurn,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly lastCapturedProposedPlan: Ref.Ref<{
    readonly nativeTurnId: string;
    readonly markdown: string;
    readonly planId: OrchestrationV2PlanArtifact["id"];
  } | null>;
}) {
  const {
    idAllocator,
    driver,
    activeTurn,
    emitProviderEvent,
    resolveItemOrdinal,
    lastCapturedProposedPlan,
  } = deps;

  const captureProposedPlan = Effect.fnUntraced(function* (input: {
    readonly planMarkdown: string;
  }) {
    const context = yield* Ref.get(activeTurn);
    if (context === null) return;
    const markdown = input.planMarkdown.trim();
    if (markdown.length === 0) return;
    const previous = yield* Ref.get(lastCapturedProposedPlan);
    if (
      previous !== null &&
      previous.nativeTurnId === context.nativeTurnId &&
      previous.markdown === markdown
    ) {
      return;
    }
    const nativeItemId = `${context.nativeTurnId}:proposed-plan`;
    const planId =
      previous !== null && previous.nativeTurnId === context.nativeTurnId
        ? previous.planId
        : yield* idAllocator.allocate
            .plan({
              threadId: context.input.threadId,
              runId: context.input.runId,
              driver,
            })
            .pipe(Effect.orDie);
    yield* Ref.set(lastCapturedProposedPlan, {
      nativeTurnId: context.nativeTurnId,
      markdown,
      planId,
    });
    const now = yield* DateTime.now;
    const nodeId = idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId });
    const turnItemId = idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId });
    const ordinal = yield* resolveItemOrdinal(context, nativeItemId);
    const nativeItemRef = { driver, nativeId: nativeItemId, strength: "weak" as const };
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        parentNodeId: context.input.rootNodeId,
        rootNodeId: context.input.rootNodeId,
        kind: "plan",
        status: "completed",
        countsForRun: false,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: context.startedAt,
        completedAt: now,
      },
    });
    yield* emitProviderEvent({
      type: "plan.updated",
      driver,
      plan: {
        id: planId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId,
        kind: "proposed_plan",
        status: "completed",
        markdown,
      },
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: context.startedAt,
        completedAt: now,
        updatedAt: now,
        type: "proposed_plan",
        planId,
        markdown,
        streaming: false,
      },
    });
  });
  const lastProposedPlanMarkdown = Effect.gen(function* () {
    const context = yield* Ref.get(activeTurn);
    const previous = yield* Ref.get(lastCapturedProposedPlan);
    return context !== null && previous?.nativeTurnId === context.nativeTurnId
      ? previous.markdown
      : undefined;
  });

  return { captureProposedPlan, lastProposedPlanMarkdown };
}

export function makeTurnEvents(deps: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly driver: ProviderDriverKind;
  readonly providerNodeId: (nativeItemId: string) => NodeId;
  readonly providerTurnItemId: (nativeItemId: string) => TurnItemId;
  readonly plansBySessionId: Map<
    string,
    Map<
      string,
      {
        readonly id: OrchestrationV2PlanArtifact["id"];
        readonly startedAt: DateTime.Utc;
        readonly origin: {
          readonly runId: ActiveAcpTurn["input"]["runId"];
          readonly rootNodeId: ActiveAcpTurn["input"]["rootNodeId"];
          readonly providerThreadId: ActiveAcpTurn["input"]["providerThread"]["id"];
          readonly providerTurnId: ActiveAcpTurn["providerTurnId"];
          readonly nativeItemId: string;
          readonly ordinal: number;
        };
        latest: OrchestrationV2PlanArtifact | null;
      }
    >
  >;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly resolveItemOrdinal: (
    context: ActiveAcpTurn,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly closeTextStreams: (context: ActiveAcpTurn) => Effect.Effect<void>;
}) {
  const {
    idAllocator,
    driver,
    providerNodeId,
    providerTurnItemId,
    plansBySessionId,
    emitProviderEvent,
    resolveItemOrdinal,
    closeTextStreams,
  } = deps;

  /**
   * Notices have no id; each is its own item, numbered by the turn's item count.
   * A notice is not conversation content, so an open message keeps streaming across it.
   */
  const emitNotice = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    notice: {
      readonly severity: string;
      readonly title: string;
      readonly description?: string;
    },
  ) {
    const nativeItemId = `${context.nativeTurnId}:notice:${context.itemOrdinals.size}`;
    const now = yield* DateTime.now;
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: providerTurnItemId(nativeItemId),
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: context.input.rootNodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
        parentItemId: null,
        ordinal: yield* resolveItemOrdinal(context, nativeItemId),
        type: "system_notice",
        status: "completed",
        // Severity is an open set; an unknown value gets the plain presentation.
        level:
          notice.severity === "warning" || notice.severity === "error" ? notice.severity : "info",
        title: notice.title,
        message:
          notice.description === undefined
            ? notice.title
            : `${notice.title}\n\n${notice.description}`,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
  });

  const emitPlan = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    update: AcpPlanUpdate,
    sessionScoped: boolean,
  ) {
    yield* closeTextStreams(context);
    let plans = sessionScoped ? plansBySessionId.get(context.nativeThreadId) : context.plans;
    if (plans === undefined) {
      plans = new Map();
      plansBySessionId.set(context.nativeThreadId, plans);
    }
    const existing = plans.get(update.nativePlanId);
    if (update.kind === "removed" && existing === undefined) return;
    const now = yield* DateTime.now;
    let planState = existing;
    if (planState === undefined) {
      const nativeItemId = `${context.nativeTurnId}:plan:${encodeURIComponent(update.nativePlanId)}`;
      planState = {
        id: yield* idAllocator.allocate.plan({
          threadId: context.input.threadId,
          runId: context.input.runId,
          driver,
        }),
        startedAt: now,
        origin: {
          runId: context.input.runId,
          rootNodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemId,
          ordinal: yield* resolveItemOrdinal(context, nativeItemId),
        },
        latest: null,
      };
    }
    const { origin } = planState;
    const nodeId = providerNodeId(origin.nativeItemId);
    const turnItemId = providerTurnItemId(origin.nativeItemId);
    const planId = planState.id;
    const nativeItemRef = {
      driver,
      nativeId: origin.nativeItemId,
      strength: "weak" as const,
    };
    const base = {
      id: planId,
      threadId: context.input.threadId,
      runId: origin.runId,
      nodeId,
    } as const;
    let plan: OrchestrationV2PlanArtifact;
    if (update.kind === "removed") {
      if (planState.latest === null) return;
      plan = { ...planState.latest, status: "superseded" };
    } else if (update.kind === "items") {
      // A cancelled entry is not outstanding work, and plan steps have no
      // cancelled status, so drop it rather than show it as pending.
      const steps: ReadonlyArray<OrchestrationV2PlanStep> = update.plan.flatMap((step, index) =>
        step.status === "cancelled"
          ? []
          : [
              {
                id: `acp-step-${index + 1}`,
                text: nonEmptyText(step.step, `Step ${index + 1}`),
                status:
                  step.status === "inProgress"
                    ? "running"
                    : step.status === "completed"
                      ? "completed"
                      : "pending",
              },
            ],
      );
      const completed =
        update.plan.length > 0 && steps.every((step) => step.status === "completed");
      plan = {
        ...base,
        status: completed ? "completed" : "active",
        kind: "todo_list",
        steps,
        ...(update.explanation == null ? {} : { explanation: update.explanation }),
      };
    } else {
      const markdown =
        update.kind === "markdown"
          ? update.markdown
          : update.kind === "file"
            ? `Plan file: ${update.uri}`
            : `[Unsupported ACP plan content: ${update.contentType}]`;
      plan = {
        ...base,
        status: "active",
        kind: "proposed_plan",
        markdown,
      };
    }
    planState.latest = plan;
    plans.set(update.nativePlanId, planState);
    const completed = plan.status === "completed" || plan.status === "superseded";
    const nodeKind = plan.kind === "todo_list" ? "todo_list" : "plan";
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: origin.runId,
        parentNodeId: origin.rootNodeId,
        rootNodeId: origin.rootNodeId,
        kind: nodeKind,
        status: completed ? "completed" : "running",
        countsForRun: false,
        providerThreadId: origin.providerThreadId,
        providerTurnId: origin.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: planState.startedAt,
        completedAt: completed ? now : null,
      },
    });
    yield* emitProviderEvent({ type: "plan.updated", driver, plan });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: origin.runId,
        nodeId,
        providerThreadId: origin.providerThreadId,
        providerTurnId: origin.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: origin.ordinal,
        status: completed ? "completed" : "running",
        title: null,
        startedAt: planState.startedAt,
        completedAt: completed ? now : null,
        updatedAt: now,
        ...(plan.kind === "todo_list"
          ? {
              type: "todo_list" as const,
              planId,
              steps: plan.steps,
              ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
            }
          : {
              type: "proposed_plan" as const,
              planId,
              markdown: plan.markdown,
              streaming: !completed,
            }),
      },
    });
  });

  return { emitNotice, emitPlan };
}
