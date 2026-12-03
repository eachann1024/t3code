import {
  type OrchestrationV2ConversationMessage,
  type ProviderDriverKind,
  type MessageId,
  type NodeId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { makeSubagentConversationArtifacts } from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type ActiveAcpTurn, type ActiveAcpSubagent } from "./sessionState.ts";
import {
  ACP_TEXT_FLUSH_INTERVAL,
  ACP_SUBAGENT_TEXT_FLUSH_INTERVAL,
  acpUnnamedTextEndsInsideCode,
  type ActiveTextSegment,
  type ActiveTextStream,
} from "./textSegments.ts";

export function makeSessionText(deps: {
  readonly driver: ProviderDriverKind;
  readonly sessionScope: Scope.Scope;
  readonly providerNodeId: (nativeItemId: string) => NodeId;
  readonly providerMessageId: (nativeItemId: string) => MessageId;
  readonly providerTurnItemId: (nativeItemId: string) => TurnItemId;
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
  readonly rememberSnapshotMessage: (
    message: OrchestrationV2ConversationMessage,
  ) => Effect.Effect<void>;
  readonly textStreamFor: (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
  ) => ActiveTextStream;
  readonly textEmissionPermit: Semaphore.Semaphore;
}) {
  const {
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
  } = deps;

  /**
   * Emits the stream's current segment. A `flushOf` call is a delayed
   * flush: it emits only while that segment is still current and has
   * unsent text. The permit keeps a flush from landing after the
   * segment's completed snapshot.
   */
  const emitTextSegment = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    completed: boolean,
    flushOf?: ActiveTextSegment,
  ) {
    const segment = textStreamFor(context, kind).current;
    if (segment === null) return;
    if (flushOf !== undefined && (segment !== flushOf || !segment.dirty)) return;
    yield* writeTextSegment(context, kind, segment, completed);
  }, textEmissionPermit.withPermit);

  const writeTextSegment = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    segment: ActiveTextSegment,
    completed: boolean,
  ) {
    // The node carries no text, so it changes only when the segment
    // opens and when it completes.
    const emitsNode = completed || !segment.emitted;
    segment.emitted = true;
    segment.dirty = false;
    // Read the text in the same step that clears `dirty`. Chunks keep
    // appending while this emission yields; each one marks the segment
    // dirty again and reaches the next flush or the close.
    const text = segment.text;
    const now = yield* DateTime.now;
    const ordinal = yield* resolveItemOrdinal(context, segment.nativeItemId);
    const nodeId = providerNodeId(segment.nativeItemId);
    const turnItemId = providerTurnItemId(segment.nativeItemId);
    const nativeItemRef = {
      driver,
      nativeId: segment.nativeItemId,
      strength: "weak" as const,
    };
    if (kind !== "user" && emitsNode) {
      yield* emitProviderEvent({
        type: "node.updated",
        driver,
        node: {
          id: nodeId,
          threadId: context.input.threadId,
          runId: context.input.runId,
          parentNodeId: context.input.rootNodeId,
          rootNodeId: context.input.rootNodeId,
          kind: kind === "assistant" ? "assistant_message" : "reasoning",
          status: completed ? "completed" : "running",
          countsForRun: false,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: segment.startedAt,
          completedAt: completed ? now : null,
        },
      });
    }
    if (kind !== "reasoning") {
      const messageId = providerMessageId(segment.nativeItemId);
      const messageNodeId = kind === "user" ? context.input.rootNodeId : nodeId;
      const message: OrchestrationV2ConversationMessage = {
        createdBy: kind === "user" ? "user" : "agent",
        creationSource: "provider",
        id: messageId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: messageNodeId,
        role: kind,
        text,
        attachments: [],
        streaming: !completed,
        createdAt: segment.startedAt,
        updatedAt: now,
      };
      yield* emitProviderEvent({ type: "message.updated", driver, message });
      yield* emitProviderEvent(
        kind === "user"
          ? {
              type: "turn_item.updated",
              driver,
              turnItem: {
                createdBy: "user",
                creationSource: "provider",
                id: turnItemId,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: messageNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef,
                parentItemId: null,
                ordinal,
                status: completed ? "completed" : "running",
                title: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
                updatedAt: now,
                type: "user_message",
                messageId,
                inputIntent: "turn_start",
                text,
                attachments: [],
              },
            }
          : {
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
                status: completed ? "completed" : "running",
                title: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
                updatedAt: now,
                type: "assistant_message",
                ...(segment.finalAnswer === true ? { phase: "final_answer" as const } : {}),
                messageId,
                text,
                streaming: !completed,
              },
            },
      );
      if (completed) yield* rememberSnapshotMessage(message);
      return;
    }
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
        status: completed ? "completed" : "running",
        title: null,
        startedAt: segment.startedAt,
        completedAt: completed ? now : null,
        updatedAt: now,
        type: "reasoning",
        text,
        streaming: !completed,
      },
    });
  });

  /**
   * Publishes a text change. A segment's first text emits at once so
   * live output starts immediately; later changes coalesce into one
   * snapshot per ACP_TEXT_FLUSH_INTERVAL. Closing the segment emits its
   * final text and makes a pending flush a no-op.
   */
  const publishTextSegment = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
  ) {
    const segment = textStreamFor(context, kind).current;
    if (segment === null) return;
    if (!segment.emitted) return yield* emitTextSegment(context, kind, false);
    if (segment.dirty) return;
    segment.dirty = true;
    yield* emitTextSegment(context, kind, false, segment).pipe(
      Effect.delay(ACP_TEXT_FLUSH_INTERVAL),
      Effect.forkIn(sessionScope),
    );
  });

  const closeTextStream = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
  ) {
    const stream = textStreamFor(context, kind);
    const segment = stream.current;
    if (segment === null) return;
    yield* emitTextSegment(context, kind, true);
    if (segment.sourceMessageId !== null) {
      stream.closedNamedSegments.set(segment.sourceMessageId, segment);
    }
    if (kind === "assistant") {
      const closing = context.closingAssistantSegments;
      const reopened = closing.findIndex((closed) => closed.nativeItemId === segment.nativeItemId);
      if (reopened !== -1) closing.splice(reopened, 1);
      closing.push(segment);
    }
    stream.current = null;
  });

  // A reply the agent continues past without a tool call (e.g. after a Stop hook) is
  // still an answer; only the run's last reply would survive the fold otherwise.
  const markClosingAssistantSegments = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    for (const segment of context.closingAssistantSegments.slice(0, -1)) {
      if (segment.finalAnswer === true) continue;
      segment.finalAnswer = true;
      yield* textEmissionPermit.withPermit(writeTextSegment(context, "assistant", segment, true));
    }
  });

  const closeTextStreams = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    yield* closeTextStream(context, "user");
    yield* closeTextStream(context, "reasoning");
    yield* closeTextStream(context, "assistant");
  });

  const closeTextStreamsForNewTool = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    for (const kind of ["assistant", "reasoning"] as const) {
      const segment = textStreamFor(context, kind).current;
      if (segment?.sourceMessageId == null && !acpUnnamedTextEndsInsideCode(segment?.text ?? "")) {
        yield* closeTextStream(context, kind);
      }
    }
    yield* closeTextStream(context, "user");
    context.closingAssistantSegments.length = 0;
  });

  const openTextSegment = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    sourceMessageId: string | null,
  ) {
    const stream = textStreamFor(context, kind);
    const closed =
      sourceMessageId === null ? undefined : stream.closedNamedSegments.get(sourceMessageId);
    // A new object, so a flush scheduled before the close stays a no-op.
    const segment: ActiveTextSegment =
      closed === undefined
        ? {
            nativeItemId:
              sourceMessageId === null
                ? `${context.nativeTurnId}:${kind}:${stream.nextSegment}`
                : `${context.nativeTurnId}:${kind}:message:${sourceMessageId}`,
            startedAt: yield* DateTime.now,
            sourceMessageId,
            text: "",
            emitted: false,
            dirty: false,
          }
        : { ...closed, emitted: false, dirty: false };
    if (closed === undefined) stream.nextSegment += 1;
    stream.current = segment;
    return segment;
  });

  const appendText = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    text: string,
    messageId?: string | null,
  ) {
    if (text.length === 0) return;
    for (const other of ["user", "reasoning", "assistant"] as const) {
      if (other !== kind) yield* closeTextStream(context, other);
    }
    const stream = textStreamFor(context, kind);
    const sourceMessageId = messageId || null;
    if (
      stream.current !== null &&
      sourceMessageId !== null &&
      stream.current.sourceMessageId !== null &&
      stream.current.sourceMessageId !== sourceMessageId
    ) {
      yield* closeTextStream(context, kind);
    }
    let segment = stream.current;
    if (segment === null) {
      segment = yield* openTextSegment(context, kind, sourceMessageId);
    } else if (segment.sourceMessageId === null && sourceMessageId !== null) {
      // Agents may omit the first messageId; retain projected identity until the first later id.
      segment.sourceMessageId = sourceMessageId;
    }
    segment.text += text;
    yield* publishTextSegment(context, kind);
  });

  const replaceText = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    text: string,
    messageId: string,
  ) {
    for (const other of ["user", "reasoning", "assistant"] as const) {
      if (other !== kind) yield* closeTextStream(context, other);
    }
    let segment = textStreamFor(context, kind).current;
    if (segment?.sourceMessageId !== messageId) {
      yield* closeTextStream(context, kind);
      segment = yield* openTextSegment(context, kind, messageId);
    }
    segment.text = text;
    yield* publishTextSegment(context, kind);
  });

  const emitSubagentAssistant = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    text: string,
    mode: "append" | "replace" = "append",
    messageId?: string | null,
  ) {
    if (text.length === 0 && mode === "append") return;
    const nativeItemId = `${subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id}:message:${messageId ?? "result"}`;
    const previous = subagent.assistantMessages.get(nativeItemId);
    const messageText = mode === "replace" ? text : `${previous ?? ""}${text}`;
    subagent.assistantMessages.set(nativeItemId, messageText);
    subagent.assistantText = messageText;
    if (mode === "append" && previous !== undefined) {
      if (subagent.pendingAssistantMessages.has(nativeItemId)) return;
      subagent.pendingAssistantMessages.add(nativeItemId);
      yield* writeSubagentAssistant(subagent, nativeItemId, true).pipe(
        Effect.delay(ACP_SUBAGENT_TEXT_FLUSH_INTERVAL),
        Effect.forkIn(sessionScope),
      );
      return;
    }
    subagent.pendingAssistantMessages.delete(nativeItemId);
    yield* writeSubagentAssistant(subagent, nativeItemId, false);
  });

  // Reads the pending set under the permit, so it also waits for a write in progress.
  const flushPendingSubagentAssistant = (subagent: ActiveAcpSubagent) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...subagent.pendingAssistantMessages],
        (nativeItemId) => writeSubagentAssistantUnlocked(subagent, nativeItemId, true),
        { discard: true },
      ),
    );

  const flushSubagentAssistant = (subagent: ActiveAcpSubagent) =>
    textEmissionPermit.withPermit(flushPendingSubagentAssistant(subagent));

  const writeSubagentAssistant = (
    subagent: ActiveAcpSubagent,
    nativeItemId: string,
    onlyIfPending: boolean,
  ) =>
    textEmissionPermit.withPermit(
      writeSubagentAssistantUnlocked(subagent, nativeItemId, onlyIfPending),
    );

  const writeSubagentAssistantUnlocked = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    nativeItemId: string,
    onlyIfPending: boolean,
  ) {
    if (onlyIfPending && !subagent.pendingAssistantMessages.delete(nativeItemId)) return;
    const text = subagent.assistantMessages.get(nativeItemId);
    if (text === undefined) return;
    const now = yield* DateTime.now;
    const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
    const artifacts = makeSubagentConversationArtifacts({
      messageId: providerMessageId(nativeItemId),
      turnItemId: providerTurnItemId(nativeItemId),
      threadId: subagent.childThreadId,
      rootNodeId: subagent.childRootNodeId,
      providerThreadId: subagent.task.providerThreadId,
      providerTurnId: null,
      nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
      role: "assistant",
      text,
      ordinal,
      now,
    });
    yield* emitProviderEvent({ type: "message.updated", driver, message: artifacts.message });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver,
      turnItem: artifacts.turnItem,
    });
  });

  return {
    markClosingAssistantSegments,
    closeTextStreams,
    closeTextStreamsForNewTool,
    appendText,
    replaceText,
    emitSubagentAssistant,
    flushPendingSubagentAssistant,
    flushSubagentAssistant,
  };
}
