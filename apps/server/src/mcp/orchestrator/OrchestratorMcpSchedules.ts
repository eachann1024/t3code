import {
  ORCHESTRATOR_MCP_SCHEDULED_TASK_EVENT_KEYS,
  type OrchestrationV2ThreadProjection,
  OrchestratorMcpFailure,
  type OrchestratorMcpScheduledTask,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  scheduledTaskThreadMode,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { firstLineTitle } from "../firstLineTitle.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import { type McpInvocationScope, requireThreadScope } from "../McpInvocationContext.ts";
import {
  interactionModeRank,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
} from "../delegatedTaskModes.ts";
import { assertTargetWithinLimits, type CallerLimits } from "../threadAccess.ts";
import type * as BotCollabStore from "../../bot-collab/BotCollabStore.ts";
import { BOT_RUNTIME_MODE } from "../../bot-collab/BotCollabServiceShared.ts";
import { failure, threadManagementFailure, stableCommandId } from "./OrchestratorMcpShared.ts";
import type { OrchestratorMcpServiceShape } from "./OrchestratorMcpServiceShape.ts";
import type { makeOrchestratorMcpContext } from "./OrchestratorMcpContext.ts";

function scheduledTaskEventSourceSummary(source: ScheduledTask["eventSource"]) {
  if (source?.type === "http_poll") {
    return {
      ...Struct.omit(source, ["headers", "body"]),
      url: URL.parse(source.url)?.origin ?? "(invalid URL)",
    };
  }
  return source?.type === "mcp_poll" ? Struct.omit(source, ["arguments"]) : source;
}

function scheduledTaskSummary(task: ScheduledTask, mayRun: boolean): OrchestratorMcpScheduledTask {
  const { eventSource, ...eventFields } = Struct.pick(
    task,
    ORCHESTRATOR_MCP_SCHEDULED_TASK_EVENT_KEYS,
  );
  return {
    ...eventFields,
    ...(eventSource === undefined
      ? {}
      : { eventSource: scheduledTaskEventSourceSummary(eventSource) }),
    scheduledTaskId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus: task.lastRunStatus,
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

export function makeScheduledTaskTools({
  threadManagement,
  scheduledTasks,
  botStore,
  gitDriver,
  serverSettings,
  requireProject,
  loadCaller,
  resolveProjectTarget,
  assertLiveCallerForOtherProject,
  assertLiveCaller,
}: {
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly scheduledTasks: ScheduledTaskService.ScheduledTaskService["Service"];
  readonly botStore: Option.Option<BotCollabStore.BotCollabStore["Service"]>;
  readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly requireProject: ReturnType<typeof makeOrchestratorMcpContext>["requireProject"];
  readonly loadCaller: ReturnType<typeof makeOrchestratorMcpContext>["loadCaller"];
  readonly resolveProjectTarget: ReturnType<
    typeof makeOrchestratorMcpContext
  >["resolveProjectTarget"];
  readonly assertLiveCallerForOtherProject: ReturnType<
    typeof makeOrchestratorMcpContext
  >["assertLiveCallerForOtherProject"];
  readonly assertLiveCaller: ReturnType<typeof makeOrchestratorMcpContext>["assertLiveCaller"];
}) {
  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const selection = resolveProjectSettings(settings, project.id, project).settings
      .defaultModelSelection;
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });

  const refExists = (cwd: string, revision: string) =>
    gitDriver.resolveCommit({ cwd, revision }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const resolveScheduledTaskBaseRef = Effect.fn(
    "OrchestratorMcpService.resolveScheduledTaskBaseRef",
  )(function* (cwd: string) {
    const remoteName = yield* gitDriver
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    const conventional = ["main", "master"];
    if (remoteName !== null) {
      const remoteDefault = yield* gitDriver
        .resolveDefaultBranchName(cwd, remoteName)
        .pipe(Effect.orElseSucceed(() => null));
      // Fetch does not update a recorded HEAD, so it can outlive the branch it names.
      for (const branch of remoteDefault === null
        ? conventional
        : [remoteDefault, ...conventional]) {
        // Launch resolves a bare name through a local branch's upstream, or else assumes `origin`.
        if (yield* refExists(cwd, `refs/remotes/${remoteName}/${branch}`)) {
          return `${remoteName}/${branch}`;
        }
      }
    }
    // Local-only repositories, or a remote with neither a usable HEAD nor a conventional branch.
    for (const branch of conventional) {
      if (yield* refExists(cwd, `refs/heads/${branch}`)) return branch;
    }
    return "main";
  });

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    return {
      type: "worktree" as const,
      baseRef: yield* resolveScheduledTaskBaseRef(workspaceRoot),
      startFromOrigin: true,
    };
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    },
  );

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = Effect.fn("OrchestratorMcpService.summarizeScheduledTask")(
    function* (
      scope: McpInvocationScope,
      caller: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
        readonly limits: {
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        };
      },
      task: ScheduledTask,
    ) {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
      );
    },
  );

  const requireScheduledTaskWithinLimits = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskWithinLimits",
  )(function* (
    task: ScheduledTask,
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ) {
    for (const modes of yield* scheduledTaskRunModes(task)) {
      yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
    }
  });

  const requireScheduledTaskEventAccess = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskEventAccess",
  )(function* (
    scope: McpInvocationScope,
    limits: CallerLimits,
    input: Pick<ScheduledTaskUpsertInput, "eventSource" | "targetBotId" | "botActionTier">,
    existing?: ScheduledTask,
  ) {
    const eventSource = input.eventSource === undefined ? existing?.eventSource : input.eventSource;
    if (
      eventSource != null &&
      (limits.runtimeMode !== "full-access" ||
        limits.interactionMode !== "default" ||
        (scope.runtimeModeCeiling ?? "full-access") !== "full-access")
    ) {
      return yield* failure(
        "capability_denied",
        "Event polling requires full-access/default because the server calls tools or URLs directly.",
      );
    }

    const targetBotId = input.targetBotId === undefined ? existing?.targetBotId : input.targetBotId;
    if (targetBotId == null) return;
    const tier = input.botActionTier === undefined ? existing?.botActionTier : input.botActionTier;
    if (tier !== "archive") {
      yield* resolveRuntimeMode(limits.runtimeMode, BOT_RUNTIME_MODE);
      yield* resolveRuntimeMode(scope.runtimeModeCeiling ?? "full-access", BOT_RUNTIME_MODE);
    }
    const { thread } = yield* requireThreadScope(scope, "Binding a scheduled task to a Bot");
    if (Option.isNone(botStore)) {
      return yield* failure("orchestration_error", "Bot settings are unavailable on this server.");
    }
    const caller = yield* botStore.value.getBotByHomeThread(thread.threadId);
    if (caller === null || caller.paused || (caller.id !== targetBotId && caller.role !== "lead")) {
      return yield* failure(
        "capability_denied",
        "An active Bot can bind tasks to itself. Only the lead Bot can bind tasks to another Bot.",
      );
    }
    const target = caller.id === targetBotId ? caller : yield* botStore.value.getBot(targetBotId);
    if (target === null) {
      return yield* failure("invalid_request", `Bot ${targetBotId} was not found.`);
    }
    const targetThread = yield* threadManagement
      .getThreadShell(ThreadId.make(target.homeThreadId))
      .pipe(Effect.mapError(threadManagementFailure));
    if (targetThread === null || targetThread.deletedAt !== null) {
      return yield* failure("invalid_request", `Bot ${targetBotId} has no available home thread.`);
    }
    yield* assertTargetWithinLimits(limits, targetThread);
    yield* resolveRuntimeMode(scope.runtimeModeCeiling ?? "full-access", targetThread.runtimeMode);
  });

  const findScheduledTask = Effect.fn("OrchestratorMcpService.findScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
  ) {
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    return tasks.find((candidate) => candidate.id === scheduledTaskId);
  });

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = Effect.fn("OrchestratorMcpService.loadScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
    limits: CallerLimits,
  ): Effect.fn.Return<ScheduledTask, OrchestratorMcpFailure> {
    const task = yield* findScheduledTask(scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    yield* requireScheduledTaskWithinLimits(task, limits);
    return task;
  });

  return {
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const projectId = yield* resolveProjectTarget(parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside a T3 thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      const modelSelection =
        parent?.thread.modelSelection ?? (yield* projectDefaultModelSelection(project));
      // Never end on a lone high surrogate, which renders as a broken character.
      const derivedTitle = (input.prompt.split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() ?? "")
        .slice(0, 80)
        .replace(/[\uD800-\uDBFF]$/, "");
      const title =
        firstLineTitle(input.title) ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task");
      // Scope the idempotency key by provider session so two callers
      // reusing the same clientRequestId cannot collide on one task row.
      const commandId =
        input.clientRequestId === undefined
          ? undefined
          : stableCommandId({
              scope,
              requestKey: input.clientRequestId,
              operation: "schedule-task",
            });
      // A replayed key rewrites the task it created, which its user may since have raised or
      // rebound: that is an edit of the task as it now stands.
      const replayed =
        commandId === undefined
          ? undefined
          : yield* findScheduledTask(ScheduledTaskService.scheduledTaskIdForCommand(commandId));
      if (replayed !== undefined) yield* requireScheduledTaskWithinLimits(replayed, limits);
      if (input.targetBotId !== undefined || replayed?.targetBotId != null) {
        if (parent !== undefined) yield* assertLiveCaller(scope, parent);
      }
      yield* requireScheduledTaskEventAccess(scope, limits, input, replayed);
      const upsertInput: ScheduledTaskUpsertInput = {
        ...Struct.pick(input, ORCHESTRATOR_MCP_SCHEDULED_TASK_EVENT_KEYS),
        title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId,
        threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
        threadMode: input.freshSession
          ? "fresh_session"
          : bindToCurrentThread
            ? "continue"
            : "new_thread",
        workspaceStrategy: yield* scheduledTaskWorkspaceStrategy(bindToCurrentThread, projectId),
        modelSelection,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        createdBy: "agent",
        creationSource: "mcp",
        ...(commandId === undefined ? {} : { commandId }),
      };
      const { task } = yield* scheduledTasks
        .upsert(upsertInput, { expectedAccess: replayed ?? null })
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(scope, { parent, limits }, task);
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent } = yield* loadCaller(scope, []);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        return {
          tasks: tasks
            .filter(
              (task) =>
                (projectId === undefined || task.projectId === projectId) &&
                (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
            )
            .map((task) => scheduledTaskSummary(task, false)),
        };
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        if (input.targetBotId !== undefined || existing.targetBotId != null) {
          if (parent !== undefined) yield* assertLiveCaller(scope, parent);
        }
        yield* requireScheduledTaskEventAccess(scope, limits, input, existing);
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a T3 thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        // A save keeps a bound thread unless the task goes back to new threads, so this pair
        // would leave runs in the old thread.
        if (
          input.bindToCurrentThread === false &&
          input.freshSession === true &&
          existing.threadId !== null
        ) {
          return yield* failure(
            "invalid_request",
            "To move this task to a new thread with fresh sessions, first unbind it with bindToCurrentThread: false, then set freshSession: true in a second call.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        // Reset the workspace only when the binding flips, so unbinding cannot leave runs in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          ...Struct.pick(input, ORCHESTRATOR_MCP_SCHEDULED_TASK_EVENT_KEYS),
          id: existing.id,
          requireExisting: true,
          title: firstLineTitle(input.title) ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          ...(input.bindToCurrentThread === false ? { unbindThread: true } : {}),
          threadMode:
            input.freshSession === undefined && input.bindToCurrentThread === undefined
              ? scheduledTaskThreadMode(existing)
              : (input.freshSession ??
                  (input.bindToCurrentThread !== false &&
                    scheduledTaskThreadMode(existing) === "fresh_session"))
                ? "fresh_session"
                : threadId === null &&
                    (input.bindToCurrentThread === false ||
                      scheduledTaskThreadMode(existing) === "new_thread")
                  ? "new_thread"
                  : "continue",
          workspaceStrategy,
          modelSelection: existing.modelSelection,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput, { expectedAccess: existing })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
  } satisfies Pick<
    OrchestratorMcpServiceShape,
    "scheduleTask" | "listScheduledTasks" | "updateScheduledTask" | "deleteScheduledTask"
  >;
}
