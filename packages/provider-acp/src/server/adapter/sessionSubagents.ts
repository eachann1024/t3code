import {
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type MessageId,
  type NodeId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import {
  acpContentBlockDisplayText,
  extractMcpToolCallIdentity,
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "../runtimeModel.ts";
import { unknownRecord } from "../clientPolicy.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { acpUnfinishedStopMessage } from "./promptSupport.ts";
import { makeProviderThread } from "./sessionIdentity.ts";
import {
  type ActiveAcpTurn,
  type ActiveAcpSubagent,
  type AcpNativeChildSession,
  type AcpCarryoverSubagents,
} from "./sessionState.ts";
import {
  acpSubagentTranscriptEntryFingerprint,
  ACP_SUBAGENT_TRANSCRIPT_POLL_MS,
  ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS,
  subagentTranscriptRepliesSettled,
  acpSubagentStatusIsTerminal,
  acpSubagentStatusBlocksTurnSettlement,
} from "./subagentSupport.ts";
import {
  appendToolContentText,
  acpMcpToolCallOutput,
  textFromUnknown,
  commandExitCode,
  structuredFileChanges,
  acpToolCallDiffPatch,
  pathFromToolCall,
  toolStatus,
  type ProjectedToolStatus,
  stoppedToolStatus,
  completedAtForStatus,
  buildAcpStandardToolTurnItem,
  shouldPersistToolUpdate,
} from "./toolProjection.ts";
import {
  type AcpAdapterV2Flavor,
  type AcpAdapterV2SubagentUpdate,
  type AcpSubagentTranscriptEntry,
} from "./types.ts";

export function makeSessionSubagents(deps: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly sessionScope: Scope.Scope;
  readonly itemIdentityVersion: 2 | undefined;
  readonly providerNodeId: (nativeItemId: string) => NodeId;
  readonly providerMessageId: (nativeItemId: string) => MessageId;
  readonly providerTurnItemId: (nativeItemId: string) => TurnItemId;
  readonly embeddedTerminalCommands: (
    sessionId: string,
    toolCallId: string,
  ) => ReadonlyArray<string>;
  readonly activeTurn: Ref.Ref<ActiveAcpTurn | null>;
  readonly followsAgentWorkState: boolean;
  readonly nativeChildren: Map<string, AcpNativeChildSession>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly trailingTranscriptDrains: Set<ActiveAcpSubagent>;
  readonly loadingSessionId: Ref.Ref<string | null>;
  readonly providerThreadByNativeSessionId: Ref.Ref<Map<string, OrchestrationV2ProviderThread>>;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly carryoverSubagents: Ref.Ref<AcpCarryoverSubagents | null>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly resolveItemOrdinal: (
    context: ActiveAcpTurn,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly resolveSubagentChildOrdinal: (
    subagent: ActiveAcpSubagent,
    nativeItemId: string,
  ) => number;
  readonly emitSubagentAssistant: (
    subagent: ActiveAcpSubagent,
    text: string,
    mode?: "replace" | "append" | undefined,
    messageId?: string | null | undefined,
  ) => Effect.Effect<void>;
  readonly flushSubagentAssistant: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly offerContinuationRun: (_sessionId: string) => Effect.Effect<boolean>;
}) {
  const {
    idAllocator,
    flavor,
    driver,
    input,
    sessionScope,
    providerNodeId,
    providerMessageId,
    providerTurnItemId,
    embeddedTerminalCommands,
    activeTurn,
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
  } = deps;

  const projectSubagentNotification = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    notification: EffectAcpSchema.SessionNotification,
    owner: ActiveAcpTurn,
  ) {
    const update = notification.update;
    if (update.sessionUpdate === "agent_message_chunk") {
      const text = acpContentBlockDisplayText(update.content);
      if (text !== undefined) {
        yield* emitSubagentAssistant(subagent, text, "append", update.messageId);
      }
    } else if (update.sessionUpdate === "tool_call_content_chunk") {
      yield* projectSubagentTool(subagent, notification.sessionId, update, undefined, owner);
    } else if (update.sessionUpdate === "agent_message") {
      if (update.content === undefined) return;
      const text = (update.content ?? [])
        .flatMap((content) => {
          const display = acpContentBlockDisplayText(content);
          return display === undefined ? [] : [display];
        })
        .join("\n");
      yield* emitSubagentAssistant(subagent, text, "replace", update.messageId);
    }
  });

  const projectSubagentTool = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    sessionId: string,
    toolCall:
      | AcpToolCallState
      | Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "tool_call_content_chunk" }>,
    projectedStatus?: ProjectedToolStatus,
    owner?: ActiveAcpTurn,
  ) {
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const key =
      sessionId === subagent.childSessionId
        ? `${nativeTaskId}:tool:${toolCall.toolCallId}`
        : `${nativeTaskId}:session:${sessionId}:tool:${toolCall.toolCallId}`;
    const context = subagent.toolState;
    const rootSessionId = yield* Ref.get(activeSessionId);
    subagent.toolSessionIds.set(key, sessionId);
    const previous = context.tools.get(key);
    if ("sessionUpdate" in toolCall) {
      if (toolCall.content.type !== "content") return;
      const text = acpContentBlockDisplayText(toolCall.content.content);
      if (text === undefined || text.length === 0) return;
      toolCall = {
        toolCallId: toolCall.toolCallId,
        data: { content: appendToolContentText(previous?.data.content, text) },
      };
    }
    const merged = mergeToolCallState(previous, toolCall);
    projectedStatus ??= owner === undefined ? undefined : stoppedToolStatus(owner, merged);
    if (merged.status !== "failed") subagent.interruptedToolIds.delete(key);
    if (projectedStatus === "interrupted") subagent.interruptedToolIds.add(key);
    if (merged.status === "failed" && subagent.interruptedToolIds.has(key))
      projectedStatus = "interrupted";
    context.tools.set(key, merged);
    if (
      projectedStatus === undefined &&
      !shouldPersistToolUpdate(context, key, previous, merged, merged.status)
    )
      return;
    const mcpIdentity = extractMcpToolCallIdentity(merged, {
      embeddedTerminalCommands: [
        ...embeddedTerminalCommands(sessionId, toolCall.toolCallId),
        ...(rootSessionId === null
          ? []
          : embeddedTerminalCommands(rootSessionId, toolCall.toolCallId)),
      ],
    });
    const now = yield* DateTime.now;
    const status = projectedStatus ?? toolStatus(merged.status);
    const startedAt = context.toolStartedAt.get(key) ?? now;
    context.toolStartedAt.set(key, startedAt);
    const ordinal = resolveSubagentChildOrdinal(subagent, key);
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: providerTurnItemId(key),
        threadId: subagent.childThreadId,
        runId: null,
        nodeId: subagent.childRootNodeId,
        providerThreadId: subagent.task.providerThreadId,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: key, strength: "strong" },
        parentItemId: null,
        ordinal,
        status,
        title: merged.title ?? merged.kind ?? "Tool",
        startedAt,
        completedAt: completedAtForStatus(status, now),
        updatedAt: now,
        type: "dynamic_tool",
        ...(mcpIdentity === undefined
          ? {}
          : mcpToolPresentation({
              serverName: mcpIdentity.server,
              toolName: mcpIdentity.tool,
              source: unknownRecord(
                (
                  unknownRecord(unknownRecord(merged.data.rawOutput)?.result) ??
                  unknownRecord(merged.data.rawOutput)
                )?._meta,
              )?.source,
            })),
        toolName:
          mcpIdentity === undefined
            ? (merged.title ?? merged.kind ?? "Tool")
            : `${mcpIdentity.server}.${mcpIdentity.tool}`,
        input: merged.data.rawInput ?? null,
        output: merged.data.rawOutput ?? merged.data.content ?? null,
      },
    });
  });

  const terminalizeSubagentTools = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
    for (const [key, tool] of subagent.toolState.tools) {
      if (
        toolStatus(tool.status) !== "running" &&
        toolStatus(tool.status) !== "pending" &&
        toolStatus(tool.status) !== "waiting"
      )
        continue;
      const sessionId = subagent.toolSessionIds.get(key);
      if (sessionId !== undefined)
        yield* projectSubagentTool(
          subagent,
          sessionId,
          { ...tool, status: "failed" },
          "interrupted",
        );
    }
  });

  const projectSubagentTranscriptEntry = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    entry: AcpSubagentTranscriptEntry,
  ) {
    const fingerprint = acpSubagentTranscriptEntryFingerprint(entry);
    if (subagent.transcriptEntryFingerprints.get(entry.itemId) === fingerprint) {
      return false;
    }
    subagent.transcriptEntryFingerprints.set(entry.itemId, fingerprint);
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const nativeItemId = `${subagent.rootSessionId}:${nativeTaskId}:transcript:${entry.itemId}`;
    const now = yield* DateTime.now;
    const startedAt = subagent.transcriptStartedAt.get(entry.itemId) ?? entry.createdAt ?? now;
    subagent.transcriptStartedAt.set(entry.itemId, startedAt);
    const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
    const nativeItemRef = {
      driver,
      nativeId: nativeItemId,
      strength: "strong" as const,
    };

    switch (entry.kind) {
      case "reasoning": {
        if (entry.status === "running") {
          subagent.transcriptOpenEntries.set(entry.itemId, entry);
        } else {
          subagent.transcriptOpenEntries.delete(entry.itemId);
        }
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            runId: null,
            nodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: entry.status,
            title: entry.title ?? "Thinking",
            startedAt,
            completedAt: entry.status === "completed" ? now : null,
            updatedAt: now,
            type: "reasoning",
            text: entry.text,
            streaming: entry.status === "running",
          },
        });
        return true;
      }
      case "assistant_message": {
        const artifacts = makeSubagentConversationArtifacts({
          messageId: providerMessageId(nativeItemId),
          turnItemId: providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          rootNodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
          role: "assistant",
          text: entry.text,
          ordinal,
          now: entry.createdAt ?? now,
        });
        subagent.assistantMessages.set(nativeItemId, entry.text);
        subagent.assistantText = entry.text;
        yield* emitProviderEvent({
          type: "message.updated",
          driver,
          message: artifacts.message,
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: artifacts.turnItem,
        });
        return true;
      }
      case "user_message": {
        const artifacts = makeSubagentConversationArtifacts({
          senderThreadId: subagent.task.threadId,
          messageId: providerMessageId(nativeItemId),
          turnItemId: providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          rootNodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
          role: "user",
          text: entry.text,
          ordinal,
          now: entry.createdAt ?? now,
        });
        yield* emitProviderEvent({
          type: "message.updated",
          driver,
          message: artifacts.message,
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: artifacts.turnItem,
        });
        return true;
      }
      case "error": {
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            runId: null,
            nodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "failed",
            title: null,
            startedAt,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: makeProviderFailure({
              class: "provider_error",
              message: entry.message,
            }),
          },
        });
        return true;
      }
      case "tool": {
        const toolCall = entry.toolCall;
        const status = entry.projectedStatus ?? toolStatus(toolCall.status);
        if (status === "running" || status === "pending" || status === "waiting") {
          subagent.transcriptOpenEntries.set(entry.itemId, entry);
        } else {
          subagent.transcriptOpenEntries.delete(entry.itemId);
        }
        const completedAt = completedAtForStatus(status, now);
        const title = toolCall.title ?? null;
        const base = {
          id: providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          runId: null,
          nodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal,
          status,
          title,
          startedAt,
          completedAt,
          updatedAt: now,
        } as const;
        const rawInput = toolCall.data.rawInput;
        const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
        const changes = structuredFileChanges(toolCall);
        const path = changes[0]?.path ?? pathFromToolCall(toolCall);
        const diffText = acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
        const rawInputRecord = unknownRecord(rawInput);
        const inputVariant =
          typeof rawInputRecord?.variant === "string"
            ? rawInputRecord.variant.trim().toLowerCase()
            : "";
        const rawOutputRecord = unknownRecord(rawOutput);
        const outputCommand =
          typeof rawOutputRecord?.command === "string" && rawOutputRecord.command.trim().length > 0
            ? rawOutputRecord.command.trim()
            : undefined;
        const monitorCommand =
          (typeof rawInputRecord?.command === "string" && rawInputRecord.command.trim().length > 0
            ? rawInputRecord.command.trim()
            : undefined) ?? outputCommand;
        const outputIsBashResult =
          typeof rawOutputRecord?.type === "string" &&
          rawOutputRecord.type.trim().toLowerCase() === "bash" &&
          commandExitCode(rawOutput) !== undefined;
        const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
        const mcpIdentity = extractMcpToolCallIdentity(toolCall);
        const turnItem: OrchestrationV2TurnItem =
          mcpIdentity !== undefined
            ? {
                ...base,
                ...mcpToolPresentation({
                  serverName: mcpIdentity.server,
                  toolName: mcpIdentity.tool,
                  source: unknownRecord(
                    (unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta,
                  )?.source,
                }),
                type: "dynamic_tool",
                toolName: `${mcpIdentity.server}.${mcpIdentity.tool}`,
                input:
                  mcpIdentity.input ??
                  unknownRecord(rawInputRecord?.arguments) ??
                  rawInputRecord ??
                  {},
                ...(rawOutput === undefined ? {} : { output: acpMcpToolCallOutput(rawOutput) }),
              }
            : buildAcpStandardToolTurnItem({
                base,
                toolCall,
                status,
                title,
                rawInput,
                rawInputRecord,
                rawOutput,
                changes,
                path,
                diffText,
                monitorCommand,
                projectAsCommandExecution,
                inputVariant,
              });
        yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
        return true;
      }
    }
  });

  const subagentSiblings = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
    const selfNativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const active = yield* Ref.get(activeTurn);
    const carryover = yield* Ref.get(carryoverSubagents);
    const pool = [...(active?.subagents.values() ?? []), ...(carryover?.subagents ?? [])];
    const seen = new Set<string>([selfNativeId]);
    const siblings: Array<{
      readonly nativeTaskId: string;
      readonly title: string | null;
      readonly prompt: string;
    }> = [];
    for (const candidate of pool) {
      if (candidate.rootSessionId !== subagent.rootSessionId) continue;
      const nativeTaskId = candidate.task.nativeTaskRef?.nativeId ?? String(candidate.task.id);
      if (seen.has(nativeTaskId)) continue;
      seen.add(nativeTaskId);
      siblings.push({
        nativeTaskId,
        title: candidate.task.title,
        prompt: candidate.task.prompt,
      });
    }
    return siblings;
  });

  const drainSubagentTranscript = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    finalize: boolean,
  ) {
    const readTranscript = flavor.readSubagentTranscript;
    if (readTranscript === undefined) return false;
    return yield* subagent.transcriptDrainPermit.withPermit(
      Effect.gen(function* () {
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        const siblings = yield* subagentSiblings(subagent);
        const entries = yield* readTranscript({
          sessionId: subagent.rootSessionId,
          nativeTaskId,
          childSessionId: subagent.childSessionId,
          launch: { title: subagent.task.title, prompt: subagent.task.prompt },
          siblings,
          finalize,
        }).pipe(
          Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<AcpSubagentTranscriptEntry>)),
        );
        let changed = false;
        const seenIds = new Set<string>();
        for (const entry of entries) {
          seenIds.add(entry.itemId);
          if (yield* projectSubagentTranscriptEntry(subagent, entry)) {
            changed = true;
          }
        }
        if (entries.length > 0) {
          for (const entry of entries) {
            subagent.lastTranscriptEntryKinds.set(entry.childKey ?? "", entry.kind);
          }
        }
        if (finalize && subagent.transcriptOpenEntries.size > 0) {
          // Settle open entries that scrolled out of the transcript tail cap before finishing.
          for (const [itemId, openEntry] of subagent.transcriptOpenEntries) {
            if (seenIds.has(itemId)) continue;
            const settled: AcpSubagentTranscriptEntry =
              openEntry.kind === "reasoning"
                ? { ...openEntry, status: "completed" }
                : openEntry.kind === "tool"
                  ? {
                      ...openEntry,
                      toolCall: { ...openEntry.toolCall, status: "failed" },
                      projectedStatus: "interrupted",
                    }
                  : openEntry;
            if (yield* projectSubagentTranscriptEntry(subagent, settled)) {
              changed = true;
            }
            subagent.transcriptOpenEntries.delete(itemId);
          }
        }
        return changed;
      }),
    );
  });

  const stopSubagentTranscriptFollower = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
    const stop = subagent.transcriptFollowerStop;
    if (stop !== undefined) {
      yield* Deferred.succeed(stop, undefined).pipe(Effect.ignore);
    }
    const trailingStop = subagent.transcriptTrailingDrainStop;
    if (trailingStop !== undefined) {
      yield* Deferred.succeed(trailingStop, undefined).pipe(Effect.ignore);
    }
  });

  // Starts before the terminal status is emitted, so the run never sees it without this drain pending.
  const startSubagentTrailingTranscriptDrain = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
  ) {
    if (
      flavor.readSubagentTranscript === undefined ||
      subagent.transcriptTrailingDrainStarted ||
      (status !== "idle" && status !== "completed") ||
      subagentTranscriptRepliesSettled(subagent)
    ) {
      return;
    }
    subagent.transcriptTrailingDrainStarted = true;
    trailingTranscriptDrains.add(subagent);
    const stop = yield* Deferred.make<void>();
    subagent.transcriptTrailingDrainStop = stop;
    yield* Effect.gen(function* () {
      for (const pollMs of ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS) {
        const stopped = yield* Deferred.await(stop).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: Duration.millis(pollMs),
            orElse: () => Effect.succeed(false),
          }),
        );
        if (stopped) break;
        if (subagent.task.status !== "idle" && subagent.task.status !== "completed") break;
        const changed = yield* drainSubagentTranscript(subagent, true);
        if (changed && subagent.task.result === null && subagent.assistantText.length > 0) {
          const now = yield* DateTime.now;
          subagent.task = {
            ...subagent.task,
            result: subagent.assistantText,
            updatedAt: now,
          };
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
          });
        }
        if (subagentTranscriptRepliesSettled(subagent)) break;
      }
    }).pipe(
      Effect.ignoreCause,
      // Re-emitting the settled subagent makes the run re-check its pending work.
      Effect.ensuring(
        Effect.suspend(() => {
          trailingTranscriptDrains.delete(subagent);
          return emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
          });
        }).pipe(Effect.ignoreCause),
      ),
      Effect.forkIn(sessionScope),
    );
  });

  const startSubagentTranscriptFollower = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
  ) {
    if (flavor.readSubagentTranscript === undefined || subagent.transcriptFollowerStarted) {
      return;
    }
    subagent.transcriptFollowerStarted = true;
    const stop = yield* Deferred.make<void>();
    subagent.transcriptFollowerStop = stop;
    yield* Effect.gen(function* () {
      let idleStep = 0;
      while (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
        const changed = yield* drainSubagentTranscript(subagent, false);
        idleStep = changed ? 0 : Math.min(idleStep + 1, ACP_SUBAGENT_TRANSCRIPT_POLL_MS.length - 1);
        if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) break;
        const pollMs = ACP_SUBAGENT_TRANSCRIPT_POLL_MS[idleStep] ?? 5_000;
        const stopped = yield* Deferred.await(stop).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: Duration.millis(pollMs),
            orElse: () => Effect.succeed(false),
          }),
        );
        if (stopped) break;
      }
    }).pipe(Effect.ignoreCause, Effect.forkIn(sessionScope));
  });

  const emitSubagent = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
  ) {
    // Providers with cancellation detection already classify their subagent failures.
    const update: AcpAdapterV2SubagentUpdate =
      flavor.isCancelledToolCall === undefined &&
      context.interrupted &&
      reported.status === "failed"
        ? { ...reported, status: "interrupted" }
        : reported;
    // Hydration uses a new toolCallId but references the original child by subagent_id or task id.
    const existing =
      context.subagents.get(update.nativeTaskId) ??
      (update.childSessionId !== null
        ? context.subagentsBySessionId.get(update.childSessionId)
        : undefined);
    const updateIsTerminal = acpSubagentStatusIsTerminal(update.status);
    if (
      existing !== undefined &&
      acpSubagentStatusIsTerminal(existing.task.status) &&
      !updateIsTerminal
    ) {
      return;
    }
    if (
      existing !== undefined &&
      existing.task.status === update.status &&
      updateIsTerminal &&
      existing.terminalStatusProjected
    ) {
      return;
    }
    // Empty-prompt hydration must match existing lineage; only spawn ACKs can create it.
    if (existing === undefined) {
      const isHydrationOnly = update.prompt === "" && update.title === null;
      if (isHydrationOnly || update.suppressNormalTool === false) {
        return;
      }
    }
    const now = yield* DateTime.now;
    const nativeTaskId = existing?.task.nativeTaskRef?.nativeId ?? update.nativeTaskId;
    const nativeItemRef = {
      driver,
      nativeId: nativeTaskId,
      strength: "strong" as const,
    };
    const nodeId = existing?.task.id ?? providerNodeId(nativeTaskId);
    const childThreadId =
      existing?.childThreadId ??
      idAllocator.derive.subagentThread({
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        nativeThreadId: `${context.nativeThreadId}:task:${nativeTaskId}`,
      });
    const childRootNodeId =
      existing?.childRootNodeId ?? providerNodeId(`${nativeTaskId}:child-root`);
    const turnItemId = existing?.turnItemId ?? providerTurnItemId(nativeTaskId);
    const turnItemOrdinal =
      existing?.turnItemOrdinal ?? (yield* resolveItemOrdinal(context, nativeTaskId));
    const taskStatus = update.status;
    const task: OrchestrationV2Subagent = {
      ...(existing?.task ?? {
        id: nodeId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        parentNodeId: context.input.rootNodeId,
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: nativeItemRef,
        prompt: update.prompt,
        title: update.title,
        result: null,
        startedAt: now,
      }),
      model: update.model?.trim() || existing?.task.model || null,
      status: taskStatus,
      result: update.result ?? existing?.task.result ?? null,
      completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
      updatedAt: now,
    };
    const subagent: ActiveAcpSubagent = existing ?? {
      task,
      rootSessionId: context.nativeThreadId,
      childThreadId,
      childRootNodeId,
      turnItemId,
      turnItemOrdinal,
      providerTurnId: context.providerTurnId,
      parentProviderThreadId: context.input.providerThread.id,
      childSessionId: null,
      assistantText: "",
      assistantMessages: new Map(),
      pendingAssistantMessages: new Set(),
      childItemOrdinals: new Map(),
      nextChildOrdinal: 101,
      terminalStatusProjected: false,
      toolState: {
        tools: new Map(),
        toolUpdatesSkipped: new Map(),
        toolStartedAt: new Map(),
      },
      interruptedToolIds: new Set(),
      toolSessionIds: new Map(),
      transcriptEntryFingerprints: new Map(),
      transcriptStartedAt: new Map(),
      transcriptOpenEntries: new Map(),
      lastTranscriptEntryKinds: new Map(),
      transcriptDrainPermit: yield* Semaphore.make(1),
      transcriptFollowerStop: undefined,
      transcriptFollowerStarted: false,
      transcriptTrailingDrainStop: undefined,
      transcriptTrailingDrainStarted: false,
    };
    subagent.task = task;
    context.subagents.set(nativeTaskId, subagent);

    if (existing === undefined) {
      yield* emitProviderEvent({
        type: "app_thread.created",
        driver,
        appThread: makeSubagentChildThread({
          parentThread: context.input.appThread,
          childThreadId,
          parentNodeId: nodeId,
          activeProviderThreadId: null,
          providerInstanceId: context.input.modelSelection.instanceId,
          modelSelection: {
            ...context.input.modelSelection,
            model: task.model ?? context.input.modelSelection.model,
          },
          title: subagentThreadTitle({
            parentTitle: context.input.appThread.title,
            title: update.title,
            prompt: update.prompt,
            ordinal: context.subagents.size,
          }),
          now,
          createdBy: "agent",
          creationSource: "provider",
        }),
      });
      const promptNativeItemId = `${nativeTaskId}:prompt`;
      const promptArtifacts = makeSubagentConversationArtifacts({
        senderThreadId: context.input.threadId,
        messageId: providerMessageId(promptNativeItemId),
        turnItemId: providerTurnItemId(promptNativeItemId),
        threadId: childThreadId,
        rootNodeId: childRootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: promptNativeItemId, strength: "weak" },
        role: "user",
        text: update.prompt,
        ordinal: 100,
        now,
      });
      yield* emitProviderEvent({
        type: "message.updated",
        driver,
        message: promptArtifacts.message,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver,
        turnItem: promptArtifacts.turnItem,
      });
    }

    const childSessionId = update.childSessionId;
    if (childSessionId !== null && subagent.childSessionId === null) {
      subagent.childSessionId = childSessionId;
      context.subagentsBySessionId.set(childSessionId, subagent);
      const providerThread = makeProviderThread({
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        idAllocator,
        appThreadId: childThreadId,
        providerSessionId: input.providerSessionId,
        nativeThreadId: childSessionId,
        ...(deps.itemIdentityVersion === undefined
          ? {}
          : { itemIdentityVersion: deps.itemIdentityVersion }),
        forkedFrom: {
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
        },
        now,
      });
      subagent.task = { ...subagent.task, providerThreadId: providerThread.id };
      yield* Ref.update(providerThreadByNativeSessionId, (current) =>
        new Map(current).set(childSessionId, providerThread),
      );
      yield* emitProviderEvent({
        type: "provider_thread.updated",
        driver,
        providerThread: { ...providerThread, status: "idle" },
      });
      const buffered = context.pendingSubagentNotifications.get(childSessionId) ?? [];
      context.pendingSubagentNotifications.delete(childSessionId);
      yield* Effect.forEach(
        buffered,
        (notification) => projectSubagentNotification(subagent, notification, context),
        { concurrency: 1, discard: true },
      );
    }

    if (acpSubagentStatusIsTerminal(taskStatus)) {
      yield* stopSubagentTranscriptFollower(subagent);
      yield* drainSubagentTranscript(subagent, true);
      yield* startSubagentTrailingTranscriptDrain(subagent, taskStatus);
    }

    yield* flushSubagentAssistant(subagent);
    // A failed child's result explains the failure; it is not the child's reply.
    if (
      taskStatus !== "running" &&
      reported.status !== "failed" &&
      subagent.assistantText.length === 0 &&
      update.result !== null
    ) {
      yield* emitSubagentAssistant(subagent, update.result);
    }
    const result = update.result ?? subagent.task.result ?? (subagent.assistantText || null);
    subagent.task = {
      ...subagent.task,
      status: taskStatus,
      result,
      completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
      updatedAt: now,
    };
    const providerThreadId = subagent.task.providerThreadId;
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: nodeId,
        threadId: context.input.threadId,
        runId: subagent.task.runId,
        parentNodeId: subagent.task.parentNodeId,
        rootNodeId: subagent.task.parentNodeId,
        kind: "subagent",
        status: taskStatus,
        countsForRun: false,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
      },
    });
    yield* emitProviderEvent({
      type: "node.updated",
      driver,
      node: {
        id: childRootNodeId,
        threadId: childThreadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: childRootNodeId,
        kind: "root_turn",
        status: taskStatus,
        countsForRun: false,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
      },
    });
    yield* emitProviderEvent({ type: "subagent.updated", driver, subagent: subagent.task });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: subagent.task.runId,
        nodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: subagent.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: turnItemOrdinal,
        status: taskStatus,
        title: subagent.task.title,
        startedAt: subagent.task.startedAt,
        completedAt: subagent.task.completedAt,
        updatedAt: now,
        type: "subagent",
        subagentId: subagent.task.id,
        origin: "provider_native",
        driver,
        providerInstanceId: context.input.modelSelection.instanceId,
        childThreadId,
        prompt: subagent.task.prompt,
        result,
      },
    });
    if (acpSubagentStatusIsTerminal(taskStatus)) {
      subagent.terminalStatusProjected = true;
    } else {
      yield* startSubagentTranscriptFollower(subagent);
    }
  });

  const nativeChild = (sessionId: string) => {
    let child = nativeChildren.get(sessionId);
    if (child === undefined) {
      child = {
        parentSessionId: null,
        status: "running",
        result: null,
        delegationId: null,
        prompt: "",
        subagent: undefined,
        owner: undefined,
        pending: [],
      };
      nativeChildren.set(sessionId, child);
    }
    return child;
  };

  const setNativeChildState = Effect.fnUntraced(function* (
    child: AcpNativeChildSession,
    status: AcpNativeChildSession["status"],
    result: string | null,
  ) {
    if (child.status !== "running" && status === "running" && child.subagent !== undefined) {
      yield* flushSubagentAssistant(child.subagent);
      // A new execution replaces its result; live ownership transfers keep their progress.
      child.subagent.task = { ...child.subagent.task, result: null };
      child.subagent.assistantText = "";
      child.subagent.assistantMessages.clear();
      child.subagent.pendingAssistantMessages.clear();
    }
    child.status = status;
    child.result = result;
  });

  const nativeChildOwner = (sessionId: string): AcpNativeChildSession | undefined => {
    const visited = new Set<string>();
    let child = nativeChildren.get(sessionId);
    while (child !== undefined && !visited.has(sessionId)) {
      if (child.subagent !== undefined) return child;
      visited.add(sessionId);
      if (child.parentSessionId === null) return;
      sessionId = child.parentSessionId;
      child = nativeChildren.get(sessionId);
    }
  };

  const hasWorkingDescendant = (sessionId: string) => {
    for (const [id, child] of nativeChildren) {
      if (id === sessionId || child.status !== "running") continue;
      const visited = new Set<string>();
      let parent = child.parentSessionId;
      while (parent !== null && !visited.has(parent)) {
        if (parent === sessionId) return true;
        visited.add(parent);
        parent = nativeChildren.get(parent)?.parentSessionId ?? null;
      }
    }
    return false;
  };

  const publishNativeChildStatus = Effect.fnUntraced(function* (
    child: AcpNativeChildSession,
    status: AcpAdapterV2SubagentUpdate["status"],
  ) {
    const { subagent, owner } = child;
    if (subagent === undefined || owner === undefined) return;
    if (acpSubagentStatusIsTerminal(status)) yield* terminalizeSubagentTools(subagent);
    yield* emitSubagent(owner, {
      nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
      childSessionId: subagent.childSessionId,
      prompt: subagent.task.prompt,
      title: subagent.task.title,
      model: subagent.task.model,
      status,
      result: child.result,
    });
  });

  const syncNativeChildren = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
  ): Effect.fn.Return<void> {
    const rootSessionId = yield* Ref.get(activeSessionId);
    for (const [sessionId, child] of nativeChildren) {
      if (child.parentSessionId !== rootSessionId) continue;
      if (child.subagent === undefined && child.delegationId !== null) {
        const subagent = context.subagents.get(child.delegationId);
        if (subagent !== undefined) {
          child.subagent = subagent;
          child.owner = context;
          yield* emitSubagent(context, {
            nativeTaskId: child.delegationId,
            childSessionId: sessionId,
            prompt: subagent.task.prompt,
            title: subagent.task.title,
            model: subagent.task.model,
            status: "running",
            result: child.result,
          });
        }
      }
      const subagent = child.subagent;
      if (subagent === undefined) continue;
      const newDelegation =
        child.delegationId !== null &&
        child.delegationId !== subagent.task.nativeTaskRef?.nativeId &&
        !subagent.childItemOrdinals.has(`${sessionId}:prompt:${child.delegationId}`);
      if (newDelegation && child.status !== "running")
        yield* setNativeChildState(child, "running", null);
      const hasNativeWork = child.status === "running" || hasWorkingDescendant(sessionId);
      if (
        (hasNativeWork && acpSubagentStatusIsTerminal(subagent.task.status)) ||
        (child.owner !== context &&
          (child.owner?.finalizedStatus !== "completed" || newDelegation) &&
          (hasNativeWork || child.pending.length > 0))
      ) {
        // The ownership event precedes child tools so the old run can detach first.
        child.owner = context;
        subagent.task = {
          ...subagent.task,
          runId: context.input.runId,
          parentNodeId: context.input.rootNodeId,
          status: "running",
          completedAt: null,
        };
        subagent.providerTurnId = context.providerTurnId;
        subagent.turnItemOrdinal = yield* resolveItemOrdinal(
          context,
          subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
        );
        subagent.terminalStatusProjected = false;
        context.subagents.set(subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id, subagent);
        context.subagentsBySessionId.set(sessionId, subagent);
        yield* publishNativeChildStatus(child, "running");
        for (const [key, tool] of subagent.toolState.tools) {
          const toolSessionId = subagent.toolSessionIds.get(key);
          if (
            toolSessionId === undefined ||
            (toolStatus(tool.status) !== "running" && toolStatus(tool.status) !== "pending")
          )
            continue;
          subagent.toolState.toolUpdatesSkipped.delete(key);
          yield* projectSubagentTool(
            subagent,
            toolSessionId,
            tool,
            toolStatus(tool.status),
            context,
          );
        }
      }
      if (
        child.delegationId !== null &&
        child.delegationId !== subagent.task.nativeTaskRef?.nativeId
      ) {
        const nativeItemId = `${sessionId}:prompt:${child.delegationId}`;
        if (!subagent.childItemOrdinals.has(nativeItemId)) {
          const now = yield* DateTime.now;
          const artifacts = makeSubagentConversationArtifacts({
            senderThreadId: subagent.task.threadId,
            messageId: providerMessageId(nativeItemId),
            turnItemId: providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            rootNodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
            role: "user",
            text: child.prompt,
            ordinal: resolveSubagentChildOrdinal(subagent, nativeItemId),
            now,
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver,
            message: artifacts.message,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: artifacts.turnItem,
          });
        }
      }
    }
    for (const [sessionId, child] of nativeChildren) {
      const owner = nativeChildOwner(sessionId);
      if (owner?.owner !== context && owner?.owner?.finalizedStatus !== "completed") continue;
      for (const notification of child.pending.splice(0))
        yield* projectNativeChildFrame(notification);
      if (
        child.subagent?.childSessionId != null &&
        child.status !== "running" &&
        !hasWorkingDescendant(child.subagent.childSessionId)
      ) {
        yield* publishNativeChildStatus(child, child.status);
      }
    }
  });

  const projectNativeChildFrame = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ): Effect.fn.Return<void> {
    const child = nativeChild(notification.sessionId);
    const owner = nativeChildOwner(notification.sessionId);
    const subagent = owner?.subagent;
    if (
      subagent === undefined ||
      owner?.owner === undefined ||
      (owner.owner.finalized && owner.owner.finalizedStatus !== "completed") ||
      (acpSubagentStatusIsTerminal(subagent.task.status) && child.status === "running")
    ) {
      if (child.pending.length < 256) child.pending.push(notification);
      if (subagent !== undefined) {
        const root = yield* Ref.get(activeSessionId);
        if (root !== null) yield* deps.offerContinuationRun(root);
      }
      return;
    }
    const update = notification.update;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      for (const event of parseSessionUpdateEvent(notification).events) {
        if (event._tag === "ToolCallUpdated") {
          const tool = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
          yield* projectSubagentTool(
            subagent,
            notification.sessionId,
            tool,
            undefined,
            owner.owner,
          );
        }
      }
    } else {
      yield* projectSubagentNotification(subagent, notification, owner.owner);
    }
  });

  const followNativeChild = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
    context: ActiveAcpTurn | null,
  ): Effect.fn.Return<boolean> {
    if (!deps.followsAgentWorkState || flavor.extractSubagentSessionEvent === undefined)
      return false;
    const root = yield* Ref.get(activeSessionId);
    const event = flavor.extractSubagentSessionEvent(notification);
    if (event !== undefined) {
      if (yield* Ref.get(stoppedRunQuarantine)) return true;
      const child = nativeChild(event.childSessionId);
      child.parentSessionId = event.parentSessionId ?? child.parentSessionId;
      if (event.type === "state") {
        yield* setNativeChildState(child, event.status, event.result);
      } else {
        child.delegationId = event.delegationId;
        child.prompt = event.prompt;
      }
      if (context !== null) yield* syncNativeChildren(context);
      const owner = nativeChildOwner(event.childSessionId);
      if (owner?.subagent !== undefined && owner.owner !== undefined) {
        const sessionId = owner.subagent.childSessionId;
        if (owner.status !== "running" && sessionId !== null && !hasWorkingDescendant(sessionId)) {
          yield* publishNativeChildStatus(owner, owner.status);
        } else if (acpSubagentStatusIsTerminal(owner.subagent.task.status)) {
          if (context !== null) yield* syncNativeChildren(context);
          else if (root !== null) yield* deps.offerContinuationRun(root);
        }
      }
      return true;
    }
    if (
      notification.sessionId === root ||
      notification.sessionId === (yield* Ref.get(loadingSessionId))
    )
      return false;
    if (yield* Ref.get(stoppedRunQuarantine)) return true;
    const update = notification.update;
    if (update.sessionUpdate === "state_update") {
      const child = nativeChild(notification.sessionId);
      const unfinishedMessage =
        update.state === "idle" ? acpUnfinishedStopMessage(update.stopReason) : undefined;
      yield* setNativeChildState(
        child,
        update.state !== "idle"
          ? "running"
          : update.stopReason === "error" || unfinishedMessage !== undefined
            ? "failed"
            : update.stopReason === "cancelled"
              ? "cancelled"
              : "completed",
        update.state === "idle" ? (update.error?.message ?? unfinishedMessage ?? null) : null,
      );
    }
    if (context !== null) yield* syncNativeChildren(context);
    yield* projectNativeChildFrame(notification);
    const owner = nativeChildOwner(notification.sessionId);
    if (
      owner?.subagent?.childSessionId != null &&
      owner.status !== "running" &&
      !hasWorkingDescendant(owner.subagent.childSessionId)
    ) {
      yield* publishNativeChildStatus(owner, owner.status);
    }
    return true;
  });

  return {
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
  };
}
