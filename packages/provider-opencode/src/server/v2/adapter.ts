import * as Path from "effect/Path";
import * as Option from "effect/Option";
import {
  AbsolutePath,
  Agent,
  Form,
  Location,
  Permission,
  Session,
  SessionMessage,
  Skill,
} from "@opencode/client/effect";
import type * as Shell from "@opencode/schema/shell";
import {
  isOrchestrationV2WorkActive,
  parseGoalCommand,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ModelSelection,
  type ProviderInstanceId,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import type * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { causeErrorTag } from "@t3tools/shared/observability";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { OPENCODE_PROVIDER } from "../adapter.ts";
import {
  type EventOf,
  type ActiveTurn,
  type SubagentCall,
  type ThreadState,
  type PendingRequest,
  type ShellTask,
} from "./adapter/sessionTypes.ts";
import {
  t3McpServerName,
  userMcpServerPrefix,
  DECLINED,
  DISMISSED,
  declinedNote,
  formAnswer,
  approves,
  permissionGone,
  formGone,
} from "./adapter/sessionPolicy.ts";
export { t3McpServerName } from "./adapter/sessionPolicy.ts";
import {
  RECONNECT_ATTEMPTS,
  RECONNECT_DELAY,
  RECONCILE_TIMEOUT,
  RECONNECT_WAIT,
  isPermanentRecoveryError,
  whileAlive,
} from "./adapter/recoveryPolicy.ts";
import {
  OpenCode2ProviderCapabilities,
  ref,
  sessionIdOf,
  isContinuation,
  wakeTurnId,
  INTERRUPT_TIMEOUT,
  INVENTORY_TIMEOUT,
  ACTIVE_CHECK_TIMEOUT,
  CLEAR_PROMPT_REJECTIONS,
  OPENCODE_2_STILL_STOPPING,
  REQUEST_REPLY_TIMEOUT,
  deliver,
  turnPromptId,
  steerPromptId,
  COMMAND_CURSOR,
  isProviderAdapterError,
  modelRef,
  malformedModel,
  sameModel,
  agentFor,
  commandOf,
  skillMentions,
} from "./adapter/protocol.ts";
export { OPENCODE_2_STILL_STOPPING } from "./adapter/protocol.ts";
import { makeSessionRoster } from "./adapter/sessionRoster.ts";
import { makeSessionConfig } from "./adapter/sessionConfig.ts";
import { makeTurnProjection } from "./adapter/turnProjection.ts";
import { makeBackgroundTasks } from "./adapter/backgroundTasks.ts";
import { makeTurnCompletion } from "./adapter/turnCompletion.ts";
import { makeRuntimeRequests } from "./adapter/runtimeRequests.ts";
import { makeEventRouter } from "./adapter/eventRouter.ts";
import { makeRecovery } from "./adapter/recovery.ts";
import { makeHistory } from "./adapter/history.ts";

export const make = Effect.fn("OpenCode2Adapter.make")(function* (instanceId: ProviderInstanceId) {
  const server = yield* OpenCode2Server.OpenCode2Server;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const crypto = yield* Digest.Digest;
  const driver = OPENCODE_PROVIDER;
  let nativeGoalSupport: boolean | undefined;
  const mcpServerNameFor = (threadId: string) =>
    t3McpServerName(threadId).pipe(Effect.provideService(Digest.Digest, crypto));
  const userMcpPrefixFor = (threadId: string) =>
    userMcpServerPrefix(threadId).pipe(Effect.provideService(Digest.Digest, crypto));

  const borrow = Effect.gen(function* () {
    const lent = yield* Deferred.make<
      OpenCode2Server.OpenCode2Connection,
      OpenCodeRuntime.OpenCodeRuntimeError
    >();
    yield* server
      .withConnection((connection) =>
        Deferred.succeed(lent, connection).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(
        Effect.catch((error) => Deferred.fail(lent, error)),
        Effect.forkScoped,
      );
    return yield* Deferred.await(lent);
  });

  const openSession = Effect.fn("OpenCode2Adapter.openSession")(function* (
    input: Parameters<ProviderAdapter.ProviderAdapterV2["Service"]["openSession"]>[0],
    initial: {
      readonly connection: OpenCode2Server.OpenCode2Connection;
      readonly scope: Scope.Closeable;
    },
  ) {
    let connection = initial.connection;
    const supportsNativeGoals = () => compareSemverVersions(connection.version, "2.2.5") >= 0;
    nativeGoalSupport = supportsNativeGoals();
    let client = connection.client;
    const sessionScope = yield* Effect.scope;
    // Project config changes model limits; key by directory because this runtime serves all instance threads.
    const contextWindows = new Map<string, Map<string, number>>();
    const modelVariants = new Map<string, Map<string, ReadonlySet<string>>>();
    const directoryOf = (cwd: string | null | undefined) => cwd ?? host.paths.cwd;
    const windowOf = (cwd: string | null | undefined, model: string) =>
      contextWindows.get(directoryOf(cwd))?.get(model);
    const listedModelRef = (selection: ModelSelection, cwd: string | null | undefined) =>
      modelRef(selection, modelVariants.get(directoryOf(cwd))?.get(selection.model));
    const now = yield* DateTime.now;
    let session: OrchestrationV2ProviderSession = {
      id: input.providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: input.runtimePolicy.cwd ?? host.paths.cwd,
      model: input.modelSelection.model,
      capabilities: {
        ...OpenCode2ProviderCapabilities,
        turns: {
          ...OpenCode2ProviderCapabilities.turns,
          supportsNativeGoals: supportsNativeGoals(),
        },
      },
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
    const threads = new Map<string, ThreadState>();
    const childOwners = new Map<string, ThreadState>();
    const announced = new Map<string, EventOf<"session.created">["data"]>();
    const strays = new Map<string, ThreadState>();
    const busy = new Set<string>();
    const commandStarts = new Map<string, Deferred.Deferred<void>>();
    const pending = new Map<RuntimeRequestId, PendingRequest>();
    const lock = yield* Semaphore.make(1);
    const clearing = new Map<string, Deferred.Deferred<void>>();
    const stagedReverts = new Set<string>();
    const sessionGates = yield* KeyedLock.make<string>();
    const exclusive =
      (providerThread: OrchestrationV2ProviderThread) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) => {
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return effect;
        return sessionGates.withLock(sessionId, effect);
      };
    const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      Queue.offer(events, event).pipe(Effect.asVoid);
    const ownerOf = (sessionId: string) => childOwners.get(sessionId) ?? threads.get(sessionId);
    const markUnsettled = (state: ThreadState) => {
      state.unsettled = true;
      state.unsettledStarted = busy.has(state.sessionId);
    };

    const newThreadState = (
      sessionId: string,
      providerThread: OrchestrationV2ProviderThread,
      directory: string,
      subagent: ThreadState["subagent"],
    ): ThreadState => ({
      sessionId,
      providerThread,
      imageJobs: new Map(),
      goalRevision: 0,
      goalFresh: false,
      goalRefreshing: false,
      active: undefined,
      model: undefined,
      unsettled: false,
      unsettledStarted: false,
      starts: 0,
      directory,
      agent: "build",
      title: undefined,
      rules: undefined,
      policy: input.runtimePolicy,
      grants: [],
      calls: new Map(),
      subagent,
      wakes: [],
      reports: new Map(),
      stoppedChildren: new Set(),
      strandedSteers: new Set(),
      externalPrompts: new Map(),
      mcp: undefined,
      userMcp: [],
      instructions: undefined,
      sentAppContext: new Map(),
    });

    const shellInfo = new Map<string, Shell.Info>();
    const shells = new Map<string, ShellTask>();

    const setSessionStatus =
      /* Provider events include streaming deltas; avoid a span for each update. */
      Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null,
      ) {
        // The session is shared by every thread on this instance and is persisted
        // once per attached thread, so a repeat of the same state is not worth a write.
        if (session.status === status && session.lastError === lastError) return;
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({ type: "provider_session.updated", driver, providerSession: session });
      });

    const setStartupPhase = Effect.fnUntraced(function* (phase: string | undefined) {
      if (session.startupPhase === phase) return;
      const updatedAt = yield* DateTime.now;
      const { startupPhase: _reported, ...current } = session;
      session = { ...current, ...(phase === undefined ? {} : { startupPhase: phase }), updatedAt };
      yield* emit({ type: "provider_session.updated", driver, providerSession: session });
    });
    const {
      rootOf,
      sessionsOf,
      runningCalls,
      callsAttachedTo,
      callsAbove,
      requestTurn,
      heldLaunch,
      wakeLaunchingShell,
      owesWork,
      hasBackground,
      emitProviderThread,
      syncRoster,
      syncRosterAncestors,
    } = makeSessionRoster({
      driver,
      threads,
      busy,
      emit,
      ownerOf,
      shellInfo,
      shells,
    });

    const {
      goalHoldsTurn,
      updateGoal,
      readGoal,
      withReportedModel,
      readModels,
      readModelsOnce,
      rulesFor,
      writeRules,
      writeTitle,
      register,
      promptText,
      promptFiles,
      removeMcp,
      strandedUserMcp,
      prepareTurn,
    } = makeSessionConfig({
      instanceId,
      host,
      mcpSessions,
      fileSystem,
      mcpServerNameFor,
      userMcpPrefixFor,
      getConnection: () => connection,
      supportsNativeGoals,
      getClient: () => client,
      contextWindows,
      modelVariants,
      directoryOf,
      threads,
      lock,
      newThreadState,
      rootOf,
      emitProviderThread,
    });

    const {
      ordinalOf,
      emitText,
      emitDeliveredReport,
      emitExternalPrompt,
      emitTool,
      emitCompaction,
      emitRetry,
      updateRetry,
      retainedRequestsOf,
      emitProviderTurn,
      makeTurn,
    } = makeTurnProjection({
      idAllocator,
      mcpSessions,
      driver,
      mcpServerNameFor,
      pending,
      emit,
      rootOf,
      emitProviderThread,
      syncRosterAncestors,
    });

    const { fetchShellOutput, readShellOutput, emitShell, stopShell, recoverShells, imageReport } =
      makeBackgroundTasks({
        idAllocator,
        fileSystem,
        paths,
        driver,
        input,
        getConnection: () => connection,
        getClient: () => client,
        threads,
        lock,
        emit,
        ownerOf,
        sessionsOf,
        requestTurn,
        shellInfo,
        shells,
        wakeLaunchingShell,
        hasBackground,
        emitTool,
        syncRosterAncestors,
      });

    const {
      emitSubagent,
      attachChild,
      settleCall,
      startChildTurn,
      finishTurn,
      abandonRequest,
      forgetRequest,
      settleRequest,
    } = makeTurnCompletion({
      instanceId,
      idAllocator,
      driver,
      input,
      getClient: () => client,
      sessionScope,
      directoryOf,
      windowOf,
      getSession: () => session,
      threads,
      childOwners,
      announced,
      pending,
      emit,
      markUnsettled,
      newThreadState,
      rootOf,
      callsAttachedTo,
      callsAbove,
      emitProviderThread,
      setSessionStatus,
      ordinalOf,
      emitText,
      emitTool,
      emitCompaction,
      emitRetry,
      retainedRequestsOf,
      emitProviderTurn,
      makeTurn,
      syncRosterAncestors,
      withReportedModel,
      readModels,
      writeRules,
    });

    const { stopLeftoverRequests, onAsked } = makeRuntimeRequests({
      idAllocator,
      driver,
      input,
      getClient: () => client,
      threads,
      strays,
      pending,
      emit,
      ownerOf,
      markUnsettled,
      requestTurn,
      setSessionStatus,
      ordinalOf,
      finishTurn,
      abandonRequest,
    });

    const {
      sessionOfEvent,
      executionEnd,
      endExecution,
      endIfSettled,
      handleEvent,
      replay,
      discardWakes,
      stopStrays,
    } = makeEventRouter({
      idAllocator,
      continuationRequests,
      driver,
      supportsNativeGoals,
      goalHoldsTurn,
      getClient: () => client,
      sessionScope,
      threads,
      childOwners,
      announced,
      strays,
      busy,
      commandStarts,
      pending,
      lock,
      clearing,
      ownerOf,
      markUnsettled,
      rootOf,
      shellInfo,
      shells,
      heldLaunch,
      emitProviderThread,
      updateGoal,
      readGoal,
      ordinalOf,
      emitText,
      emitDeliveredReport,
      emitExternalPrompt,
      emitTool,
      emitCompaction,
      emitRetry,
      updateRetry,
      emitSubagent,
      syncRosterAncestors,
      readShellOutput,
      emitShell,
      withReportedModel,
      attachChild,
      settleCall,
      startChildTurn,
      finishTurn,
      settleRequest,
      onAsked,
      imageReport,
    });

    const { reconcile } = makeRecovery({
      getConnection: () => connection,
      getClient: () => client,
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
    });

    const {
      ensureQuiet,
      cancelStrandedSteers,
      clearRevert,
      rollBackTo,
      boundaryAfter,
      snapshotOf,
    } = makeHistory({
      idAllocator,
      driver,
      input,
      getClient: () => client,
      threads,
      busy,
      lock,
      clearing,
      stagedReverts,
      hasBackground,
      finishTurn,
    });

    // Terminal events are volatile; reconnects lose events and restarted servers cannot end lost executions.
    let streamFailure: string | undefined;
    let reconnected = yield* Deferred.make<void>();
    const failAll = Effect.fnUntraced(function* (message: string) {
      streamFailure = message;
      yield* Deferred.succeed(reconnected, undefined);
      for (const state of threads.values()) {
        const failure = makeProviderFailure({ message, class: "transport_error" });
        yield* finishTurn(state, { status: "failed", failure }, "broken");
      }
      for (const state of threads.values()) {
        for (const call of runningCalls(state)) yield* settleCall(call, "failed");
        for (const [jobID, job] of state.imageJobs) {
          if (job.status !== "running") continue;
          yield* imageReport(state, { text: message, metadata: { jobID, state: "error" } });
        }
        for (const wake of state.wakes.splice(0)) wake.dropped = true;
        state.reports.clear();
        yield* syncRosterAncestors(state);
      }
      yield* setSessionStatus("error", message);
      yield* Queue.end(events);
    });

    const reconnect = Effect.gen(function* () {
      // Release the borrow on every failure, including reconnect interruption, so spawned servers can idle-stop.
      const scope = yield* Scope.make();
      const { next, stream } = yield* Effect.gen(function* () {
        const next = yield* borrow.pipe(Effect.provideService(Scope.Scope, scope));
        const events = next.events.pipe(Effect.provideService(Scope.Scope, scope));
        return { next, stream: yield* whileAlive(next.processExit, events) };
      }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
      const previous = currentScope;
      connection = next;
      client = next.client;
      nativeGoalSupport = supportsNativeGoals();
      session = {
        ...session,
        capabilities: {
          ...session.capabilities,
          turns: { ...session.capabilities.turns, supportsNativeGoals: supportsNativeGoals() },
        },
      };
      currentScope = scope;
      yield* Scope.close(previous, Exit.void);
      // A restarted server forgot T3's MCP servers; the next turn adds them again.
      // The user's stay tracked for removal: a server that only dropped its stream still holds them.
      // The gap may have started a pending prompt unseen, so none may set a later wake's boundary.
      for (const state of threads.values()) {
        state.mcp = undefined;
        state.goalFresh = false;
        state.goalRefreshing = false;
        state.goalRevision += 1;
        for (const prompt of state.externalPrompts.values()) prompt.leads = false;
      }
      if (supportsNativeGoals()) {
        yield* Effect.forEach(
          [...threads.values()],
          (state) => readGoal(state).pipe(Effect.ignore({ log: true })),
          { concurrency: 4, discard: true },
        ).pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.ignore({ log: true }));
      }
      for (const state of threads.values()) {
        yield* recoverShells(state).pipe(Effect.ignore({ log: true }));
      }
      // An owned process's exit, rather than a read deadline, bounds recovery; the bounded retry
      // below then borrows a restarted server. HTTP waits stay outside the event lock so Stop can still settle.
      yield* next.processExit === undefined
        ? reconcile().pipe(Effect.timeout(RECONCILE_TIMEOUT))
        : whileAlive(next.processExit, reconcile());
      return stream;
    }).pipe(
      // Borrows and process exits stay bounded; only a live owned process is waited on above.
      Effect.retry({
        times: RECONNECT_ATTEMPTS - 1,
        schedule: Schedule.spaced(RECONNECT_DELAY),
        ...(connection.processExit === undefined
          ? {}
          : { while: (error: unknown) => !isPermanentRecoveryError(error) }),
      }),
    );

    let currentScope = initial.scope;
    yield* Effect.addFinalizer(() => Scope.close(currentScope, Exit.void));
    const follow = (
      stream: Stream.Stream<OpenCode2Client.OpenCode2StreamEvent, unknown>,
    ): Effect.Effect<void> =>
      stream.pipe(
        Stream.runForEach((event) =>
          lock.withPermit(
            Effect.gen(function* () {
              yield* handleEvent(event);
              if (
                event.type === "session.execution.started" ||
                event.type === "unreadable.execution.started" ||
                executionEnd(event.type) ||
                event.type === "unreadable.execution.ended" ||
                event.type === "session.inbox.enqueued" ||
                event.type === "session.inbox.delivered" ||
                event.type === "session.inbox.cancelled"
              ) {
                const sessionId = sessionOfEvent(event);
                const state = sessionId === undefined ? undefined : threads.get(sessionId);
                if (state !== undefined) yield* syncRosterAncestors(state);
              }
            }),
          ),
        ),
        Effect.exit,
        Effect.flatMap(() =>
          Effect.gen(function* () {
            streamFailure = "The OpenCode event stream was lost. Reconnecting.";
            yield* Effect.logWarning("Lost the OpenCode event stream; reconnecting.");
            yield* setStartupPhase("connecting");
            // Failures may contain URLs or response text; annotate only the tag and keep details in cause.
            const next = yield* reconnect.pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning(
                  "Could not reconnect to the OpenCode event stream; failing the session.",
                  cause,
                ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
              ),
              Effect.option,
              Effect.ensuring(setStartupPhase(undefined)),
            );
            if (next._tag === "None") {
              return yield* lock.withPermit(
                failAll("The OpenCode event stream was lost and could not reconnect."),
              );
            }
            streamFailure = undefined;
            const done = reconnected;
            reconnected = yield* Deferred.make<void>();
            yield* Deferred.succeed(done, undefined);
            return yield* follow(next.value);
          }),
        ),
      );
    // Subscribed before any session or prompt call, so no event of theirs is missed.
    yield* follow(
      yield* connection.events.pipe(Effect.provideService(Scope.Scope, currentScope)),
    ).pipe(Effect.forkScoped);

    yield* Effect.gen(function* () {
      const snapshots = yield* lock.withPermit(
        Effect.sync(() =>
          [...shells]
            .filter(([, shell]) => shell.running)
            .map(([id, shell]) => ({
              id,
              shell,
              cursor: shell.cursor,
              output: shell.output,
              directory: shell.state.directory,
            })),
        ),
      );
      yield* Effect.forEach(
        snapshots,
        (snapshot) =>
          fetchShellOutput(snapshot.id, snapshot).pipe(
            Effect.flatMap((next) =>
              lock.withPermit(
                Effect.gen(function* () {
                  const shell = shells.get(snapshot.id);
                  // An exit, Stop, or recovery may have consumed this cursor while the request was in flight.
                  if (
                    shell !== snapshot.shell ||
                    !shell.running ||
                    shell.cursor !== snapshot.cursor
                  )
                    return;
                  if (next.cursor <= shell.cursor) return;
                  Object.assign(shell, next);
                  yield* emitShell(snapshot.id, "running");
                }),
              ),
            ),
            Effect.ignore({ log: true }),
          ),
        { concurrency: 4, discard: true },
      );
    }).pipe(Effect.repeat(Schedule.spaced("2 seconds")), Effect.forkScoped);

    // External servers outlive T3; stop their turns before losing observation.
    if (connection.external) {
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [...threads].filter(([, state]) => state.active !== undefined),
          ([sessionId]) =>
            client.session
              .interrupt({ sessionID: Session.ID.make(sessionId) })
              .pipe(Effect.timeout("1 second"), Effect.ignore({ log: true })),
          { concurrency: 8, discard: true },
        ),
      );
    }
    yield* readModels(session.cwd);

    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [
          ...[...threads.values()].flatMap((state) => [
            ...(state.mcp === undefined ? [] : [state.mcp]),
            ...state.userMcp,
          ]),
          ...strandedUserMcp,
        ],
        removeMcp,
        { concurrency: 8, discard: true },
      ),
    );

    const beginTurn = Effect.fn("OpenCode2Adapter.beginTurn")(function* (
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      awaitingStart: boolean,
    ) {
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${state.sessionId}:attempt:${turnInput.attemptId}`;
      const providerTurn: OrchestrationV2ProviderTurn = {
        id: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
        providerThreadId: turnInput.providerThread.id,
        nodeId: turnInput.rootNodeId,
        runAttemptId: turnInput.attemptId,
        nativeTurnRef: ref(
          isContinuation(turnInput)
            ? wakeTurnId(state.sessionId, turnInput.attemptId)
            : turnPromptId(state.sessionId, turnInput.attemptId),
          "weak",
        ),
        ordinal: turnInput.providerTurnOrdinal,
        status: "running",
        startedAt,
        completedAt: null,
      };
      const turn = makeTurn(turnInput, providerTurn, { scope: "", awaitingStart });
      if (streamFailure !== undefined) {
        return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
          driver,
          providerSessionId: input.providerSessionId,
          cause: streamFailure,
        });
      }
      state.active = turn;
      state.sessionScopedBackground = false;
      yield* emitProviderTurn(turn, providerTurn);
      state.providerThread = {
        ...state.providerThread,
        status: "active",
        firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
        lastRunOrdinal: turnInput.runOrdinal,
        updatedAt: startedAt,
      };
      yield* emitProviderThread(state);
      yield* setSessionStatus("running", null);
      return turn;
    });

    // User prompts join running autonomous executions, taking ownership and replacing their continuation.
    const takeRunningWake = Effect.fnUntraced(function* (state: ThreadState) {
      const wake = state.wakes.at(-1);
      if (wake?.running !== true) return;
      state.wakes.pop();
      yield* replay(wake);
      for (const session of sessionsOf(state).toReversed()) yield* syncRoster(session);
      yield* syncRosterAncestors(state);
    });

    const runWake = Effect.fnUntraced(function* (
      state: ThreadState,
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    ) {
      yield* beginTurn(state, turnInput, false);
      yield* lock.withPermit(
        Effect.gen(function* () {
          const index = state.wakes.findIndex(
            (held) => held.messageId === turnInput.message.messageId,
          );
          if (index < 0) return yield* finishTurn(state, { status: "completed" });
          // Continuations cannot reorder; earlier wakes stranded by cancel or failed dispatch would pin the session.
          discardWakes(state, state.wakes.splice(0, index));
          yield* Effect.forkIn(stopStrays(state), sessionScope);
          const wake = state.wakes.shift()!;
          const turn = state.active;
          if (turn !== undefined && wake.after !== undefined) turn.before = wake.after;
          // Fork and rollback cut where its history begins.
          if (turn !== undefined && wake.first !== undefined) {
            turn.providerTurn = { ...turn.providerTurn, nativeTurnRef: ref(wake.first, "weak") };
          }
          if (wake.running) state.unsettled = false;
          yield* replay(wake);
          for (const session of sessionsOf(state).toReversed()) yield* syncRoster(session);
          yield* syncRosterAncestors(state);
        }),
      );
    });

    const stopBackground = Effect.fnUntraced(function* (state: ThreadState) {
      for (const [id, shell] of shells) {
        if (shell.running && sessionsOf(state).includes(shell.state))
          yield* lock.withPermit(stopShell(id)).pipe(Effect.ignore({ log: true }));
      }
      const calls = runningCalls(state).filter((call) => call.background);
      const callers = sessionsOf(state);
      // Ended subagent calls can run again to answer their own background reports.
      const followUps = callers.filter(
        (caller) =>
          caller.subagent !== undefined &&
          busy.has(caller.sessionId) &&
          !isOrchestrationV2WorkActive(caller.subagent.call.status),
      );
      // Child sessions are announced before call progress names them; use announcements to stop unnamed children.
      const announcedTo = (caller: ThreadState) =>
        [...announced.values()].flatMap((info) =>
          info.parentID === caller.sessionId ? [info.sessionID] : [],
        );
      const childrenOf = (call: SubagentCall) =>
        call.child === undefined ? announcedTo(call.state) : [call.child.sessionId];
      const children = new Map(
        calls.flatMap((call) => childrenOf(call).map((childId) => [childId, call.state] as const)),
      );
      const unreached = new Set<string>();
      for (const [childId, caller] of children) {
        caller.stoppedChildren.add(childId);
        const reached = yield* client.session
          .interrupt({ sessionID: Session.ID.make(childId) })
          .pipe(
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.timeout(INTERRUPT_TIMEOUT),
            Effect.tapCause((cause) =>
              Effect.logWarning("Could not stop an OpenCode subagent.", cause),
            ),
            Effect.exit,
            Effect.map(Exit.isSuccess),
          );
        if (!reached) unreached.add(childId);
      }
      for (const followUp of followUps) {
        yield* client.session
          .interrupt({ sessionID: Session.ID.make(followUp.sessionId) })
          .pipe(
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.timeout(INTERRUPT_TIMEOUT),
            Effect.ignore({ log: true }),
          );
      }
      yield* lock.withPermit(
        Effect.gen(function* () {
          for (const call of calls) {
            if (childrenOf(call).some((childId) => unreached.has(childId))) continue;
            yield* settleCall(call, "interrupted");
          }
          for (const caller of callers) {
            for (const report of caller.reports.values()) {
              caller.stoppedChildren.add(report.childId);
            }
          }
          const running = state.wakes.some((wake) => wake.running);
          discardWakes(state, state.wakes.splice(0));
          yield* syncRosterAncestors(state);
          if (running) {
            markUnsettled(state);
            yield* client.session
              .interrupt({ sessionID: Session.ID.make(state.sessionId) })
              .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
          }
        }),
      );
      yield* stopStrays(state);
    });

    const listSkills = (location: { readonly directory: string }) =>
      client.skill.list({ location }).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.map((list) => new Set<string>(list.data.map((skill) => skill.id))),
        Effect.orElseSucceed(() => new Set<string>()),
      );

    // A directory OpenCode is still scanning lists none or some of its skills.
    // OpenCode 2.2.5 answers its model list only once the scan has ended (observed, not documented).
    const skillsMentioned = Effect.fnUntraced(function* (
      location: { readonly directory: string },
      text: string,
    ) {
      const mentions = skillMentions(text);
      if (mentions.length === 0) return [];
      const known = yield* listSkills(location);
      if (mentions.some((name) => !known.has(name))) {
        yield* readModels(location.directory);
        for (const name of yield* listSkills(location)) known.add(name);
      }
      return mentions.filter((name) => known.has(name));
    });

    const submit = Effect.fnUntraced(function* (
      sessionId: string,
      turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      state: ThreadState,
      turn: ActiveTurn,
    ) {
      const sessionID = Session.ID.make(sessionId);
      const sending = () => {
        if (state.active !== turn || turn.interrupted) return false;
        turn.unsent = false;
        return true;
      };
      const finishControl = lock.withPermit(
        Effect.suspend(() =>
          state.active === turn ? finishTurn(state, { status: "completed" }) : Effect.void,
        ),
      );
      const text = turnInput.message.text.trim();
      const bare = turnInput.message.attachments.length === 0;
      const id = turnPromptId(sessionId, turnInput.attemptId);
      const goalCommand = supportsNativeGoals() ? parseGoalCommand(turnInput.message) : null;
      if (goalCommand?.type === "show") {
        if (!sending()) return;
        yield* readGoal(state);
        return yield* finishControl;
      }
      if (bare && text === "/compact") {
        if (!sending()) return;
        return yield* client.session.compact({ sessionID, id }).pipe(Effect.asVoid);
      }
      const location = { directory: turnInput.runtimePolicy.cwd ?? host.paths.cwd };
      const command = bare ? commandOf(text) : undefined;
      if (command !== undefined) {
        const commands = yield* client.command.list({ location }).pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.map((list) => list.data),
          Effect.orElseSucceed(() => []),
        );
        if (commands.some((entry) => entry.name === command.name)) {
          // session.command neither accepts nor returns our ID; record the preceding history boundary.
          const newest = yield* client.message.list({ sessionID, order: "desc", limit: 1 });
          const before = newest.data[0]?.id ?? null;
          if (!sending()) return;
          turn.before = before;
          if (newest.cursor.previous !== undefined || before === null) {
            turn.providerTurn = {
              ...turn.providerTurn,
              nativeTurnRef: ref(COMMAND_CURSOR + (newest.cursor.previous ?? ""), "weak"),
            };
          }
          if (goalCommand?.type === "pause" || goalCommand?.type === "clear") {
            // OpenCode rejects pausing or clearing a missing goal; Codex treats that as a no-op.
            yield* client.session.command({ sessionID, ...command }).pipe(
              Effect.catchIf(
                (error) =>
                  error._tag === "CommandExecutionError" && error.message === "No goal is set.",
                () => Effect.void,
              ),
            );
            return yield* finishControl;
          }
          // The reply waits for the whole execution, which may wait on a question this turn must answer.
          const commandStart = yield* Deferred.make<void>();
          commandStarts.set(sessionId, commandStart);
          const reply = yield* client.session.command({ sessionID, ...command }).pipe(
            Effect.tapCause((cause) =>
              Deferred.isDoneUnsafe(commandStart)
                ? Effect.logWarning("OpenCode command failed after it started.", cause)
                : Effect.void,
            ),
            Effect.exit,
            Effect.ensuring(
              Effect.sync(() => {
                if (commandStarts.get(sessionId) === commandStart) commandStarts.delete(sessionId);
              }),
            ),
            Effect.forkIn(sessionScope),
          );
          const replied = yield* Effect.raceFirst(
            Fiber.join(reply).pipe(Effect.asSome),
            Deferred.await(commandStart).pipe(Effect.as(Option.none())),
          );
          // Once started, the execution's events own the turn.
          if (Option.isNone(replied)) return;
          yield* replied.value;
          // A command that never prompts the model starts no execution, so no event ends its turn.
          const idle = () => state.active === turn && !busy.has(sessionId);
          if (!idle()) return;
          const active = yield* client.session
            .active()
            .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
          if (active._tag === "None") {
            return yield* Effect.logWarning("Could not check whether an OpenCode command started.");
          }
          if (sessionId in active.value) return;
          // An execution that already ended left history behind; its events may still trail this reply.
          const ran = yield* OpenCode2Client.paginate(
            { sessionID, order: "desc" as const, limit: 1 },
            client.message.list,
          ).pipe(
            Stream.takeWhile((message) => message.id !== before),
            Stream.filter(
              (message) =>
                message.type === "user" || message.type === "assistant" || message.type === "idle",
            ),
            Stream.runHead,
            Effect.timeout(ACTIVE_CHECK_TIMEOUT),
            Effect.option,
          );
          if (ran._tag === "None") {
            return yield* Effect.logWarning("Could not check whether an OpenCode command ran.");
          }
          if (ran.value._tag === "Some") return;
          return yield* lock.withPermit(
            Effect.suspend(() =>
              idle()
                ? endExecution(state, turn, {
                    status: turn.interrupted ? "interrupted" : "completed",
                  })
                : Effect.void,
            ),
          );
        }
      }
      const skills = yield* skillsMentioned(location, text);
      const files = yield* promptFiles(turnInput.message.attachments);
      const baseText = turnInput.resume ? "" : yield* promptText(turnInput);
      const unseenAppContext = ProviderAdapter.unseenAppContextEntries(
        turnInput.appContext,
        state.sentAppContext,
        turnInput.resume === true || turnInput.message.text.trimStart().startsWith("/"),
      );
      const messageText =
        unseenAppContext.length === 0
          ? baseText
          : `${unseenAppContext.map(ProviderAdapter.formatAppContextEntry).join("\n\n")}${baseText.length > 0 ? `\n\n${baseText}` : ""}`;
      if (!sending()) return;
      yield* client.session
        .prompt({
          sessionID,
          id,
          text: messageText,
          ...(files.length === 0 ? {} : { files }),
          ...(skills.length === 0
            ? {}
            : { skills: skills.map((id) => ({ id: Skill.ID.make(id) })) }),
        })
        .pipe(Effect.asVoid);
      for (const entry of unseenAppContext) state.sentAppContext.set(entry.key, entry.text);
      return;
    });

    const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      get providerSession() {
        return session;
      },
      events: Stream.fromQueue(events),
      // Idle release must wait for background children and held wakes after parent settlement.
      hasPendingBackgroundWork: Effect.sync(() => [...threads.values()].some(owesWork)),
      hasPendingBackgroundWorkForThread: (providerThread) =>
        Effect.sync(() => {
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          const state = nativeId == null ? undefined : threads.get(nativeId);
          return state !== undefined && hasBackground(state);
        }),
      getModelContextWindow: (selection, cwd) =>
        selection.instanceId === instanceId
          ? windowOf(cwd === undefined ? session.cwd : cwd, selection.model)
          : undefined,
      ensureThread: Effect.fn("OpenCode2Adapter.ensureThread")(
        function* (threadInput) {
          if (threadInput.existingProviderThread?.nativeThreadRef != null) {
            return yield* runtime.resumeThread({
              providerThread: threadInput.existingProviderThread,
              threadId: threadInput.threadId,
              modelSelection: threadInput.modelSelection,
              runtimePolicy: threadInput.runtimePolicy,
            });
          }
          yield* readModelsOnce(threadInput.runtimePolicy.cwd);
          const model = listedModelRef(threadInput.modelSelection, threadInput.runtimePolicy.cwd);
          if (model === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: malformedModel(threadInput.modelSelection.model),
            });
          }
          const directory = threadInput.runtimePolicy.cwd ?? host.paths.cwd;
          const policy = threadInput.runtimePolicy;
          const permissions = yield* rulesFor(
            { directory, agent: "build", grants: [] },
            policy,
            threadInput.threadId,
          );
          // A session created with a title is never titled by OpenCode's own model, so leave it unset.
          const created = yield* client.session.create({
            location: Location.PublicRef.make({ directory: AbsolutePath.make(directory) }),
            model,
            permissions,
          });
          const createdAt = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...(threadInput.existingProviderThread ?? {
              id: idAllocator.derive.providerThread({ driver, nativeThreadId: created.id }),
              driver,
              providerInstanceId: instanceId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt,
            }),
            providerSessionId: input.providerSessionId,
            nativeThreadRef: ref(created.id),
            nativeConversationHeadRef: null,
            status: "idle",
            updatedAt: createdAt,
          };
          const state = register(
            providerThread,
            {
              id: created.id,
              model: created.model,
              agent: created.agent,
              title: created.title,
              permissions,
            },
            directory,
          );
          state.policy = policy;
          return state.providerThread;
        },
        (effect, threadInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver,
                    threadId: threadInput.threadId,
                    cause,
                  }),
            ),
          ),
      ),
      resumeThread: Effect.fn("OpenCode2Adapter.resumeThread")(
        function* (threadInput) {
          const sessionId = yield* sessionIdOf(threadInput.providerThread);
          if (threadInput.runtimePolicy !== undefined) {
            yield* readModelsOnce(threadInput.runtimePolicy.cwd);
          }
          const native = yield* client.session.get({ sessionID: Session.ID.make(sessionId) });
          const providerThread: OrchestrationV2ProviderThread = {
            ...threadInput.providerThread,
            providerSessionId: input.providerSessionId,
            status: "idle",
            updatedAt: yield* DateTime.now,
          };
          const cwd = threadInput.runtimePolicy?.cwd;
          const loaded = threads.has(sessionId);
          const state = register(providerThread, native, cwd ?? native.location.directory);
          if (!loaded) yield* stopLeftoverRequests(state);
          if (!loaded && supportsNativeGoals()) {
            yield* readGoal(state).pipe(
              Effect.timeout(INVENTORY_TIMEOUT),
              Effect.ignore({ log: true }),
            );
          }
          if (!loaded) yield* recoverShells(state).pipe(Effect.ignore({ log: true }));
          yield* writeRules(state, threadInput.runtimePolicy ?? state.policy);
          if (cwd != null && native.location.directory !== cwd) {
            yield* client.session.move({
              sessionID: Session.ID.make(sessionId),
              directory: AbsolutePath.make(cwd),
            });
          }
          return state.providerThread;
        },
        (effect, threadInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver,
                    providerSessionId: input.providerSessionId,
                    providerThreadId: threadInput.providerThread.id,
                    cause,
                  }),
            ),
          ),
      ),
      compactThread: (turnInput) =>
        runtime.startTurn({ ...turnInput, message: { ...turnInput.message, text: "/compact" } }),
      resumeTurn: (input) => runtime.startTurn(ProviderAdapter.resumeTurnInput(input)),
      startTurn: Effect.fn("OpenCode2Adapter.startTurn")(
        function* (turnInput) {
          // Waited out before the session's gate, so a rollback or fork is not
          // held behind a reconnect.
          if (streamFailure !== undefined) {
            yield* Deferred.await(reconnected).pipe(Effect.timeout(RECONNECT_WAIT), Effect.ignore);
          }
          if (streamFailure !== undefined) {
            return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
              driver,
              providerSessionId: input.providerSessionId,
              cause: streamFailure,
            });
          }
          // Gate checks/setup so rollback/fork sees either no turn or the installed turn; prompt outside it.
          const started = yield* exclusive(turnInput.providerThread)(
            Effect.gen(function* () {
              const sessionId = yield* sessionIdOf(turnInput.providerThread);
              const state = threads.get(sessionId);
              if (state === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode session ${sessionId} is not registered`,
                });
              }
              if (state.active !== undefined) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode session ${sessionId} already has an active turn`,
                  reason: "previous_turn_active",
                });
              }
              if (isContinuation(turnInput)) return yield* runWake(state, turnInput);
              const afterUnsettled = state.unsettled;
              let stillStopping = false;
              if (state.unsettled) {
                const active = yield* client.session
                  .active()
                  .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT));
                stillStopping = sessionId in active;
                if (stillStopping) {
                  yield* client.session
                    .interrupt({ sessionID: Session.ID.make(sessionId) })
                    .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
                } else {
                  state.unsettled = false;
                }
              }
              const begin = beginTurn(state, turnInput, afterUnsettled);
              if (stillStopping) {
                yield* begin;
                return yield* finishTurn(state, {
                  status: "failed",
                  failure: makeProviderFailure({
                    message: OPENCODE_2_STILL_STOPPING,
                    class: "provider_error",
                  }),
                });
              }
              const model = listedModelRef(turnInput.modelSelection, turnInput.runtimePolicy.cwd);
              if (model === undefined) {
                yield* begin;
                return yield* finishTurn(state, {
                  status: "failed",
                  failure: makeProviderFailure({
                    message: malformedModel(turnInput.modelSelection.model),
                    class: "validation_error",
                  }),
                });
              }
              // Switch to the plan agent before writing rules to retain its own path allows.
              const agent = agentFor(turnInput);
              if (agent !== state.agent) {
                yield* client.session.switchAgent({
                  sessionID: Session.ID.make(sessionId),
                  agent: Agent.ID.make(agent),
                });
                state.agent = agent;
              }
              // Refresh stale mode rules; running subagent updates are best effort because they outlive this turn.
              yield* writeRules(state, turnInput.runtimePolicy);
              // A root thread's seed or generated title is left to OpenCode, which titles the session itself.
              if (
                turnInput.appThread.titleRenamed === true ||
                turnInput.appThread.lineage.parentThreadId !== null
              ) {
                yield* writeTitle(state, turnInput.appThread.title).pipe(
                  Effect.timeout(REQUEST_REPLY_TIMEOUT),
                  Effect.ignore({ log: true }),
                );
              }
              for (const call of runningCalls(state)) {
                if (call.child === undefined) continue;
                yield* writeRules(call.child, turnInput.runtimePolicy).pipe(
                  Effect.timeout(REQUEST_REPLY_TIMEOUT),
                  Effect.ignore({ log: true }),
                );
              }
              if (!sameModel(model, state.model)) {
                yield* client.session.switchModel({ sessionID: Session.ID.make(sessionId), model });
                state.model = model;
              }
              // Old undelivered steers would run first; failed rollback stages would commit on this prompt.
              yield* cancelStrandedSteers(state);
              if (stagedReverts.has(sessionId)) yield* clearRevert(sessionId);
              yield* prepareTurn(sessionId, state, turnInput);
              const turn = yield* begin;
              turn.unsent = true;
              yield* lock.withPermit(takeRunningWake(state));
              return { state, sessionId, turn };
            }),
          );
          if (started === undefined) return;
          const { state, sessionId, turn } = started;
          yield* submit(sessionId, turnInput, state, turn).pipe(
            // Forget externally deleted sessions so the next turn recreates them with handoff.
            Effect.catchTags({
              SessionNotFoundError: () =>
                finishTurn(
                  state,
                  {
                    status: "failed",
                    failure: makeProviderFailure({
                      message:
                        "The OpenCode session no longer exists. Send the message again to continue in a new session.",
                      class: "provider_error",
                    }),
                  },
                  "broken",
                ).pipe(Effect.andThen(Effect.sync(() => threads.delete(sessionId)))),
            }),
            Effect.tapError((cause) =>
              state.active === turn
                ? Effect.gen(function* () {
                    if (!CLEAR_PROMPT_REJECTIONS.has(cause._tag)) markUnsettled(state);
                    yield* finishTurn(state, {
                      status: "failed",
                      failure: makeProviderFailure({ cause, class: "provider_error" }),
                    });
                  })
                : Effect.void,
            ),
          );
        },
        (effect, turnInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
            ),
          ),
      ),
      steerTurn: Effect.fn("OpenCode2Adapter.steerTurn")(
        function* (steerInput) {
          const sessionId = yield* sessionIdOf(steerInput.providerThread);
          const state = threads.get(sessionId);
          const turn = state?.active;
          if (
            state === undefined ||
            turn === undefined ||
            turn.providerTurn.id !== steerInput.providerTurnId ||
            turn.interrupted
          ) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode turn ${steerInput.providerTurnId} is not active`,
            });
          }
          const inboxID = steerPromptId(sessionId, steerInput.message.messageId);
          if (turn.settledInbox.has(inboxID)) return;
          turn.steers.add(inboxID);
          state.strandedSteers.delete(inboxID);
          const { files, baseMessageText, skills } = yield* Effect.gen(function* () {
            const files = yield* promptFiles(steerInput.message.attachments);
            const baseMessageText = (yield* providerMessageTextWithAttachmentPaths({
              text: steerInput.message.text,
              attachments: steerInput.message.attachments,
              resolveAttachmentPath: host.resolveAttachmentPath,
              resolveExtractedTextPath: host.resolveExtractedTextPath,
            })).trim();
            const skills = yield* skillsMentioned(
              { directory: directoryOf(turn.input.runtimePolicy.cwd) },
              steerInput.message.text,
            );
            return { files, baseMessageText, skills };
          }).pipe(
            Effect.onInterrupt(() =>
              lock.withPermit(
                Effect.gen(function* () {
                  turn.steers.delete(inboxID);
                  state.strandedSteers.delete(inboxID);
                  if (state.active === turn) yield* endIfSettled(state, turn);
                }),
              ),
            ),
          );
          if (state.active !== turn || turn.interrupted) {
            yield* lock.withPermit(
              Effect.gen(function* () {
                turn.steers.delete(inboxID);
                // Stop may have stranded this steer, but it never reached OpenCode.
                state.strandedSteers.delete(inboxID);
                if (state.active === turn) {
                  if (turn.interrupted && turn.heldEnd !== undefined) {
                    turn.heldEnd = { status: "interrupted" };
                  }
                  yield* endIfSettled(state, turn);
                }
              }),
            );
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode turn ${steerInput.providerTurnId} is not active`,
            });
          }
          const unseenAppContext = ProviderAdapter.unseenAppContextEntries(
            steerInput.appContext,
            state.sentAppContext,
            steerInput.message.text.trimStart().startsWith("/"),
          );
          const messageText =
            unseenAppContext.length === 0
              ? baseMessageText
              : `${unseenAppContext.map(ProviderAdapter.formatAppContextEntry).join("\n\n")}${baseMessageText.length > 0 ? `\n\n${baseMessageText}` : ""}`;
          yield* client.session
            .prompt({
              sessionID: Session.ID.make(sessionId),
              id: inboxID,
              text: messageText,
              ...(files.length === 0 ? {} : { files }),
              ...(skills.length === 0
                ? {}
                : { skills: skills.map((id) => ({ id: Skill.ID.make(id) })) }),
              delivery: "steer",
            })
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  for (const entry of unseenAppContext) {
                    state.sentAppContext.set(entry.key, entry.text);
                  }
                }),
              ),
              Effect.tapError((cause) =>
                lock.withPermit(
                  Effect.gen(function* () {
                    turn.steers.delete(inboxID);
                    if (!CLEAR_PROMPT_REJECTIONS.has(cause._tag)) state.strandedSteers.add(inboxID);
                    if (state.active === turn) yield* endIfSettled(state, turn);
                  }),
                ),
              ),
            );
        },
        (effect, steerInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptTurn: Effect.fn("OpenCode2Adapter.interruptTurn")(
        function* (interruptInput) {
          const sessionId = yield* sessionIdOf(interruptInput.providerThread);
          const state = threads.get(sessionId);
          if (state === undefined) return;
          const turn = state.active;
          // User Stop must end background children and their report execution; steering leaves them running.
          if (interruptInput.requestRuntimeRestart === true) yield* stopBackground(state);
          if (turn === undefined || turn.providerTurn.id !== interruptInput.providerTurnId) {
            return;
          }
          turn.interrupted = true;
          const reply = yield* client.session
            .interrupt({ sessionID: Session.ID.make(sessionId) })
            .pipe(
              Effect.timeoutOption(INTERRUPT_TIMEOUT),
              Effect.tapError(() =>
                Effect.sync(() => {
                  turn.interrupted = false;
                }),
              ),
            );
          if (reply._tag === "None") {
            if (state.active !== turn) return;
            // The turn stays open: its tools may still run, and the user decides whether to Force stop.
            return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: OPENCODE_PROVIDER,
              providerThreadId: interruptInput.providerThread.id,
              providerTurnId: interruptInput.providerTurnId,
              timeoutMs: INTERRUPT_TIMEOUT,
            });
          }
          // Recovery may hold the terminal event behind a blocked history read.
          if (reply.value.interrupted && streamFailure !== undefined) {
            return yield* lock.withPermit(
              Effect.gen(function* () {
                if (state.active !== turn) return;
                markUnsettled(state);
                yield* finishTurn(state, { status: "interrupted" });
              }),
            );
          }
          // Stop between steer executions retracts pending steers and skips any run they already started.
          if (!reply.value.interrupted && state.active === turn && turn.heldEnd !== undefined) {
            markUnsettled(state);
            yield* lock.withPermit(finishTurn(state, { status: "interrupted" }));
            return yield* cancelStrandedSteers(state);
          }
          if (!reply.value.interrupted && state.active === turn && turn.unsent) {
            return yield* lock.withPermit(finishTurn(state, { status: "interrupted" }));
          }
          if (!reply.value.interrupted && state.active === turn) {
            turn.interrupted = false;
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode session ${sessionId} had nothing running to stop`,
            });
          }
        },
        (effect, interruptInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterInterruptError({
                    driver,
                    providerThreadId: interruptInput.providerThread.id,
                    providerTurnId: interruptInput.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      awaitBackgroundTasks: Effect.fn("OpenCode2Adapter.awaitBackgroundTasks")(
        function* ({ providerThread, taskIds, awaited }) {
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          const state = nativeThreadId == null ? undefined : threads.get(nativeThreadId);
          if (state === undefined) return { matched: [] };
          const sessions = sessionsOf(state);
          const matched = [...new Set(taskIds)].filter((taskId) => {
            const shell = shells.get(taskId);
            return shell === undefined
              ? wakeLaunchingShell(state, taskId) !== undefined
              : shell.running && sessions.includes(shell.state);
          });
          if (matched.length === 0) return { matched };
          for (const taskId of matched) {
            const shell = shells.get(taskId);
            if (shell === undefined) {
              const held = wakeLaunchingShell(state, taskId)!.awaited;
              if (awaited) held.add(taskId);
              else held.delete(taskId);
              continue;
            }
            shell.awaited = awaited;
            yield* syncRosterAncestors(shell.state);
          }
          return { matched };
        },
        (effect) => effect.pipe(lock.withPermit),
      ),
      stopTask: Effect.fn("OpenCode2Adapter.stopTask")(function* ({ providerThread, taskId }) {
        const shell = shells.get(taskId);
        const state =
          providerThread.nativeThreadRef == null
            ? undefined
            : threads.get(providerThread.nativeThreadRef.nativeId ?? "");
        if (state === undefined || shell === undefined || !sessionsOf(state).includes(shell.state))
          return;
        yield* lock.withPermit(stopShell(taskId)).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: "Could not stop the OpenCode shell.",
                cause,
              }),
          ),
        );
      }),
      unloadThread: Effect.fn("OpenCode2Adapter.unloadThread")(function* ({ providerThread }) {
        const nativeId = providerThread.nativeThreadRef?.nativeId;
        const state = nativeId == null ? undefined : threads.get(nativeId);
        if (
          nativeId == null ||
          state === undefined ||
          state.active !== undefined ||
          hasBackground(state)
        ) {
          return;
        }
        threads.delete(nativeId);
        for (const [child, owner] of childOwners) {
          if (owner !== state) continue;
          childOwners.delete(child);
          threads.delete(child);
        }
        if (state.mcp !== undefined) yield* removeMcp(state.mcp);
        strandedUserMcp.push(
          ...(yield* Effect.filter(
            state.userMcp,
            (mcp) => removeMcp(mcp).pipe(Effect.map((removed) => !removed)),
            { concurrency: 8 },
          )),
        );
      }),
      respondToRuntimeRequest: Effect.fn("OpenCode2Adapter.respondToRuntimeRequest")(
        function* (requestInput) {
          const entry = pending.get(requestInput.requestId);
          if (entry === undefined || entry.answering) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `No pending OpenCode request ${requestInput.requestId}`,
            });
          }
          const { decision, answers } = requestInput;
          const { native } = entry;
          if (native.type === "permission" && decision === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `OpenCode approval request ${requestInput.requestId} requires a decision`,
            });
          }
          entry.answering = true;
          // Native always grants persist in the asking subagent's project, not its parent's.
          const asker = threads.get(entry.sessionId) ?? entry.state;
          if (
            native.type === "permission" &&
            (decision === "acceptForSession" || decision === "acceptAlways")
          ) {
            const state = asker;
            for (const resource of native.save) {
              if (
                !state.grants.some(
                  (grant) => grant.action === native.action && grant.resource === resource,
                )
              ) {
                state.grants.push({ action: native.action, resource, effect: "allow" });
              }
            }
            yield* writeRules(state, rootOf(state).policy).pipe(Effect.ignore({ log: true }));
          }
          const sessionID = Session.ID.make(entry.sessionId);
          if (native.type === "permission" && decision === "decline") {
            yield* client.session
              .synthetic({
                sessionID,
                text: declinedNote(native.action, native.resources),
                delivery: "steer",
                resume: false,
              })
              .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT), Effect.ignore({ log: true }));
          }
          const delivered = yield* native.type === "permission"
            ? deliver(
                client.permission
                  .reply({
                    sessionID,
                    requestID: Permission.ID.make(native.id),
                    decision: decision !== undefined && approves(decision) ? "once" : "reject",
                    ...(decision === "decline" ? { message: DECLINED } : {}),
                  })
                  .pipe(Effect.catchTags(permissionGone)),
              )
            : deliver(
                (answers === undefined || decision === "decline" || decision === "cancel"
                  ? client.session.form.cancel({
                      sessionID: entry.sessionId,
                      formID: Form.ID.make(native.id),
                      // Without a message OpenCode aborts the step, and a background subagent never reports.
                      ...(asker.subagent === undefined ? {} : { message: DISMISSED }),
                    })
                  : client.session.form.reply({
                      sessionID: entry.sessionId,
                      formID: Form.ID.make(native.id),
                      answer: formAnswer(native.form, answers),
                    })
                ).pipe(Effect.catchTags(formGone)),
              );
          yield* forgetRequest(entry);
          if (!delivered) yield* abandonRequest(asker, "answer not delivered");
        },
        (effect, requestInput) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver,
                    requestId: requestInput.requestId,
                    cause,
                  }),
            ),
          ),
      ),
      readThreadSnapshot: Effect.fn("OpenCode2Adapter.readThreadSnapshot")(
        function* ({ providerThread }) {
          const sessionId = yield* sessionIdOf(providerThread);
          return yield* snapshotOf(providerThread, sessionId);
        },
        (effect, { providerThread }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
            ),
          ),
      ),
      rollbackThread: Effect.fn("OpenCode2Adapter.rollbackThread")(
        function* (rollbackInput) {
          const { providerThread, target } = rollbackInput;
          const sessionId = yield* sessionIdOf(providerThread);
          yield* ensureQuiet(sessionId, "roll back");
          if (!threads.has(sessionId)) {
            yield* runtime.resumeThread({ providerThread });
            yield* ensureQuiet(sessionId, "roll back");
          }
          const boundary = yield* boundaryAfter(
            sessionId,
            rollbackInput.providerThreadTurns,
            providerThread.id,
            target.type === "provider_turn" ? target.providerTurn : undefined,
            "rollback",
          );
          if (boundary !== null) {
            yield* rollBackTo(sessionId, SessionMessage.ID.make(boundary));
          }
          return yield* snapshotOf(providerThread, sessionId);
        },
        (effect, rollbackInput) =>
          effect.pipe(
            exclusive(rollbackInput.providerThread),
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver,
                    providerThreadId: rollbackInput.providerThread.id,
                    checkpointId: rollbackInput.target.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
      forkThread: Effect.fn("OpenCode2Adapter.forkThread")(
        function* (forkInput) {
          const source = forkInput.sourceProviderThread;
          const sourceId = yield* sessionIdOf(source);
          // Fork only quiet history; OpenCode otherwise copies partially written runs.
          yield* ensureQuiet(sourceId, "fork");
          const selected =
            forkInput.providerTurnId === undefined
              ? undefined
              : forkInput.sourceProviderTurns?.find((turn) => turn.id === forkInput.providerTurnId);
          if (forkInput.providerTurnId !== undefined && selected === undefined) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OPENCODE_PROVIDER,
              detail: `OpenCode fork boundary turn ${forkInput.providerTurnId} was not found`,
            });
          }
          const before =
            selected === undefined
              ? null
              : yield* boundaryAfter(
                  sourceId,
                  forkInput.sourceProviderTurns ?? [],
                  source.id,
                  selected,
                  "fork",
                );
          const forked = yield* client.session.fork({
            sessionID: Session.ID.make(sourceId),
            ...(before === null ? {} : { before: SessionMessage.ID.make(before) }),
          });
          const createdAt = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            id: idAllocator.derive.providerThread({ driver, nativeThreadId: forked.id }),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: forkInput.targetThreadId,
            ownerNodeId: forkInput.ownerNodeId ?? null,
            nativeThreadRef: ref(forked.id),
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: {
              providerThreadId: source.id,
              ...(forkInput.providerTurnId === undefined
                ? {}
                : { providerTurnId: forkInput.providerTurnId }),
            },
            createdAt,
            updatedAt: createdAt,
          };
          // Forks inherit source worktrees and skip initial resume; relocate to the destination now.
          const cwd = forkInput.runtimePolicy?.cwd;
          const state = register(providerThread, forked, cwd ?? forked.location.directory);
          yield* writeRules(state, forkInput.runtimePolicy ?? state.policy);
          if (cwd != null && forked.location.directory !== cwd) {
            yield* client.session.move({
              sessionID: Session.ID.make(forked.id),
              directory: AbsolutePath.make(cwd),
            });
          }
          return state.providerThread;
        },
        (effect, forkInput) =>
          effect.pipe(
            exclusive(forkInput.sourceProviderThread),
            Effect.mapError((cause) =>
              isProviderAdapterError(cause)
                ? cause
                : new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
            ),
          ),
      ),
    };
    return runtime;
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("OpencodeAdapter.getCapabilities")(function () {
      return Effect.succeed({
        ...OpenCode2ProviderCapabilities,
        turns: {
          ...OpenCode2ProviderCapabilities.turns,
          ...(nativeGoalSupport === undefined ? {} : { supportsNativeGoals: nativeGoalSupport }),
        },
      });
    }),
    planSelectionTransition: Effect.fn("OpencodeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    // The session borrows the instance's server for as long as it is open, so a
    // spawned server is not idle-stopped under a long tool call.
    openSession: Effect.fn("OpenCode2Adapter.borrowAndOpenSession")(
      function* (input) {
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
        const connection = yield* borrow.pipe(Effect.provideService(Scope.Scope, scope));
        return yield* openSession(input, { connection, scope });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
