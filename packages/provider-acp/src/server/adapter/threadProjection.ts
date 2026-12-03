import {
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type ProviderDriverKind,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type ActiveAcpTurn } from "./sessionState.ts";
import { type AcpAdapterV2Flavor } from "./types.ts";

export function makeThreadProjection(deps: {
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly contextUsageBySessionId: Ref.Ref<Map<string, ThreadTokenUsageSnapshot>>;
  readonly nativeMetadataBySessionId: Ref.Ref<
    Map<string, OrchestrationV2ProviderThreadNativeMetadata>
  >;
  readonly providerThreadByNativeSessionId: Ref.Ref<Map<string, OrchestrationV2ProviderThread>>;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly activeSelection: Ref.Ref<ModelSelection | null>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
}) {
  const {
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
  } = deps;

  const withModelContextWindow = Effect.fnUntraced(function* (
    sessionId: string,
    usage: ThreadTokenUsageSnapshot,
  ) {
    if (sessionId !== (yield* Ref.get(activeSessionId))) return usage;
    const selection = yield* Ref.get(activeSelection);
    const setup = yield* Ref.get(activeSessionSetup);
    if (selection === null || setup === null) return usage;
    const maxTokens = flavor.getModelContextWindow?.(selection, setup);
    return maxTokens === undefined ? usage : { ...usage, maxTokens };
  });
  const publishProviderThreadState = Effect.fnUntraced(function* (
    sessionId: string,
    context: ActiveAcpTurn | null,
  ) {
    const knownProviderThread = (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId);
    if (knownProviderThread === undefined) return;
    const now = yield* DateTime.now;
    const providerThread: OrchestrationV2ProviderThread = {
      ...knownProviderThread,
      // The settled turn's snapshot is still cached as active; no turn runs now.
      ...(context === null && knownProviderThread.status === "active"
        ? { status: "idle" as const }
        : {}),
      contextUsage:
        (yield* Ref.get(contextUsageBySessionId)).get(sessionId) ??
        knownProviderThread.contextUsage ??
        null,
      nativeMetadata:
        (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId) ??
        knownProviderThread.nativeMetadata ??
        null,
      updatedAt: now,
    };
    yield* Ref.update(providerThreadByNativeSessionId, (current) =>
      new Map(current).set(sessionId, providerThread),
    );
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver,
      providerThread,
      // Agents like Kimi report usage after the prompt settles, when no run receives it.
      ...(context === null ? { sessionScoped: true } : {}),
    });
  });
  // Replayed history only records the snapshot; `ensureThread` publishes it.
  const projectExtractedContextUsage = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) {
    if (notification.update.sessionUpdate === "usage_update") return;
    const reportedUsage = flavor.extractContextUsage?.(notification);
    if (reportedUsage === undefined) return;
    const previous = (yield* Ref.get(contextUsageBySessionId)).get(notification.sessionId);
    const usage = yield* withModelContextWindow(notification.sessionId, {
      ...previous,
      ...reportedUsage,
    });
    if (previous !== undefined && Equal.equals(previous, usage)) return;
    yield* Ref.update(contextUsageBySessionId, (current) =>
      new Map(current).set(notification.sessionId, usage),
    );
    const context = yield* Ref.get(activeTurn);
    if (context?.nativeThreadId === notification.sessionId) context.contextUsage = usage;
    if (live) yield* publishProviderThreadState(notification.sessionId, context);
  });

  return { withModelContextWindow, publishProviderThreadState, projectExtractedContextUsage };
}
