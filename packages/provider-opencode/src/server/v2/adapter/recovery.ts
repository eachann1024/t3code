import { Session } from "@opencode/client/effect";
import { type RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as OpenCode2Client from "../OpenCode2Client.ts";
import type * as OpenCode2Server from "../OpenCode2Server.ts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { type ThreadState, type TurnTerminal, type PendingRequest } from "./sessionTypes.ts";
import { LOST_BACKGROUND } from "./recoveryPolicy.ts";
import { textOf, stringField, INVENTORY_TIMEOUT, promptOf } from "./protocol.ts";
import { type makeSessionRoster } from "./sessionRoster.ts";
import { type makeTurnProjection } from "./turnProjection.ts";
import { type makeTurnCompletion } from "./turnCompletion.ts";
import { type makeRuntimeRequests } from "./runtimeRequests.ts";
import { type makeBackgroundTasks } from "./backgroundTasks.ts";
import { type makeEventRouter } from "./eventRouter.ts";

export const makeRecovery = ({
  getConnection,
  getClient,
  sessionScope,
  threads,
  strays,
  busy,
  pending,
  lock,
  ownerOf,
  rootOf,
  sessionsOf,
  runningCalls,
  callsAbove,
  requestTurn,
  hasBackground,
  emitText,
  emitTool,
  emitRetry,
  updateRetry,
  syncRoster,
  settleCall,
  finishTurn,
  settleRequest,
  onAsked,
  imageReport,
  endExecution,
  discardWakes,
  stopStrays,
}: {
  readonly getConnection: () => OpenCode2Server.OpenCode2Connection;
  readonly getClient: () => OpenCode2Server.OpenCode2Connection["client"];
  readonly sessionScope: Scope.Scope;
  readonly threads: Map<string, ThreadState>;
  readonly strays: Map<string, ThreadState>;
  readonly busy: Set<string>;
  readonly pending: Map<RuntimeRequestId, PendingRequest>;
  readonly lock: Semaphore.Semaphore;
  readonly ownerOf: (sessionId: string) => ThreadState | undefined;
  readonly rootOf: ReturnType<typeof makeSessionRoster>["rootOf"];
  readonly sessionsOf: ReturnType<typeof makeSessionRoster>["sessionsOf"];
  readonly runningCalls: ReturnType<typeof makeSessionRoster>["runningCalls"];
  readonly callsAbove: ReturnType<typeof makeSessionRoster>["callsAbove"];
  readonly requestTurn: ReturnType<typeof makeSessionRoster>["requestTurn"];
  readonly hasBackground: ReturnType<typeof makeSessionRoster>["hasBackground"];
  readonly emitText: ReturnType<typeof makeTurnProjection>["emitText"];
  readonly emitTool: ReturnType<typeof makeTurnProjection>["emitTool"];
  readonly emitRetry: ReturnType<typeof makeTurnProjection>["emitRetry"];
  readonly updateRetry: ReturnType<typeof makeTurnProjection>["updateRetry"];
  readonly syncRoster: ReturnType<typeof makeSessionRoster>["syncRoster"];
  readonly settleCall: ReturnType<typeof makeTurnCompletion>["settleCall"];
  readonly finishTurn: ReturnType<typeof makeTurnCompletion>["finishTurn"];
  readonly settleRequest: ReturnType<typeof makeTurnCompletion>["settleRequest"];
  readonly onAsked: ReturnType<typeof makeRuntimeRequests>["onAsked"];
  readonly imageReport: ReturnType<typeof makeBackgroundTasks>["imageReport"];
  readonly endExecution: ReturnType<typeof makeEventRouter>["endExecution"];
  readonly discardWakes: ReturnType<typeof makeEventRouter>["discardWakes"];
  readonly stopStrays: ReturnType<typeof makeEventRouter>["stopStrays"];
}) => {
  const backfill = Effect.fnUntraced(function* (sessionId: string, state: ThreadState) {
    const turn = state.active;
    if (turn === undefined) return undefined;
    const promptId = promptOf(turn.providerTurn);
    const { before } = turn;
    if (promptId === undefined && before === undefined) return undefined;
    const start = before !== undefined ? before : promptId;
    const read = yield* OpenCode2Client.paginate(
      { sessionID: Session.ID.make(sessionId), order: "desc" as const, limit: 50 },
      getClient().message.list,
    ).pipe(
      Stream.takeUntil((message) => message.id === start),
      Stream.runCollect,
      Effect.catchTags({ SessionNotFoundError: () => Effect.succeed(null) }),
    );
    return yield* lock.withPermit(
      Effect.gen(function* () {
        if (state.active !== turn) return undefined;
        if (read === null) return { outcome: "missing" as const };
        // Without this turn's start in history, all retrieved turns are older.
        const found = start === null || read.at(-1)?.id === start;
        if (!found) return undefined;
        const recent = before !== undefined && before !== null ? read.slice(0, -1) : read;
        for (const message of recent) {
          if (message.type === "user" && turn.steers.delete(message.id)) {
            turn.settledInbox.add(message.id);
          }
        }
        const idle = recent.find((message) => message.type === "idle");
        const assistant = recent.find((message) => message.type === "assistant");
        if (assistant?.retry !== undefined) {
          // Snapshots omit when the retry was scheduled, so only its remaining delay is known.
          yield* updateRetry(
            state,
            turn,
            assistant.retry,
            DateTime.toEpochMillis(assistant.retry.at) -
              DateTime.toEpochMillis(yield* DateTime.now),
          );
        } else if (
          turn.retry !== undefined &&
          assistant !== undefined &&
          assistant.error === undefined &&
          assistant.content.length > 0
        ) {
          yield* emitRetry(state, turn, "completed");
          turn.retry = undefined;
        }
        for (const message of recent.toReversed()) {
          if (message.type !== "assistant" || state.active !== turn) continue;
          const ordinals = { text: 0, reasoning: 0 };
          for (const [index, part] of message.content.entries()) {
            if (part.type === "text" || part.type === "reasoning") {
              const block = { assistantMessageID: message.id, ordinal: ordinals[part.type]++ };
              // OpenCode saves a block's text only when the block ends, so the last block of a
              // response still streaming stays open and keeps the text that already arrived.
              const open =
                message.time.streamed === undefined && index === message.content.length - 1;
              yield* emitText(
                state,
                turn,
                block,
                part.type,
                (text) => (open && !part.text.startsWith(text) ? text : part.text),
                !open,
              );
              continue;
            }
            if (part.type !== "tool") continue;
            turn.closingText = undefined;
            if (!turn.tools.has(part.id)) {
              turn.tools.set(part.id, { name: part.name, input: {} });
              turn.startedAt.set(part.id, yield* DateTime.now);
            }
            const tool = turn.tools.get(part.id)!;
            if (typeof part.state.input === "object" && part.state.input !== null) {
              tool.input = part.state.input as Record<string, unknown>;
            }
            if (part.state.status === "completed") {
              yield* emitTool(state, turn, part.id, "completed", {
                output: textOf(part.state.content),
                files: part.state.content.flatMap((content) =>
                  content.type === "file" ? [content] : [],
                ),
                metadata: part.state.metadata,
              });
              if (
                ![...state.imageJobs.values()].some(
                  (job) => job.turn === turn && job.toolId === part.id,
                )
              )
                turn.tools.delete(part.id);
            } else if (part.state.status === "error") {
              yield* emitTool(state, turn, part.id, "failed", {
                output: part.state.error.message,
                metadata: part.state.metadata,
              });
              turn.tools.delete(part.id);
            } else {
              yield* emitTool(state, turn, part.id, "running");
            }
          }
        }
        return idle === undefined ? undefined : { outcome: idle.outcome };
      }),
    );
  });

  // Restarts retain the previous session.outcome; without an idle item, the lost execution was interrupted.
  const recoverImages = Effect.fn("OpenCode2Adapter.recoverImages")(function* (state: ThreadState) {
    if (![...state.imageJobs.values()].some((job) => job.status === "running")) return;
    yield* OpenCode2Client.paginate(
      { sessionID: Session.ID.make(state.sessionId), type: "synthetic" as const, limit: 100 },
      getClient().message.list,
    ).pipe(
      Stream.runForEach((message) =>
        message.type === "synthetic" &&
        stringField(message.metadata, "source") === "experimental_image_generate"
          ? imageReport(state, message)
          : Effect.void,
      ),
    );
    if (
      ![...state.imageJobs.values()].some((job) => job.status === "running") ||
      compareSemverVersions(getConnection().version, "2.2.6") < 0
    )
      return;
    const jobs = yield* getConnection().imageJobs(state.sessionId);
    for (const job of jobs) {
      if (job.status === "running") continue;
      yield* imageReport(state, {
        text: `Image generation ${job.status}. Output path: ${job.path} (${job.model}).`,
        metadata: { source: "experimental_image_generate", jobID: job.id, state: job.status },
      });
    }
  });

  const reconcile = Effect.fn("OpenCode2Adapter.reconcile")(function* () {
    // Read deepest sessions first; subagent turns end before their waiting parents.
    const running = [...threads]
      .filter(([, state]) => state.active !== undefined)
      .toSorted(([left], [right]) => callsAbove(right).length - callsAbove(left).length);
    const background = [...threads.values()].filter(
      (state) => state.subagent === undefined && hasBackground(state),
    );
    const marked = [...threads.values()].some((state) => state.unsettled);
    if (
      running.length === 0 &&
      background.length === 0 &&
      busy.size === 0 &&
      !marked &&
      strays.size === 0
    ) {
      return;
    }
    const active = { ...(yield* getClient().session.active()) };
    for (const sessionId of busy) if (!(sessionId in active)) busy.delete(sessionId);
    for (const state of threads.values()) {
      if (state.unsettled && !(state.sessionId in active)) state.unsettledStarted = true;
    }
    for (const childId of strays.keys()) if (!(childId in active)) strays.delete(childId);
    for (const [sessionId, state] of running) {
      const turn = state.active;
      if (turn === undefined) continue;
      turn.missedEvents = true;
      const ended = yield* backfill(sessionId, state);
      if (ended?.outcome === "missing") {
        delete active[Session.ID.make(sessionId)];
        busy.delete(sessionId);
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (state.active !== turn) return;
          if (sessionId in active) {
            turn.heldEnd = undefined;
            return;
          }
          if (ended?.outcome === "missing") {
            return yield* finishTurn(state, { status: "interrupted" }, "broken");
          }
          const terminal: TurnTerminal =
            ended?.outcome === "succeeded"
              ? { status: turn.interrupted ? "interrupted" : "completed" }
              : ended?.outcome === "failed"
                ? {
                    status: "failed",
                    failure: makeProviderFailure({
                      message:
                        "OpenCode ended the turn with an error while T3 Code was reconnecting.",
                      class: "provider_error",
                    }),
                  }
                : { status: "interrupted" };
          yield* endExecution(state, turn, terminal);
        }),
      );
    }
    for (const state of threads.values()) {
      yield* lock
        .withPermit(recoverImages(state).pipe(Effect.timeout(INVENTORY_TIMEOUT)))
        .pipe(Effect.ignore({ log: true }));
    }
    yield* lock.withPermit(
      Effect.gen(function* () {
        for (const state of background) {
          for (const call of runningCalls(state)) {
            const child = call.child?.sessionId;
            if (child === undefined || !(child in active)) {
              yield* settleCall(call, "interrupted", LOST_BACKGROUND);
            }
          }
          const sessions = sessionsOf(state);
          for (const session of sessions) {
            discardWakes(session, session.wakes.splice(0));
            session.reports.clear();
          }
          for (const session of sessions.toReversed()) yield* syncRoster(session);
        }
        // Stopped off the lock this reconcile holds; one still running waits for a Stop.
        for (const thread of new Set([...strays.values()].map(rootOf))) {
          yield* Effect.forkIn(stopStrays(thread), sessionScope);
        }
      }),
    );
    const listed = new Map<string, Set<string>>();
    for (const sessionId of Object.keys(active)) {
      const owner = ownerOf(sessionId);
      if (owner === undefined) continue;
      const turn = requestTurn(sessionId)?.turn;
      // Replies may settle during these reads; an older snapshot must not ask again.
      const known = new Set([...pending.values()].map((entry) => entry.native.id));
      const sessionID = Session.ID.make(sessionId);
      const [permissions, forms] = yield* Effect.all([
        getClient().permission.list({ sessionID }),
        getClient().session.form.list({ sessionID }),
      ]);
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (ownerOf(sessionId) !== owner || requestTurn(sessionId)?.turn !== turn) return;
          listed.set(sessionId, new Set([...permissions, ...forms].map((request) => request.id)));
          const shown = new Set([...pending.values()].map((entry) => entry.native.id));
          for (const request of permissions) {
            if (!shown.has(request.id) && !known.has(request.id))
              yield* onAsked({ type: "permission", request });
          }
          for (const form of forms) {
            if (!shown.has(form.id) && !known.has(form.id)) yield* onAsked({ type: "form", form });
          }
        }),
      );
    }
    yield* lock.withPermit(
      Effect.gen(function* () {
        for (const entry of Array.from(pending.values())) {
          if (listed.get(entry.sessionId)?.has(entry.native.id) !== true) {
            yield* settleRequest(entry, "cancelled");
          }
        }
      }),
    );
  });

  return { reconcile };
};
