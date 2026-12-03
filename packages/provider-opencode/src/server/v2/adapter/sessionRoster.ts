import type * as Shell from "@opencode/schema/shell";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type OPENCODE_PROVIDER } from "../../adapter.ts";
import { type SubagentCall, type ThreadState, type ShellTask } from "./sessionTypes.ts";
import { stringField } from "./protocol.ts";

export const makeSessionRoster = ({
  driver,
  threads,
  busy,
  emit,
  ownerOf,
  shellInfo,
  shells,
}: {
  readonly driver: typeof OPENCODE_PROVIDER;
  readonly threads: Map<string, ThreadState>;
  readonly busy: Set<string>;
  readonly emit: (event: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<void>;
  readonly ownerOf: (sessionId: string) => ThreadState | undefined;
  readonly shellInfo: Map<string, Shell.Info>;
  readonly shells: Map<string, ShellTask>;
}) => {
  const rootOf = (state: ThreadState): ThreadState => {
    let current = state;
    while (current.subagent !== undefined) current = current.subagent.call.state;
    return current;
  };

  const sessionsOf = (thread: ThreadState): ReadonlyArray<ThreadState> => [
    thread,
    ...[...threads.values()].filter((state) => {
      for (let above = state.subagent?.call.state; above; above = above.subagent?.call.state) {
        if (above === thread) return true;
      }
      return false;
    }),
  ];

  const runningCalls = (thread: ThreadState): ReadonlyArray<SubagentCall> =>
    sessionsOf(thread).flatMap((state) => [...state.calls.values()]);

  /**
   * The calls a subagent session answers for: the one that launched it and
   * the ones that joined it while it ran.
   */
  const callsAttachedTo = (child: ThreadState): ReadonlyArray<SubagentCall> => {
    const parent = child.subagent?.call.state;
    if (parent === undefined) return [];
    return [...parent.calls.values()].filter((candidate) => candidate.child === child);
  };

  const callsAbove = (sessionId: string) => {
    const calls: Array<SubagentCall> = [];
    let current = threads.get(sessionId);
    while (current?.subagent !== undefined) {
      calls.push(current.subagent.call);
      current = current.subagent.call.state;
    }
    return calls;
  };

  const requestTurn = (sessionId: string) => {
    const state = ownerOf(sessionId);
    if (state === undefined) return undefined;
    const background = callsAbove(sessionId).findLast((call) => call.background);
    if (background !== undefined) {
      return isOrchestrationV2WorkActive(background.status)
        ? { state, turn: background.turn }
        : undefined;
    }
    return state.active === undefined ? undefined : { state, turn: state.active };
  };

  // A held wake routes its shell launches only when T3 starts its run, so marks wait on the wake.
  const heldLaunch = (state: ThreadState, taskId: string) =>
    sessionsOf(state)
      .flatMap((session) => session.wakes)
      .find((wake) =>
        wake.events.some(
          (event) =>
            event.type === "session.tool.success" &&
            stringField(event.data.metadata, "shellID") === taskId &&
            event.data.metadata?.["exit"] === undefined &&
            event.data.metadata?.["signal"] === undefined &&
            event.data.metadata?.["timeout"] !== true,
        ),
      );
  const wakeLaunchingShell = (state: ThreadState, taskId: string) => {
    const wake = heldLaunch(state, taskId);
    return wake === undefined ||
      wake.ended.has(taskId) ||
      (shellInfo.get(taskId)?.status ?? "running") !== "running" ||
      // An end report held with the launch replays after it.
      wake.events.some(
        (event) =>
          event.type === "session.inbox.enqueued" &&
          event.data.item.type === "synthetic" &&
          stringField(event.data.item.payload.metadata, "source") === "shell" &&
          stringField(event.data.item.payload.metadata, "shellID") === taskId,
      )
      ? undefined
      : wake;
  };

  const owesWork = (state: ThreadState) =>
    [...shells.values()].some((shell) => shell.state === state && shell.running) ||
    [...state.imageJobs.values()].some((job) => job.status === "running") ||
    state.wakes.length > 0 ||
    state.reports.size > 0 ||
    (state.subagent !== undefined && busy.has(state.sessionId)) ||
    [...state.calls.values()].some((call) => call.background);

  const hasBackground = (thread: ThreadState) => sessionsOf(thread).some(owesWork);

  const emitProviderThread = Effect.fnUntraced(function* (state: ThreadState) {
    const pendingBackgroundWork = hasBackground(state);
    state.publishedBackgroundWork = pendingBackgroundWork;
    yield* emit({
      type: "provider_thread.updated",
      driver,
      providerThread: state.providerThread,
      pendingBackgroundWork,
      ...(state.sessionScopedBackground === true ? { sessionScoped: true } : {}),
    });
  });

  const syncRoster = Effect.fnUntraced(function* (state: ThreadState) {
    const roster: Array<import("@t3tools/contracts").OrchestrationV2PendingBackgroundTask> =
      runningCalls(state)
        .filter((call) => call.background)
        .map((call) => ({
          taskId: call.nativeId,
          kind: "subagent" as const,
          ...(call.title?.trim() ? { description: call.title.trim() } : {}),
          ...(call.child?.subagent === undefined
            ? {}
            : { childThreadId: call.child.subagent.appThread.id }),
        }));
    for (const [taskId, shell] of shells) {
      if (shell.running && sessionsOf(state).includes(shell.state)) {
        roster.push({
          taskId,
          kind: "command",
          description: shell.command,
          ...(shell.awaited === true ? { awaited: true } : {}),
          ...(shell.state.subagent === undefined
            ? {}
            : { parentTaskId: shell.state.subagent.call.nativeId }),
        });
      }
    }
    const imageTasks = sessionsOf(state).flatMap((session) =>
      [...session.imageJobs.entries()].flatMap(([taskId, job]) =>
        job.status === "running"
          ? [
              {
                taskId,
                kind: "background_task" as const,
                description: `Image generation (${job.model})`,
              },
            ]
          : [],
      ),
    );
    const allTasks = roster.concat(imageTasks);
    const current = state.providerThread.pendingBackgroundTasks ?? [];
    if (
      state.publishedBackgroundWork === hasBackground(state) &&
      current.length === allTasks.length &&
      current.every(
        (task, index) =>
          task.taskId === allTasks[index]?.taskId &&
          task.description === allTasks[index]?.description &&
          task.awaited === allTasks[index]?.awaited &&
          (task.kind === "subagent" ? task.childThreadId : undefined) ===
            (allTasks[index]?.kind === "subagent" ? allTasks[index]?.childThreadId : undefined),
      )
    ) {
      return;
    }
    state.providerThread = {
      ...state.providerThread,
      pendingBackgroundTasks: allTasks,
      updatedAt: yield* DateTime.now,
    };
    yield* emitProviderThread(state);
  });

  const syncRosterAncestors = Effect.fnUntraced(function* (state: ThreadState) {
    let current: ThreadState | undefined = state;
    while (current !== undefined) {
      yield* syncRoster(current);
      current = current.subagent?.call.state;
    }
  });

  return {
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
  };
};
