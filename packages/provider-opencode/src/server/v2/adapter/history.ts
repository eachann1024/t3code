import { Session, SessionMessage } from "@opencode/client/effect";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as OpenCode2Client from "../OpenCode2Client.ts";
import type * as OpenCode2Server from "../OpenCode2Server.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { OPENCODE_PROVIDER } from "../../adapter.ts";
import { type ThreadState } from "./sessionTypes.ts";
import {
  ref,
  textOf,
  isWakeTurn,
  ACTIVE_CHECK_TIMEOUT,
  REQUEST_REPLY_TIMEOUT,
  promptOf,
  COMMAND_CURSOR,
} from "./protocol.ts";
import { type makeSessionRoster } from "./sessionRoster.ts";
import { type makeTurnCompletion } from "./turnCompletion.ts";

export const makeHistory = ({
  idAllocator,
  driver,
  input,
  getClient,
  threads,
  busy,
  lock,
  clearing,
  stagedReverts,
  hasBackground,
  finishTurn,
}: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly driver: typeof OPENCODE_PROVIDER;
  readonly input: Pick<
    Parameters<ProviderAdapter.ProviderAdapterV2["Service"]["openSession"]>[0],
    "providerSessionId" | "threadId"
  >;
  readonly getClient: () => OpenCode2Server.OpenCode2Connection["client"];
  readonly threads: Map<string, ThreadState>;
  readonly busy: Set<string>;
  readonly lock: Semaphore.Semaphore;
  readonly clearing: Map<string, Deferred.Deferred<void>>;
  readonly stagedReverts: Set<string>;
  readonly hasBackground: ReturnType<typeof makeSessionRoster>["hasBackground"];
  readonly finishTurn: ReturnType<typeof makeTurnCompletion>["finishTurn"];
}) => {
  // Background reports can wake sessions into history being cut; rollback must wait for them too.
  const ensureQuiet = Effect.fnUntraced(function* (sessionId: string, verb: "roll back" | "fork") {
    const state = threads.get(sessionId);
    // A stopped turn whose end was lost with the stream stays active here,
    // so OpenCode's own list decides whether it still runs.
    const stopped = state?.active?.interrupted === true ? state.active : undefined;
    const starts = state?.starts;
    const stillWorking = new ProviderAdapter.ProviderAdapterProtocolError({
      driver: OPENCODE_PROVIDER,
      detail: `Cannot ${verb} OpenCode session ${sessionId} while it is still working`,
    });
    const busyHere =
      state !== undefined &&
      ((stopped === undefined && (state.active !== undefined || busy.has(sessionId))) ||
        (verb === "roll back" && hasBackground(state)));
    const busyThere =
      !busyHere &&
      (state === undefined || state.unsettled || stopped !== undefined) &&
      sessionId in (yield* getClient().session.active().pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT)));
    if (busyHere || busyThere) return yield* stillWorking;
    if (state === undefined || stopped === undefined) return;
    yield* lock.withPermit(
      Effect.gen(function* () {
        // A run that started during the check may postdate OpenCode's answer.
        if (state.starts !== starts) return yield* stillWorking;
        if (state.active !== stopped) return;
        // Its end may still arrive late; unsettled swallows it and makes the next turn await its start.
        // OpenCode reported it idle, so any later start is a new run.
        state.unsettled = true;
        state.unsettledStarted = true;
        busy.delete(sessionId);
        yield* finishTurn(state, { status: "interrupted" });
      }),
    );
  });

  const cancelStrandedSteers = Effect.fnUntraced(function* (state: ThreadState) {
    const sessionID = Session.ID.make(state.sessionId);
    for (const inboxID of Array.from(state.strandedSteers)) {
      const cancelled = yield* getClient()
        .session.inbox.cancel({ sessionID, inboxID: SessionMessage.ID.make(inboxID) })
        .pipe(
          Effect.timeout(REQUEST_REPLY_TIMEOUT),
          Effect.tapCause((cause) =>
            Effect.logWarning("Could not take back an OpenCode steer.", cause),
          ),
          Effect.exit,
          Effect.map(Exit.isSuccess),
        );
      if (cancelled) state.strandedSteers.delete(inboxID);
    }
  });

  // OpenCode 2.0.18 executes even unstaged revert clears; wait so that end cannot settle a T3 turn.
  const clearRevert = Effect.fnUntraced(function* (sessionId: string) {
    const settled = yield* Deferred.make<void>();
    clearing.set(sessionId, settled);
    yield* getClient()
      .session.revert.clear({ sessionID: Session.ID.make(sessionId) })
      .pipe(
        Effect.andThen(Deferred.await(settled)),
        Effect.timeout(REQUEST_REPLY_TIMEOUT),
        Effect.ensuring(Effect.sync(() => clearing.delete(sessionId))),
      );
    stagedReverts.delete(sessionId);
  });

  // Failed/interrupted rollbacks must clear staged reverts before the next prompt commits them.
  // Leave files to T3 checkpoints; history-only rewinds must preserve them.
  const rollBackTo = Effect.fnUntraced(function* (sessionId: string, boundary: SessionMessage.ID) {
    const sessionID = Session.ID.make(sessionId);
    // Bound each step so unresponsive servers cannot hold the gate and block the next turn.
    yield* getClient()
      .session.revert.stage({ sessionID, messageID: boundary, files: false })
      .pipe(
        Effect.timeout(REQUEST_REPLY_TIMEOUT),
        Effect.andThen(
          getClient()
            .session.revert.commit({ sessionID })
            .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT)),
        ),
        Effect.onError(() =>
          clearRevert(sessionId).pipe(
            Effect.tapError(() => Effect.sync(() => stagedReverts.add(sessionId))),
            Effect.ignore({ log: true }),
          ),
        ),
      );
  });

  // Rollback must validate full history before native mutation; forks only need prompts.
  const userMessages = (sessionId: string, types?: ReadonlyArray<"user" | "synthetic">) =>
    Stream.fromIterable(types ?? [undefined]).pipe(
      Stream.flatMap((type) =>
        OpenCode2Client.paginate(
          {
            sessionID: Session.ID.make(sessionId),
            limit: 100,
            ...(type === undefined ? {} : { type }),
          },
          getClient().message.list,
        ),
      ),
      Stream.runCollect,
      Effect.map(
        (messages) =>
          new Set(
            messages.flatMap((message) =>
              message.type === "user" || message.type === "synthetic" ? [String(message.id)] : [],
            ),
          ),
      ),
    );

  const boundaryAfter = Effect.fnUntraced(function* (
    sessionId: string,
    turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
    providerThreadId: OrchestrationV2ProviderThread["id"],
    kept: OrchestrationV2ProviderTurn | undefined,
    operation: "fork" | "rollback",
  ) {
    const later = turns
      .filter(
        (turn) =>
          turn.providerThreadId === providerThreadId &&
          turn.ordinal > (kept?.ordinal ?? 0) &&
          !turn.promptDropped &&
          !isWakeTurn(turn),
      )
      .toSorted((left, right) => left.ordinal - right.ordinal);
    let prompts = operation === "rollback" ? yield* userMessages(sessionId) : undefined;
    for (const turn of later) {
      const id = turn.nativeTurnRef?.nativeId;
      if (id?.startsWith(COMMAND_CURSOR)) {
        const cursor = id.slice(COMMAND_CURSOR.length);
        const page = yield* getClient().message.list({
          sessionID: Session.ID.make(sessionId),
          ...(cursor ? { cursor } : { order: "asc" }),
          limit: 1,
        });
        return page.data[0]?.id ?? null;
      }
      prompts ??= yield* userMessages(sessionId, ["user", "synthetic"]);
      if (id && prompts.has(id)) return id;
      if (operation === "fork" || promptOf(turn) === undefined) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: OPENCODE_PROVIDER,
          detail: "T3 Code could not locate the exact turn boundary in this OpenCode conversation.",
        });
      }
    }
    return null;
  });

  const snapshotOf = Effect.fnUntraced(function* (
    providerThread: OrchestrationV2ProviderThread,
    sessionId: string,
  ) {
    const history = yield* OpenCode2Client.paginate(
      { sessionID: Session.ID.make(sessionId), order: "asc" as const, limit: 100 },
      getClient().message.list,
    ).pipe(Stream.runCollect);
    const snapshotAt = yield* DateTime.now;
    const messages = history.flatMap((message): Array<OrchestrationV2ConversationMessage> => {
      const text =
        message.type === "user"
          ? message.text
          : message.type === "assistant"
            ? textOf(message.content)
            : "";
      if (text.length === 0 || (message.type !== "user" && message.type !== "assistant")) {
        return [];
      }
      const createdAt = message.time.created;
      return [
        {
          createdBy: message.type === "user" ? "user" : "agent",
          creationSource: "provider",
          id: idAllocator.derive.messageFromProviderItem({
            driver,
            nativeItemId: message.id,
          }),
          threadId: providerThread.appThreadId ?? input.threadId,
          runId: null,
          nodeId: null,
          role: message.type,
          text,
          attachments: [],
          streaming: false,
          createdAt,
          updatedAt: createdAt,
        },
      ];
    });
    const lastUser = history.findLast((message) => message.type === "user")?.id;
    return {
      providerThread: {
        ...providerThread,
        providerSessionId: input.providerSessionId,
        nativeConversationHeadRef: lastUser === undefined ? null : ref(lastUser, "weak"),
        status: "idle" as const,
        updatedAt: snapshotAt,
      },
      messages,
      runtimeRequests: [],
    };
  });

  return { ensureQuiet, cancelStrandedSteers, clearRevert, rollBackTo, boundaryAfter, snapshotOf };
};
