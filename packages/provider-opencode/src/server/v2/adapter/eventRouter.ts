import { Session } from "@opencode/client/effect";
import type * as Shell from "@opencode/schema/shell";
import { type RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as OpenCode2Client from "../OpenCode2Client.ts";
import type * as OpenCode2Server from "../OpenCode2Server.ts";
import { readableProviderErrorMessage } from "../../providerErrorMessage.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { type OPENCODE_PROVIDER } from "../../adapter.ts";
import {
  type EventOf,
  type ActiveTurn,
  type SubagentCall,
  type Wake,
  type ThreadState,
  type TurnTerminal,
  type PendingRequest,
  type ShellTask,
} from "./sessionTypes.ts";
import {
  decodeGoal,
  textOf,
  stringField,
  reportOutcome,
  subagentOutput,
  claudeUsageLimit,
  isUsageLimit,
  INTERRUPT_TIMEOUT,
  INVENTORY_TIMEOUT,
  isOwnPrompt,
} from "./protocol.ts";
import { type makeSessionConfig } from "./sessionConfig.ts";
import { type makeSessionRoster } from "./sessionRoster.ts";
import { type makeTurnProjection } from "./turnProjection.ts";
import { type makeTurnCompletion } from "./turnCompletion.ts";
import { type makeBackgroundTasks } from "./backgroundTasks.ts";
import { type makeRuntimeRequests } from "./runtimeRequests.ts";

export const makeEventRouter = ({
  idAllocator,
  continuationRequests,
  driver,
  supportsNativeGoals,
  goalHoldsTurn,
  getClient,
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
}: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly continuationRequests: Context.Service.Shape<
    typeof ProviderContinuationRequests.ProviderContinuationRequests
  >;
  readonly driver: typeof OPENCODE_PROVIDER;
  readonly supportsNativeGoals: () => boolean;
  readonly goalHoldsTurn: ReturnType<typeof makeSessionConfig>["goalHoldsTurn"];
  readonly getClient: () => OpenCode2Server.OpenCode2Connection["client"];
  readonly sessionScope: Scope.Scope;
  readonly threads: Map<string, ThreadState>;
  readonly childOwners: Map<string, ThreadState>;
  readonly announced: Map<string, EventOf<"session.created">["data"]>;
  readonly strays: Map<string, ThreadState>;
  readonly busy: Set<string>;
  readonly commandStarts: Map<string, Deferred.Deferred<void>>;
  readonly pending: Map<RuntimeRequestId, PendingRequest>;
  readonly lock: Semaphore.Semaphore;
  readonly clearing: Map<string, Deferred.Deferred<void>>;
  readonly ownerOf: (sessionId: string) => ThreadState | undefined;
  readonly markUnsettled: (state: ThreadState) => void;
  readonly rootOf: ReturnType<typeof makeSessionRoster>["rootOf"];
  readonly shellInfo: Map<string, Shell.Info>;
  readonly shells: Map<string, ShellTask>;
  readonly heldLaunch: ReturnType<typeof makeSessionRoster>["heldLaunch"];
  readonly emitProviderThread: ReturnType<typeof makeSessionRoster>["emitProviderThread"];
  readonly updateGoal: ReturnType<typeof makeSessionConfig>["updateGoal"];
  readonly readGoal: ReturnType<typeof makeSessionConfig>["readGoal"];
  readonly ordinalOf: ReturnType<typeof makeTurnProjection>["ordinalOf"];
  readonly emitText: ReturnType<typeof makeTurnProjection>["emitText"];
  readonly emitDeliveredReport: ReturnType<typeof makeTurnProjection>["emitDeliveredReport"];
  readonly emitExternalPrompt: ReturnType<typeof makeTurnProjection>["emitExternalPrompt"];
  readonly emitTool: ReturnType<typeof makeTurnProjection>["emitTool"];
  readonly emitCompaction: ReturnType<typeof makeTurnProjection>["emitCompaction"];
  readonly emitRetry: ReturnType<typeof makeTurnProjection>["emitRetry"];
  readonly updateRetry: ReturnType<typeof makeTurnProjection>["updateRetry"];
  readonly emitSubagent: ReturnType<typeof makeTurnCompletion>["emitSubagent"];
  readonly syncRosterAncestors: ReturnType<typeof makeSessionRoster>["syncRosterAncestors"];
  readonly readShellOutput: ReturnType<typeof makeBackgroundTasks>["readShellOutput"];
  readonly emitShell: ReturnType<typeof makeBackgroundTasks>["emitShell"];
  readonly withReportedModel: ReturnType<typeof makeSessionConfig>["withReportedModel"];
  readonly attachChild: ReturnType<typeof makeTurnCompletion>["attachChild"];
  readonly settleCall: ReturnType<typeof makeTurnCompletion>["settleCall"];
  readonly startChildTurn: ReturnType<typeof makeTurnCompletion>["startChildTurn"];
  readonly finishTurn: ReturnType<typeof makeTurnCompletion>["finishTurn"];
  readonly settleRequest: ReturnType<typeof makeTurnCompletion>["settleRequest"];
  readonly onAsked: ReturnType<typeof makeRuntimeRequests>["onAsked"];
  readonly imageReport: ReturnType<typeof makeBackgroundTasks>["imageReport"];
}) => {
  let replaying: Wake | undefined;

  const offerWake = Effect.fnUntraced(function* (state: ThreadState, wake: Wake) {
    const route = state.providerThread.appThreadId;
    if (route === null || wake.messageId === undefined) return;
    const notification = backgroundWorkNotification(wake.reports);
    yield* continuationRequests.offer({
      threadId: route,
      providerThreadId: state.providerThread.id,
      driver,
      detail: wake.detail,
      messageId: wake.messageId,
      ...(notification === null ? {} : { notification }),
      dispatchIfCurrent: (dispatch) =>
        wake.dropped ? Effect.succeedNone : Effect.asSome(dispatch),
    });
  });

  const sessionOfEvent = (event: OpenCode2Client.OpenCode2StreamEvent) =>
    event.type === "unreadable.execution.ended" || event.type === "unreadable.execution.started"
      ? event.sessionID
      : event.type === "form.created"
        ? event.data.form.sessionID
        : "sessionID" in event.data && typeof event.data.sessionID === "string"
          ? event.data.sessionID
          : undefined;

  const executionEnd = (type: string) =>
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted";

  const startCall = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    toolId: string,
  ) {
    const nativeId = `${turn.scope}${toolId}`;
    const call: SubagentCall = {
      toolId,
      nativeId,
      state,
      turn,
      ordinal: ordinalOf(turn, nativeId),
      startedAt: yield* DateTime.now,
      prompt: "",
      title: null,
      agent: undefined,
      model: null,
      background: false,
      run: undefined,
      answer: undefined,
      child: undefined,
      status: "running",
      result: null,
      completedAt: null,
    };
    turn.usedSubagents = true;
    state.calls.set(toolId, call);
    yield* emitSubagent(call);
  });

  const onTurnEvent = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    event: OpenCode2Client.OpenCode2StreamEvent,
  ) {
    // OpenCode sends nothing when a retry goes through; the provider's first output marks it.
    if (
      turn.retry !== undefined &&
      (event.type === "session.text.started" ||
        event.type === "session.reasoning.started" ||
        event.type === "session.tool.input.started")
    ) {
      yield* emitRetry(state, turn, "completed");
      turn.retry = undefined;
    }
    switch (event.type) {
      case "session.text.started":
      case "session.reasoning.started":
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.text.ended":
      case "session.reasoning.ended": {
        const data = event.data;
        const kind = event.type.startsWith("session.text.") ? "text" : "reasoning";
        return yield* emitText(state, turn, data, kind, (text) =>
          "delta" in data ? text + data.delta : "text" in data ? data.text : text,
        );
      }
      case "session.tool.input.started":
        turn.closingText = undefined;
        if (event.data.name === "question") return;
        if (event.data.name === "subagent") return yield* startCall(state, turn, event.data.id);
        turn.tools.set(event.data.id, { name: event.data.name, input: {} });
        turn.startedAt.set(event.data.id, yield* DateTime.now);
        return yield* emitTool(state, turn, event.data.id, "running");
      case "session.tool.called": {
        const call = state.calls.get(event.data.id);
        if (call !== undefined) {
          const { input } = event.data;
          call.prompt = stringField(input, "prompt") ?? call.prompt;
          call.title = stringField(input, "description") ?? call.title;
          call.agent = stringField(input, "agent");
          call.model = stringField(input, "model") ?? call.model;
          call.background = input["background"] === true;
          return yield* emitSubagent(call);
        }
        const tool = turn.tools.get(event.data.id);
        if (tool !== undefined) tool.input = event.data.input;
        return yield* emitTool(state, turn, event.data.id, "running");
      }
      case "session.tool.progress": {
        const call = state.calls.get(event.data.id);
        const childId = stringField(event.data.metadata, "sessionID");
        if (call !== undefined && childId !== undefined) yield* attachChild(call, childId);
        return;
      }
      case "session.tool.success": {
        const call = state.calls.get(event.data.id);
        if (call !== undefined) {
          const childId = stringField(event.data.metadata, "sessionID");
          if (childId !== undefined) yield* attachChild(call, childId);
          // Background and joined-background calls return at launch; reports settle them.
          if (event.data.metadata?.["status"] === "running") {
            if (call.background) return;
            call.background = true;
            return yield* emitSubagent(call);
          }
          return yield* settleCall(call, "completed", subagentOutput(textOf(event.data.content)));
        }
        const shellId = stringField(event.data.metadata, "shellID");
        const tool = turn.tools.get(event.data.id);
        if (
          shellId !== undefined &&
          tool?.name === "shell" &&
          event.data.metadata?.["exit"] === undefined &&
          event.data.metadata?.["signal"] === undefined &&
          event.data.metadata?.["timeout"] !== true
        ) {
          shells.set(shellId, {
            state,
            turn,
            toolId: event.data.id,
            tool,
            command: stringField(tool.input, "command") ?? "Shell command",
            ...(replaying?.awaited.has(shellId) === true ? { awaited: true } : {}),
            running: true,
            output: "",
            cursor: 0,
          });
          const known = shellInfo.get(shellId);
          const ended = replaying?.ended.get(shellId);
          const tracked = shells.get(shellId)!;
          tracked.running =
            ended === undefined && (known === undefined || known.status === "running");
          yield* readShellOutput(shellId, !tracked.running).pipe(Effect.ignore({ log: true }));
          yield* emitShell(
            shellId,
            tracked.running
              ? "running"
              : (ended?.status ??
                  (known?.status === "killed"
                    ? "interrupted"
                    : known?.exit === 0
                      ? "completed"
                      : "failed")),
            ended?.exit ?? known?.exit,
          );
          if (ended !== undefined) shells.delete(shellId);
          yield* syncRosterAncestors(state);
          return;
        }
        if (shellId !== undefined) shellInfo.delete(shellId);
        const output = textOf(event.data.content);
        yield* emitTool(state, turn, event.data.id, "completed", {
          output,
          files: event.data.content.flatMap((part) => (part.type === "file" ? [part] : [])),
          metadata: event.data.metadata,
        });
        if (
          ![...state.imageJobs.values()].some(
            (job) => job.turn === turn && job.toolId === event.data.id,
          )
        )
          turn.tools.delete(event.data.id);
        return;
      }
      case "session.tool.failed": {
        const aborted = event.data.error.type === "aborted";
        const call = state.calls.get(event.data.id);
        if (call !== undefined) {
          return yield* settleCall(
            call,
            aborted ? "interrupted" : "failed",
            event.data.error.message,
          );
        }
        yield* emitTool(state, turn, event.data.id, aborted ? "interrupted" : "failed", {
          output: event.data.error.message,
          metadata: event.data.metadata,
        });
        turn.tools.delete(event.data.id);
        return;
      }
      case "session.compaction.started":
        turn.compaction = {
          nativeId: `${turn.providerTurn.id}:compaction:${turn.compactions++}`,
          startedAt: yield* DateTime.now,
        };
        return yield* emitCompaction(state, turn, "running");
      case "session.compaction.ended":
        state.sentAppContext.clear();
        return yield* emitCompaction(state, turn, "completed", event.data.text);
      case "session.compaction.failed":
        return yield* emitCompaction(state, turn, "failed");
      case "session.step.started":
        turn.startedSteps += 1;
        turn.models.add(`${event.data.model.providerID}/${event.data.model.id}`);
        return;
      case "session.step.ended":
      case "session.step.failed": {
        const tokens = event.data.tokens;
        if (tokens === undefined) return;
        turn.steps += 1;
        turn.lastStep = tokens;
        turn.usage.input += tokens.input + tokens.cache.read + tokens.cache.write;
        turn.usage.cached += tokens.cache.read;
        turn.usage.cacheWrite += tokens.cache.write;
        turn.usage.output += tokens.output + tokens.reasoning;
        turn.usage.reasoning += tokens.reasoning;
        return;
      }
      case "session.retry.scheduled":
        return yield* updateRetry(state, turn, event.data, event.data.at - event.created);
      case "session.execution.started":
        turn.heldEnd = undefined;
        return;
      case "session.execution.succeeded":
        return yield* endExecution(state, turn, {
          status: turn.interrupted ? "interrupted" : "completed",
        });
      case "session.execution.interrupted":
        return yield* endExecution(state, turn, { status: "interrupted" });
      case "session.execution.failed": {
        const { type, message, status, response } = event.data.error;
        return yield* endExecution(state, turn, {
          status: "failed",
          failure: makeProviderFailure({
            message: readableProviderErrorMessage(message, status, response?.body),
            code: type,
            class: isUsageLimit(event.data.error) ? "usage_limit" : "provider_error",
            resetAt: claudeUsageLimit(message)?.resetAt ?? null,
          }),
        });
      }
      default:
        return;
    }
  });

  const takeReports = Effect.fnUntraced(function* (state: ThreadState) {
    const delivered = [...state.reports.values()];
    state.reports.clear();
    const stopped =
      delivered.length > 0 && delivered.every((entry) => state.stoppedChildren.has(entry.childId));
    for (const entry of delivered) state.stoppedChildren.delete(entry.childId);
    if (stopped) {
      markUnsettled(state);
      yield* getClient()
        .session.interrupt({ sessionID: Session.ID.make(state.sessionId) })
        .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
    }
    return { delivered, stopped };
  });

  const onWake = Effect.fnUntraced(function* (state: ThreadState) {
    const { delivered, stopped } = yield* takeReports(state);
    if (stopped) return;
    const route = state.providerThread.appThreadId;
    // History begins at whichever OpenCode queued first: a report or another client's prompt.
    // A prompt leads only this wake, so one dropped undelivered cannot move a later boundary.
    const leading = [...state.externalPrompts].find(([, prompt]) => prompt.leads)?.[0];
    for (const prompt of state.externalPrompts.values()) prompt.leads = false;
    const wake: Wake = {
      messageId:
        route === null
          ? undefined
          : yield* idAllocator.allocate.message({ threadId: route, ordinal: 0 }),
      events: [],
      running: true,
      reports: delivered.map((entry) => entry.report),
      detail: delivered.length === 0 ? null : delivered.map((entry) => entry.text).join("\n\n"),
      dropped: false,
      after: delivered.at(-1)?.inboxId,
      first: leading ?? delivered[0]?.inboxId,
      children: new Set(),
      awaited: new Set(),
      ended: new Map(),
    };
    state.wakes.push(wake);
    yield* Effect.logInfo("OpenCode started a turn on its own; asking for a continuation.", {
      providerThreadId: state.providerThread.id,
    });
    yield* offerWake(state, wake);
  });

  const onReport = Effect.fnUntraced(function* (
    state: ThreadState,
    inboxId: string,
    payload: {
      readonly text: string;
      readonly description?: string | undefined;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    },
  ) {
    if (stringField(payload.metadata, "source") === "shell") {
      const id = stringField(payload.metadata, "shellID");
      const shell = id === undefined ? undefined : shells.get(id);
      if (shell !== undefined && shell.state !== state) return;
      state.reports.set(inboxId, {
        inboxId,
        childId: id ?? inboxId,
        text: payload.text,
        report: {
          kind: "command",
          label: shell?.command ?? payload.description,
          outcome: reportOutcome(stringField(payload.metadata, "state")),
        },
      });
      if (id !== undefined && shell === undefined) {
        const outcome = reportOutcome(stringField(payload.metadata, "state"));
        const known = shellInfo.get(id);
        const exit = known?.exit;
        // A known exit outranks the report, which says "completed" for a timeout.
        heldLaunch(state, id)?.ended.set(id, {
          status:
            known !== undefined && known.status !== "running"
              ? known.status === "killed"
                ? "interrupted"
                : exit === 0
                  ? "completed"
                  : "failed"
              : outcome === "failed"
                ? "failed"
                : outcome === "cancelled"
                  ? "interrupted"
                  : "completed",
          ...(exit === undefined ? {} : { exit }),
        });
      }
      if (id !== undefined && shell?.stopping !== true) {
        if (shell?.running === true && shell.state === state) {
          yield* readShellOutput(id, true).pipe(Effect.ignore({ log: true }));
          shell.running = false;
          const outcome = reportOutcome(stringField(payload.metadata, "state"));
          yield* emitShell(
            id,
            outcome === "failed" ? "failed" : outcome === "cancelled" ? "interrupted" : "completed",
          );
        }
        shells.delete(id);
        shellInfo.delete(id);
      }
      return;
    }
    if (stringField(payload.metadata, "source") === "experimental_image_generate") {
      return yield* imageReport(state, payload);
    }
    const childId = stringField(payload.metadata, "childID");
    if (stringField(payload.metadata, "source") !== "subagent" || childId === undefined) return;
    strays.delete(childId);
    const open = [...state.calls.values()].filter(
      (candidate) => candidate.child?.sessionId === childId,
    );
    const output = subagentOutput(payload.text);
    const started = open
      .flatMap((candidate) =>
        candidate.run === undefined ? [] : [{ call: candidate, run: candidate.run }],
      )
      .sort((a, b) => a.run - b.run);
    // The report names only the child, and reports arrive in order. So it belongs to the oldest
    // open run, unless that run ended with a different text: then its own report is lost.
    const next = started.find(
      (candidate) => candidate.call.answer === undefined || candidate.call.answer === output,
    );
    const written = next?.call.answer === output ? next.run : undefined;
    const call = written === undefined ? open[0] : next?.call;
    const calls =
      call?.run === undefined
        ? open.slice(0, 1)
        : open.filter((candidate) => candidate.run === call.run);
    const lost = started.flatMap((candidate) =>
      written !== undefined && candidate.run < written ? [candidate.call] : [],
    );
    const outcome = reportOutcome(stringField(payload.metadata, "state"));
    state.reports.set(inboxId, {
      inboxId,
      childId,
      text: payload.text,
      report: {
        kind: "subagent",
        label: call?.title ?? stringField(payload.metadata, "description"),
        childThreadId: call?.child?.subagent?.appThread.id,
        outcome,
      },
    });
    const status = state.stoppedChildren.has(childId)
      ? "interrupted"
      : outcome === "failed"
        ? "failed"
        : outcome === "cancelled"
          ? "cancelled"
          : "completed";
    for (const each of lost) yield* settleCall(each, "completed", each.answer);
    for (const each of calls) yield* settleCall(each, status, output);
  });

  const holderOf = (sessionId: string) => {
    const own = threads.get(sessionId);
    if (own !== undefined) return own.wakes.at(-1)?.running === true ? own : undefined;
    const parent = announced.get(sessionId)?.parentID;
    const holder = parent === undefined ? undefined : threads.get(parent);
    return holder !== undefined && holder.active === undefined && holder.wakes.length > 0
      ? holder
      : undefined;
  };

  // Undelivered steers start another execution owned by this turn; Stop starts nothing.
  const endExecution = Effect.fnUntraced(function* (
    state: ThreadState,
    turn: ActiveTurn,
    end: TurnTerminal,
  ) {
    if (end.status === "completed" && (turn.steers.size > 0 || goalHoldsTurn(state))) {
      turn.heldEnd = end;
      // OpenCode can pause a goal without telling this server, such as another process's
      // restart sweep, so confirm the goal is still active before waiting on it.
      if (goalHoldsTurn(state) && !state.goalRefreshing) yield* refreshGoal(state);
      return;
    }
    yield* finishTurn(state, end);
  });

  const endIfSettled = (state: ThreadState, turn: ActiveTurn) =>
    turn.heldEnd !== undefined && turn.steers.size === 0 && !goalHoldsTurn(state)
      ? finishTurn(state, turn.heldEnd)
      : Effect.void;

  // Holds a goal turn until OpenCode's goal is read again; a failed read releases it.
  const refreshGoal = Effect.fnUntraced(function* (state: ThreadState) {
    state.goalFresh = false;
    state.goalRefreshing = true;
    state.goalRevision += 1;
    const revision = state.goalRevision;
    yield* Effect.forkIn(
      readGoal(state).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.catch(() =>
          Effect.logWarning("Could not refresh OpenCode goal state.").pipe(Effect.as(false)),
        ),
        Effect.flatMap((applied) =>
          lock.withPermit(
            Effect.gen(function* () {
              if (state.goalRevision === revision) state.goalRefreshing = false;
              // A newer goal event or a reconnect's read owns settlement now.
              else if (!applied) return;
              if (state.active !== undefined) yield* endIfSettled(state, state.active);
            }),
          ),
        ),
      ),
      sessionScope,
    );
  });

  const handleEvent = Effect.fnUntraced(function* (event: OpenCode2Client.OpenCode2StreamEvent) {
    if (event.type === "shell.created") {
      const sessionId = stringField(event.data.info.metadata, "sessionID");
      if (sessionId !== undefined && ownerOf(sessionId) !== undefined) {
        shellInfo.set(event.data.info.id, event.data.info);
        if (shellInfo.size > 128) shellInfo.delete(shellInfo.keys().next().value!);
      }
      return;
    }
    if (event.type === "shell.exited" || event.type === "shell.deleted") {
      const known = shellInfo.get(event.data.id);
      if (known !== undefined)
        shellInfo.set(event.data.id, {
          ...known,
          status: event.type === "shell.deleted" ? "killed" : event.data.status,
          exit: "exit" in event.data ? event.data.exit : undefined,
        });
      const shell = shells.get(event.data.id);
      if (shell === undefined || !shell.running || shell.stopping === true) return;
      if (event.type === "shell.exited")
        yield* readShellOutput(event.data.id, true).pipe(Effect.ignore({ log: true }));
      shell.running = false;
      yield* emitShell(
        event.data.id,
        event.type === "shell.deleted" || event.data.status === "killed"
          ? "interrupted"
          : event.data.exit === 0
            ? "completed"
            : "failed",
        "exit" in event.data ? event.data.exit : undefined,
      );
      shells.delete(event.data.id);
      shellInfo.delete(event.data.id);
      yield* syncRosterAncestors(shell.state);
      return;
    }
    const sessionId = sessionOfEvent(event);
    const cleared = sessionId === undefined ? undefined : clearing.get(sessionId);
    if (cleared !== undefined) {
      if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
        return yield* Deferred.succeed(cleared, undefined);
      }
      if (
        event.type === "session.execution.started" ||
        event.type === "unreadable.execution.started"
      ) {
        return;
      }
    }
    if (sessionId !== undefined) {
      if (
        event.type === "session.execution.started" ||
        event.type === "unreadable.execution.started"
      ) {
        // Executions are serial: a second start proves the unsettled run lost its end.
        const state = threads.get(sessionId);
        if (state !== undefined) state.starts += 1;
        if (state?.unsettled === true) {
          if (state.unsettledStarted) state.unsettled = false;
          else state.unsettledStarted = true;
        }
        busy.add(sessionId);
        const commandStart = commandStarts.get(sessionId);
        if (commandStart !== undefined) yield* Deferred.succeed(commandStart, undefined);
      } else if (event.type === "unreadable.execution.ended" || executionEnd(event.type)) {
        busy.delete(sessionId);
      }
    }
    if (event.type === "session.created" && event.data.parentID !== undefined) {
      const strayCaller = strays.get(event.data.parentID);
      if (strayCaller !== undefined) {
        strays.set(event.data.sessionID, strayCaller);
        return;
      }
      const owner = ownerOf(event.data.parentID);
      if (owner !== undefined) {
        childOwners.set(event.data.sessionID, owner);
        announced.set(event.data.sessionID, event.data);
        holderOf(event.data.parentID)?.wakes.at(-1)?.children.add(event.data.sessionID);
      }
      return;
    }
    const holder = sessionId === undefined ? undefined : holderOf(sessionId);
    const held = holder?.wakes.at(-1);
    if (holder !== undefined && held !== undefined) {
      held.events.push(event);
      if (
        sessionId === holder.sessionId &&
        (event.type === "unreadable.execution.ended" || executionEnd(event.type))
      ) {
        held.running = false;
      }
      return;
    }
    return yield* route(event, sessionId);
  });

  const route = Effect.fnUntraced(function* (
    event: OpenCode2Client.OpenCode2StreamEvent,
    sessionId: string | undefined,
    held = false,
  ) {
    const ended =
      !held && (event.type === "unreadable.execution.ended" || executionEnd(event.type))
        ? threads.get(sessionId ?? "")
        : undefined;
    if (ended?.unsettled === true) {
      ended.unsettled = false;
      return;
    }
    if (event.type === "unreadable.execution.started") {
      const turn = threads.get(event.sessionID)?.active;
      if (turn !== undefined) {
        turn.awaitingStart = false;
        turn.heldEnd = undefined;
        return;
      }
    }
    if (event.type === "unreadable.execution.ended") {
      const state = threads.get(event.sessionID);
      const turn = state?.active;
      if (state === undefined || turn === undefined || turn.awaitingStart) return;
      return yield* endExecution(
        state,
        turn,
        event.executionType === "session.execution.succeeded"
          ? { status: turn.interrupted ? "interrupted" : "completed" }
          : event.executionType === "session.execution.interrupted"
            ? { status: "interrupted" }
            : {
                status: "failed",
                failure: makeProviderFailure({
                  message: "OpenCode ended the turn with an error this version cannot read.",
                  class: "provider_error",
                }),
              },
      );
    }
    if (event.type === "permission.asked") {
      return yield* onAsked({ type: "permission", request: event.data });
    }
    if (event.type === "form.created")
      return yield* onAsked({ type: "form", form: event.data.form });
    if (
      event.type === "permission.replied" ||
      event.type === "form.replied" ||
      event.type === "form.cancelled"
    ) {
      const nativeId = event.type === "permission.replied" ? event.data.requestID : event.data.id;
      const entry = [...pending.values()].find((candidate) => candidate.native.id === nativeId);
      if (entry === undefined || entry.answering) return;
      const answered =
        event.type === "form.replied" ||
        (event.type === "permission.replied" && event.data.reply !== "reject");
      return yield* settleRequest(entry, answered ? "resolved" : "cancelled");
    }
    if (sessionId === undefined) return;
    const state = threads.get(sessionId);
    if (state === undefined) return;
    if (event.type === "rpc.opencode.goal.changed") {
      if (!supportsNativeGoals()) return;
      const goal = yield* decodeGoal(event.data["goal"]).pipe(Effect.result);
      if (goal._tag === "Failure") {
        yield* Effect.logWarning("Could not decode an OpenCode goal update; refreshing its state.");
        return yield* refreshGoal(state);
      }
      yield* updateGoal(state, goal.success);
      if (state.active !== undefined) yield* endIfSettled(state, state.active);
      return;
    }
    if (event.type === "session.model.selected" || event.type === "session.step.started") {
      if (event.type === "session.model.selected") state.model = event.data.model;
      const providerThread = withReportedModel(state.providerThread, event.data.model);
      if (providerThread !== state.providerThread) {
        state.providerThread = { ...providerThread, updatedAt: yield* DateTime.now };
        yield* emitProviderThread(state);
      }
    }
    if (
      event.type === "session.inbox.enqueued" &&
      state.subagent !== undefined &&
      state.active === undefined
    ) {
      state.subagent.queued ??= event.data.inboxID;
    }
    if (event.type === "session.inbox.enqueued" && event.data.item.type === "synthetic") {
      return yield* onReport(state, event.data.inboxID, event.data.item.payload);
    }
    if (event.type === "session.inbox.cancelled" || event.type === "session.inbox.delivered") {
      const report = state.reports.get(event.data.inboxID);
      state.reports.delete(event.data.inboxID);
      const external = state.externalPrompts.get(event.data.inboxID);
      state.externalPrompts.delete(event.data.inboxID);
      const turn = state.active;
      if (turn !== undefined && turn.steers.delete(event.data.inboxID)) {
        turn.settledInbox.add(event.data.inboxID);
        if (event.type === "session.inbox.cancelled") yield* endIfSettled(state, turn);
      } else if (
        event.type === "session.inbox.delivered" &&
        external !== undefined &&
        turn !== undefined
      ) {
        yield* emitExternalPrompt(state, turn, event.data.inboxID, external.text);
      } else if (
        event.type === "session.inbox.delivered" &&
        report !== undefined &&
        turn !== undefined
      ) {
        yield* emitDeliveredReport(state, turn, event.data.inboxID, report.report);
      }
      return;
    }
    // No T3 turn existed while a wake held these, so its user items came from another client.
    if (
      event.type === "session.inbox.enqueued" &&
      event.data.item.type === "user" &&
      (state.active === undefined || (held && state.subagent === undefined))
    ) {
      const text = event.data.item.payload.text;
      if (state.subagent !== undefined) state.subagent.prompt ??= text;
      // T3's own prompts can be admitted after a failed submit ended their turn.
      else if (!isOwnPrompt(event.data.inboxID)) {
        state.externalPrompts.set(event.data.inboxID, {
          text,
          leads: !held && state.reports.size === 0,
        });
      }
      return;
    }
    const started =
      event.type === "session.execution.started" || event.type === "unreadable.execution.started";
    if (state.subagent !== undefined && state.active === undefined && started) {
      if ((yield* takeReports(state)).stopped) {
        state.subagent.queued = undefined;
        return;
      }
      return yield* startChildTurn(state);
    }
    const turn = state.active;
    if (turn === undefined) {
      if (started && state.subagent === undefined) return yield* onWake(state);
      return;
    }
    if (turn.awaitingStart) {
      if (event.type === "session.execution.started") turn.awaitingStart = false;
      return;
    }
    return yield* onTurnEvent(state, turn, event);
  });

  const replay = Effect.fnUntraced(function* (wake: Wake) {
    wake.dropped = true;
    replaying = wake;
    yield* Effect.forEach(wake.events, (event) => route(event, sessionOfEvent(event), true), {
      discard: true,
    }).pipe(Effect.ensuring(Effect.sync(() => (replaying = undefined))));
  });

  const discardWakes = (caller: ThreadState, wakes: ReadonlyArray<Wake>) => {
    const retired = new Set<string>();
    const retire = (childId: string) => {
      const info = announced.get(childId);
      if (info === undefined) return;
      announced.delete(childId);
      childOwners.delete(childId);
      strays.set(childId, caller);
      retired.add(childId);
      threads.get(info.parentID ?? "")?.stoppedChildren.add(childId);
    };
    for (const wake of wakes) {
      wake.dropped = true;
      for (const childId of wake.children) retire(childId);
    }
    for (let grew = retired.size > 0; grew;) {
      grew = false;
      for (const [childId, info] of announced) {
        if (info.parentID === undefined || !retired.has(info.parentID)) continue;
        retire(childId);
        grew = true;
      }
    }
  };

  // Stop strays serially outside lock; an unresponsive child must not block all events.
  const stopStrays = (thread: ThreadState) =>
    Effect.forEach(
      [...strays].flatMap(([childId, caller]) => (rootOf(caller) === thread ? [childId] : [])),
      (childId) =>
        getClient()
          .session.interrupt({ sessionID: Session.ID.make(childId) })
          .pipe(
            Effect.asVoid,
            Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
            Effect.timeout(INTERRUPT_TIMEOUT),
            Effect.tap(() => Effect.sync(() => strays.delete(childId))),
            Effect.ignore({ log: true }),
          ),
      { discard: true },
    );

  return {
    sessionOfEvent,
    executionEnd,
    endExecution,
    endIfSettled,
    handleEvent,
    replay,
    discardWakes,
    stopStrays,
  };
};
