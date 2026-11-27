import {
  CommandId,
  MessageId,
  ProviderDriverKind,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
  isProviderAvailable,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { forkParked } from "../serverActivation.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import type {
  BotCollabSnapshot,
  BotGateRecord,
  BotQuestionRecord,
  BotRunRecord,
  BotTaskRecord,
  BotTaskTarget,
} from "./types.ts";

const DEFAULT_WATCHDOG_TIMEOUT_MS = 5 * 60_000;
const WATCHDOG_CHECK_INTERVAL_MS = 30_000;

export class BotCollabError extends Schema.TaggedError<BotCollabError>()("BotCollabError", {
  code: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface BotDispatchTaskInput {
  readonly alias?: string | undefined;
  readonly title: string;
  readonly spec: string;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  readonly gateId?: string | undefined;
  readonly requiresGate?: boolean | undefined;
  readonly gateTitle?: string | undefined;
  readonly gateQuestion?: string | undefined;
  readonly target?: BotTaskTarget | undefined;
}

export interface BotDispatchInput {
  readonly coordinatorThreadId: ThreadId;
  readonly runId?: string | undefined;
  readonly objective?: string | undefined;
  readonly newRun?: boolean | undefined;
  readonly tasks: ReadonlyArray<BotDispatchTaskInput>;
}

export interface BotAskInput {
  readonly callerThreadId: ThreadId;
  readonly taskId?: string | undefined;
  readonly dispatchId?: string | undefined;
  readonly question: string;
  readonly options?: ReadonlyArray<string> | undefined;
}

export interface BotReplyInput {
  readonly questionId: string;
  readonly answer: string;
  readonly answeredBy: "coordinator" | "user";
}

export interface BotWorkerDoneInput {
  readonly callerThreadId: ThreadId;
  readonly taskId?: string | undefined;
  readonly dispatchId?: string | undefined;
  readonly status: "completed" | "failed";
  readonly summary: string;
  readonly result?: string | undefined;
  readonly changedFiles?: ReadonlyArray<string> | undefined;
}

export interface BotGateCreateInput {
  readonly coordinatorThreadId: ThreadId;
  readonly runId?: string | undefined;
  readonly title: string;
  readonly question: string;
  readonly blockedTaskIds?: ReadonlyArray<string> | undefined;
}

export interface BotGateResolveInput {
  readonly gateId: string;
  readonly decision: "approved" | "rejected";
  readonly note?: string | undefined;
  readonly resolvedBy: "user" | "coordinator";
}

function readWatchdogTimeoutMs(): number {
  const raw = process.env["T3_FORK_BOT_WATCHDOG_MS"];
  if (!raw) return DEFAULT_WATCHDOG_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_WATCHDOG_TIMEOUT_MS;
}

function buildWorkerPreamble(input: {
  readonly runId: string;
  readonly taskId: string;
  readonly dispatchId: string;
  readonly coordinatorThreadId: string;
  readonly title: string;
  readonly spec: string;
}): string {
  return [
    `[Orca Bot Worker Assignment]`,
    `Run ID: ${input.runId}`,
    `Task ID: ${input.taskId}`,
    `Dispatch ID: ${input.dispatchId}`,
    `Coordinator Thread ID: ${input.coordinatorThreadId}`,
    `Task Title: ${input.title}`,
    ``,
    `Instructions:`,
    `- You are running in an isolated git worktree dedicated to this task.`,
    `- Do not start subagents unless explicitly asked.`,
    `- If you need a decision or clarification before continuing, call \`bot_ask\` (if MCP tools are deferred, run \`tool_search("bot")\` then \`tool_call\`) with \`taskId: "${input.taskId}"\`, \`dispatchId: "${input.dispatchId}"\`, and \`question\`, then END YOUR TURN IMMEDIATELY. You will be automatically woken up when answered.`,
    `- When finished (whether succeeded or failed), you MUST call \`bot_worker_done\` ONCE with \`taskId: "${input.taskId}"\`, \`dispatchId: "${input.dispatchId}"\`, \`status: "completed" | "failed"\`, \`summary\`, \`result\`, and \`changedFiles\`.`,
    ``,
    `Task Spec:`,
    input.spec,
  ].join("\n");
}

function makeBotCollabError(code: string, detail: string) {
  return new BotCollabError({ code, detail });
}

export class BotCollabService extends Context.Service<
  BotCollabService,
  {
    readonly getSnapshot: (runId?: string) => Effect.Effect<BotCollabSnapshot>;
    readonly subscribeChanges: Stream.Stream<BotCollabSnapshot>;
    readonly dispatch: (
      input: BotDispatchInput,
    ) => Effect.Effect<
      { readonly run: BotRunRecord; readonly tasks: ReadonlyArray<BotTaskRecord> },
      BotCollabError
    >;
    readonly ask: (
      input: BotAskInput,
    ) => Effect.Effect<
      { readonly question: BotQuestionRecord; readonly task: BotTaskRecord },
      BotCollabError
    >;
    readonly reply: (
      input: BotReplyInput,
    ) => Effect.Effect<
      { readonly question: BotQuestionRecord; readonly task: BotTaskRecord },
      BotCollabError
    >;
    readonly workerDone: (
      input: BotWorkerDoneInput,
    ) => Effect.Effect<
      { readonly task: BotTaskRecord; readonly runStatus: BotRunRecord["status"] },
      BotCollabError
    >;
    readonly gateCreate: (
      input: BotGateCreateInput,
    ) => Effect.Effect<BotGateRecord, BotCollabError>;
    readonly gateResolve: (
      input: BotGateResolveInput,
    ) => Effect.Effect<BotGateRecord, BotCollabError>;
    readonly cancelTask: (taskId: string) => Effect.Effect<BotTaskRecord, BotCollabError>;
  }
>()("t3/bot-collab/BotCollabService") {}

const make = Effect.gen(function* () {
  const store = yield* BotCollabStore.BotCollabStore;
  const projects = yield* ProjectService.ProjectService;
  const providersRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const eventSink = yield* EventSink.EventSinkV2;
  const random = yield* SecureRandom.SecureRandom;

  const updatesPubSub = yield* Effect.acquireRelease(
    PubSub.sliding<BotCollabSnapshot>(32),
    PubSub.shutdown,
  );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const newId = (prefix: string) =>
    random
      .uuidV4()
      .pipe(Effect.map((uuid) => `${prefix}_${uuid.replaceAll("-", "").slice(0, 16)}`));

  const publishSnapshot = Effect.gen(function* () {
    const snapshot = yield* store.getSnapshot();
    yield* PubSub.publish(updatesPubSub, snapshot);
  }).pipe(Effect.ignoreCause({ log: true }));

  const recordEvent = (input: {
    readonly runId: string;
    readonly taskId?: string | null;
    readonly eventType: string;
    readonly payload: unknown;
    readonly createdAt: string;
  }) => store.appendEvent(input);

  const sendMessageToThread = Effect.fn("BotCollabService.sendMessageToThread")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly senderThreadId?: ThreadId;
    readonly text: string;
    readonly mode: "auto" | "queue";
    readonly keyPrefix: string;
  }) {
    const uuid = yield* random.uuidV4();
    const commandId = CommandId.make(`bot:${input.keyPrefix}:${uuid}`);
    const messageId = MessageId.make(`bot-msg:${input.keyPrefix}:${uuid}`);
    yield* threadManagement
      .sendToThread({
        projectId: input.projectId,
        commandId,
        threadId: input.threadId,
        ...(input.senderThreadId ? { senderThreadId: input.senderThreadId } : {}),
        messageId,
        text: input.text,
        attachments: [],
        mode: input.mode,
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot-collab failed to wake thread", {
            threadId: input.threadId,
            cause,
          }),
        ),
      );
  });

  const wakeCoordinator = (
    run: BotRunRecord,
    text: string,
    keyPrefix: string,
    senderThreadId?: string | null,
  ) =>
    sendMessageToThread({
      projectId: ProjectId.make(run.projectId),
      threadId: ThreadId.make(run.coordinatorThreadId),
      ...(senderThreadId ? { senderThreadId: ThreadId.make(senderThreadId) } : {}),
      text,
      mode: "queue",
      keyPrefix,
    });

  const resolveModelSelection = Effect.fn("BotCollabService.resolveModelSelection")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly coordinatorSelection: ModelSelection;
      readonly target: BotTaskTarget | null;
    }) {
      if (!input.target?.providerInstanceId && !input.target?.driverKind && !input.target?.model) {
        return input.coordinatorSelection;
      }
      const providers = yield* providersRegistry.getProviders;
      const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));
      let provider: ServerProvider | undefined;
      if (input.target.providerInstanceId) {
        provider = providers.find((entry) => entry.instanceId === input.target?.providerInstanceId);
        if (!provider) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `Provider instance ${input.target.providerInstanceId} was not found.`,
          );
        }
      } else if (input.target.driverKind) {
        const driver = ProviderDriverKind.make(input.target.driverKind);
        const candidates = providers.filter(
          (entry) =>
            entry.driver === driver &&
            entry.enabled &&
            entry.installed &&
            isProviderAvailable(entry) &&
            capableIds.has(entry.instanceId),
        );
        for (const candidate of candidates) {
          const enabledForProject = yield* threadManagement.isProviderInstanceEnabledForProject({
            projectId: input.projectId,
            instanceId: candidate.instanceId,
          });
          if (enabledForProject) {
            provider = candidate;
            break;
          }
        }
        if (!provider) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `No available provider instance for driver ${input.target.driverKind}.`,
          );
        }
      } else {
        provider = providers.find(
          (entry) => entry.instanceId === input.coordinatorSelection.instanceId,
        );
      }
      if (
        !provider ||
        !provider.enabled ||
        !provider.installed ||
        !capableIds.has(provider.instanceId)
      ) {
        return yield* makeBotCollabError(
          "provider_unavailable",
          `Target provider ${provider?.instanceId ?? "unknown"} is unavailable.`,
        );
      }
      const model =
        input.target.model ??
        (provider.instanceId === input.coordinatorSelection.instanceId
          ? input.coordinatorSelection.model
          : provider.models[0]?.slug);
      if (!model) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Provider ${provider.instanceId} has no model.`,
        );
      }
      return {
        instanceId: provider.instanceId,
        model,
        ...(input.target.options
          ? {
              options: input.target.options.map((opt) => ({
                id: opt.id,
                value: opt.value,
              })),
            }
          : provider.instanceId === input.coordinatorSelection.instanceId &&
              model === input.coordinatorSelection.model &&
              input.coordinatorSelection.options
            ? { options: input.coordinatorSelection.options }
            : {}),
      } satisfies ModelSelection;
    },
  );

  const launchWorkerTask = Effect.fn("BotCollabService.launchWorkerTask")(function* (
    run: BotRunRecord,
    task: BotTaskRecord,
  ) {
    const coordinatorThreadId = ThreadId.make(run.coordinatorThreadId);
    const coordinatorShell = yield* threadManagement
      .getThreadShell(coordinatorThreadId)
      .pipe(Effect.mapError((error) => makeBotCollabError("orchestration_error", String(error))));
    if (!coordinatorShell) {
      return yield* makeBotCollabError(
        "coordinator_not_found",
        `Coordinator thread ${run.coordinatorThreadId} was not found.`,
      );
    }
    const projectId = ProjectId.make(run.projectId);
    const modelSelection = yield* resolveModelSelection({
      projectId,
      coordinatorSelection: coordinatorShell.modelSelection,
      target: task.target,
    });
    const nonGit = yield* threadLaunch.isNonGitProject(projectId);
    let workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
    if (nonGit) {
      workspaceStrategy = { type: "worktree", baseRef: "HEAD" };
    } else {
      const projectOption = yield* projects
        .getById(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      const projectRoot = Option.isSome(projectOption) ? projectOption.value.workspaceRoot : null;
      const baseCwd = coordinatorShell.worktreePath ?? projectRoot;
      const baseRef =
        baseCwd === null
          ? "HEAD"
          : yield* gitDriver.resolveCommit({ cwd: baseCwd, revision: "HEAD" }).pipe(
              Effect.map((resolved) => resolved.commitSha),
              Effect.orElseSucceed(() => "HEAD"),
            );
      workspaceStrategy = {
        type: "worktree",
        baseRef,
        startFromOrigin: false,
      };
    }

    const dispatchId = yield* newId("botdisp");
    const commandId = CommandId.make(`bot:launch:${task.id}:${dispatchId}`);
    const now = yield* nowIso;
    const launchResult = yield* threadLaunch
      .launch({
        commandId,
        projectId,
        title: `[Bot] ${task.title}`,
        titleRenamed: true,
        modelSelection,
        runtimeMode: coordinatorShell.runtimeMode,
        interactionMode: coordinatorShell.interactionMode,
        workspaceStrategy,
        createdBy: "agent",
        creationSource: "mcp",
        initialMessage: {
          senderThreadId: coordinatorThreadId,
          text: buildWorkerPreamble({
            runId: run.id,
            taskId: task.id,
            dispatchId,
            coordinatorThreadId: run.coordinatorThreadId,
            title: task.title,
            spec: task.spec,
          }),
          attachments: [],
        },
      })
      .pipe(
        Effect.mapError((error) =>
          makeBotCollabError(
            "launch_failed",
            `Failed to launch worker for ${task.id}: ${error.message}`,
          ),
        ),
      );

    yield* store.updateTask(task.id, {
      status: "running",
      dispatchId,
      workerThreadId: launchResult.threadId,
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      worktreePath: launchResult.projection.thread.worktreePath,
      branch: launchResult.projection.thread.branch,
      lastActivityAt: now,
      stuckNotifiedAt: null,
      updatedAt: now,
    });
    yield* recordEvent({
      runId: run.id,
      taskId: task.id,
      eventType: "task.dispatched",
      payload: {
        dispatchId,
        workerThreadId: launchResult.threadId,
        providerInstanceId: modelSelection.instanceId,
        model: modelSelection.model,
      },
      createdAt: now,
    });
    return yield* store.getTask(task.id);
  });

  const recomputeRunStatus = Effect.fn("BotCollabService.recomputeRunStatus")(function* (
    runId: string,
  ) {
    const run = yield* store.getRun(runId);
    if (!run) return "failed" as const;
    const tasks = yield* store.listTasksByRun(runId);
    if (tasks.length === 0) return run.status;
    const hasPending = tasks.some(
      (task) =>
        task.status === "queued" ||
        task.status === "running" ||
        task.status === "waiting_reply" ||
        task.status === "waiting_gate" ||
        task.status === "stuck",
    );
    if (hasPending) {
      if (run.status !== "active") {
        yield* store.updateRunStatus(runId, "active", yield* nowIso);
      }
      return "active" as const;
    }
    const nextStatus = tasks.some((task) => task.status === "failed") ? "failed" : "completed";
    if (run.status !== nextStatus) {
      yield* store.updateRunStatus(runId, nextStatus, yield* nowIso);
    }
    return nextStatus;
  });

  const scheduleReadyTasks = Effect.fn("BotCollabService.scheduleReadyTasks")(function* (
    runId: string,
  ) {
    const run = yield* store.getRun(runId);
    if (!run) return;
    let progressed = true;
    while (progressed) {
      progressed = false;
      const tasks = yield* store.listTasksByRun(runId);
      const gates = yield* store.listGatesByRun(runId);
      const taskById = new Map(tasks.map((task) => [task.id, task]));
      const gateById = new Map(gates.map((gate) => [gate.id, gate]));
      const now = yield* nowIso;

      for (const task of tasks) {
        if (task.status !== "queued" && task.status !== "waiting_gate") continue;
        const failedDep = task.dependsOn.find((depId) => taskById.get(depId)?.status === "failed");
        if (failedDep !== undefined) {
          yield* store.updateTask(task.id, {
            status: "failed",
            resultStatus: "failed",
            summary: `Blocked because upstream task ${failedDep} failed.`,
            errorMessage: `Upstream task ${failedDep} failed.`,
            updatedAt: now,
          });
          yield* recordEvent({
            runId,
            taskId: task.id,
            eventType: "task.failed",
            payload: { reason: "upstream_failed", failedDep },
            createdAt: now,
          });
          progressed = true;
          continue;
        }
        const depsCompleted = task.dependsOn.every(
          (depId) => taskById.get(depId)?.status === "completed",
        );
        if (!depsCompleted) continue;

        const gate = task.gateId ? gateById.get(task.gateId) : undefined;
        if (gate) {
          if (gate.status === "rejected") {
            yield* store.updateTask(task.id, {
              status: "failed",
              resultStatus: "failed",
              summary: `Gate "${gate.title}" was rejected.`,
              errorMessage: gate.resolutionNote ?? `Gate ${gate.id} rejected.`,
              updatedAt: now,
            });
            yield* recordEvent({
              runId,
              taskId: task.id,
              eventType: "task.failed",
              payload: { reason: "gate_rejected", gateId: gate.id },
              createdAt: now,
            });
            progressed = true;
            continue;
          }
          if (gate.status === "pending") {
            if (task.status !== "waiting_gate") {
              yield* store.updateTask(task.id, { status: "waiting_gate", updatedAt: now });
              yield* recordEvent({
                runId,
                taskId: task.id,
                eventType: "task.waiting_gate",
                payload: { gateId: gate.id },
                createdAt: now,
              });
            }
            continue;
          }
        }

        // Launch ready task; a launch failure marks only this task failed so siblings continue.
        const launched = yield* launchWorkerTask(run, task).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* store.updateTask(task.id, {
                status: "failed",
                resultStatus: "failed",
                summary: error.message,
                errorMessage: error.message,
                updatedAt: now,
              });
              yield* recordEvent({
                runId,
                taskId: task.id,
                eventType: "task.failed",
                payload: { reason: "launch_failed", error: error.message },
                createdAt: now,
              });
              return null;
            }),
          ),
        );
        if (launched !== null) {
          progressed = true;
        }
      }
    }
    yield* recomputeRunStatus(runId);
    yield* publishSnapshot;
  });

  const dispatch: BotCollabService["Service"]["dispatch"] = Effect.fn("BotCollabService.dispatch")(
    function* (input) {
      if (input.tasks.length === 0) {
        return yield* makeBotCollabError("invalid_request", "At least one task is required.");
      }
      const shell = yield* threadManagement
        .getThreadShell(input.coordinatorThreadId)
        .pipe(Effect.mapError((error) => makeBotCollabError("orchestration_error", String(error))));
      if (!shell) {
        return yield* makeBotCollabError(
          "thread_not_found",
          `Thread ${input.coordinatorThreadId} was not found.`,
        );
      }

      const now = yield* nowIso;
      let run: BotRunRecord | null = input.runId ? yield* store.getRun(input.runId) : null;
      if (!run && !input.newRun) {
        run = yield* store.getActiveRunByCoordinator(input.coordinatorThreadId);
      }
      if (!run) {
        const runId = yield* newId("botrun");
        run = {
          id: runId,
          projectId: shell.projectId,
          coordinatorThreadId: input.coordinatorThreadId,
          objective: input.objective?.trim() || input.tasks[0]?.title || "Bot collaboration run",
          status: "active",
          createdAt: now,
          updatedAt: now,
        };
        yield* store.createRun(run);
        yield* recordEvent({
          runId: run.id,
          eventType: "run.created",
          payload: { objective: run.objective, coordinatorThreadId: run.coordinatorThreadId },
          createdAt: now,
        });
      } else {
        yield* store.updateRunStatus(run.id, "active", now);
      }

      const aliasMap = new Map<string, string>();
      const preparedIds: Array<string> = [];
      for (const taskInput of input.tasks) {
        const taskId = yield* newId("bottask");
        preparedIds.push(taskId);
        if (taskInput.alias) aliasMap.set(taskInput.alias, taskId);
      }

      for (const [index, taskInput] of input.tasks.entries()) {
        const taskId = preparedIds[index]!;
        let gateId = taskInput.gateId ?? null;
        if (gateId === null && taskInput.requiresGate === true) {
          const createdGateId = yield* newId("botgate");
          gateId = createdGateId;
          yield* store.createGate({
            id: createdGateId,
            runId: run.id,
            title: taskInput.gateTitle?.trim() || `Approve: ${taskInput.title}`,
            question:
              taskInput.gateQuestion?.trim() ||
              `Approve executing worker task "${taskInput.title}"?`,
            blockedTaskIds: [taskId],
            status: "pending",
            resolutionNote: null,
            resolvedBy: null,
            createdAt: now,
            resolvedAt: null,
          });
          yield* recordEvent({
            runId: run.id,
            taskId,
            eventType: "gate.created",
            payload: { gateId: createdGateId, title: taskInput.gateTitle ?? taskInput.title },
            createdAt: now,
          });
        }

        const dependsOn = (taskInput.dependsOn ?? []).map((dep) => aliasMap.get(dep) ?? dep);
        yield* store.createTask({
          id: taskId,
          runId: run.id,
          title: taskInput.title.trim(),
          spec: taskInput.spec.trim(),
          dependsOn,
          gateId,
          target: taskInput.target ?? null,
          status: "queued",
          dispatchId: null,
          workerThreadId: null,
          providerInstanceId: null,
          model: null,
          worktreePath: null,
          branch: null,
          resultStatus: null,
          summary: null,
          result: null,
          changedFiles: [],
          workerDoneSubmittedAt: null,
          errorMessage: null,
          lastActivityAt: null,
          stuckNotifiedAt: null,
          createdAt: now,
          updatedAt: now,
        });
        yield* recordEvent({
          runId: run.id,
          taskId,
          eventType: "task.queued",
          payload: { title: taskInput.title, dependsOn, gateId },
          createdAt: now,
        });
      }

      yield* scheduleReadyTasks(run.id);
      const updatedRun = (yield* store.getRun(run.id)) ?? run;
      const allTasks = yield* store.listTasksByRun(run.id);
      const createdTasks = allTasks.filter((task) => preparedIds.includes(task.id));
      return { run: updatedRun, tasks: createdTasks };
    },
  );

  const resolveWorkerTask = Effect.fn("BotCollabService.resolveWorkerTask")(function* (input: {
    readonly callerThreadId: ThreadId;
    readonly taskId?: string | undefined;
  }) {
    const task = input.taskId
      ? yield* store.getTask(input.taskId)
      : yield* store.getTaskByWorkerThread(input.callerThreadId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", "No matching bot worker task was found.");
    }
    return task;
  });

  const ask: BotCollabService["Service"]["ask"] = Effect.fn("BotCollabService.ask")(
    function* (input) {
      const task = yield* resolveWorkerTask({
        callerThreadId: input.callerThreadId,
        taskId: input.taskId,
      });
      const dispatchId = input.dispatchId ?? task.dispatchId;
      if (!dispatchId || (task.dispatchId && dispatchId !== task.dispatchId)) {
        return yield* makeBotCollabError(
          "dispatch_mismatch",
          "Dispatch ID does not match active worker dispatch.",
        );
      }
      if (task.workerDoneSubmittedAt !== null) {
        return yield* makeBotCollabError(
          "already_settled",
          "This worker already submitted worker_done.",
        );
      }
      const run = yield* store.getRun(task.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${task.runId} not found.`);
      }

      const now = yield* nowIso;
      const questionId = yield* newId("botq");
      const question: BotQuestionRecord = {
        id: questionId,
        runId: task.runId,
        taskId: task.id,
        dispatchId,
        workerThreadId: task.workerThreadId ?? input.callerThreadId,
        question: input.question.trim(),
        options: input.options ?? [],
        status: "pending",
        answer: null,
        answeredBy: null,
        createdAt: now,
        answeredAt: null,
      };
      yield* store.createQuestion(question);
      yield* store.updateTask(task.id, {
        status: "waiting_reply",
        lastActivityAt: now,
        stuckNotifiedAt: null,
        updatedAt: now,
      });
      yield* recordEvent({
        runId: task.runId,
        taskId: task.id,
        eventType: "task.ask",
        payload: { questionId, question: question.question },
        createdAt: now,
      });
      yield* publishSnapshot;
      yield* wakeCoordinator(
        run,
        [
          `[Bot Worker Question]`,
          `Task: ${task.id} (${task.title})`,
          `Question ID: ${questionId}`,
          `Question: ${question.question}`,
          ...(question.options.length > 0 ? [`Options: ${question.options.join(" | ")}`] : []),
          `Reply with \`bot_reply\` (questionId: "${questionId}") or answer directly in the Bot Panel.`,
        ].join("\n"),
        `ask:${questionId}`,
        task.workerThreadId,
      );
      const updatedTask = (yield* store.getTask(task.id)) ?? task;
      return { question, task: updatedTask };
    },
  );

  const reply: BotCollabService["Service"]["reply"] = Effect.fn("BotCollabService.reply")(
    function* (input) {
      const existing = yield* store.getQuestion(input.questionId);
      if (!existing) {
        return yield* makeBotCollabError(
          "question_not_found",
          `Question ${input.questionId} was not found.`,
        );
      }
      if (existing.status !== "pending") {
        return yield* makeBotCollabError(
          "already_answered",
          `Question ${input.questionId} was already answered.`,
        );
      }
      const task = yield* store.getTask(existing.taskId);
      const run = yield* store.getRun(existing.runId);
      if (!task || !run) {
        return yield* makeBotCollabError(
          "task_not_found",
          `Task ${existing.taskId} was not found.`,
        );
      }
      const now = yield* nowIso;
      const updated = yield* store.answerQuestion({
        questionId: input.questionId,
        answer: input.answer.trim(),
        answeredBy: input.answeredBy,
        now,
      });
      if (!updated) {
        return yield* makeBotCollabError(
          "already_answered",
          `Question ${input.questionId} was already answered.`,
        );
      }
      if (task.workerDoneSubmittedAt === null) {
        yield* store.updateTask(task.id, {
          status: "running",
          lastActivityAt: now,
          stuckNotifiedAt: null,
          updatedAt: now,
        });
      }
      yield* recordEvent({
        runId: existing.runId,
        taskId: existing.taskId,
        eventType: "task.reply",
        payload: { questionId: input.questionId, answeredBy: input.answeredBy },
        createdAt: now,
      });
      yield* publishSnapshot;

      const workerThreadId = existing.workerThreadId;
      yield* sendMessageToThread({
        projectId: ProjectId.make(run.projectId),
        threadId: ThreadId.make(workerThreadId),
        senderThreadId: ThreadId.make(run.coordinatorThreadId),
        text: [
          `[Reply from ${input.answeredBy}]`,
          `Question ID: ${input.questionId}`,
          `Question: ${existing.question}`,
          `Answer: ${input.answer.trim()}`,
          ``,
          `Continue your task and call \`bot_worker_done\` once finished.`,
        ].join("\n"),
        mode: "auto",
        keyPrefix: `reply:${input.questionId}`,
      });

      const updatedQuestion = (yield* store.getQuestion(input.questionId)) ?? existing;
      const updatedTask = (yield* store.getTask(existing.taskId)) ?? task;
      return { question: updatedQuestion, task: updatedTask };
    },
  );

  const workerDone: BotCollabService["Service"]["workerDone"] = Effect.fn(
    "BotCollabService.workerDone",
  )(function* (input) {
    const task = yield* resolveWorkerTask({
      callerThreadId: input.callerThreadId,
      taskId: input.taskId,
    });
    const dispatchId = input.dispatchId ?? task.dispatchId;
    if (!dispatchId || (task.dispatchId && dispatchId !== task.dispatchId)) {
      return yield* makeBotCollabError(
        "dispatch_mismatch",
        "Dispatch ID does not match active worker dispatch.",
      );
    }
    if (task.workerDoneSubmittedAt !== null) {
      return yield* makeBotCollabError(
        "already_submitted",
        `worker_done was already submitted for task ${task.id} at ${task.workerDoneSubmittedAt}. Each worker may report completion only once.`,
      );
    }

    let changedFiles = [...(input.changedFiles ?? [])];
    if (changedFiles.length === 0 && task.worktreePath) {
      const status = yield* gitDriver
        .status({ cwd: task.worktreePath })
        .pipe(Effect.orElseSucceed(() => null));
      if (status && status.workingTree.files.length > 0) {
        changedFiles = status.workingTree.files.map((file) => file.path);
      }
    }

    const now = yield* nowIso;
    const accepted = yield* store.submitWorkerDoneOnce({
      taskId: task.id,
      dispatchId,
      resultStatus: input.status,
      summary: input.summary.trim(),
      result: input.result?.trim() ?? null,
      changedFiles,
      now,
    });
    if (!accepted) {
      return yield* makeBotCollabError(
        "already_submitted",
        `worker_done was already submitted for task ${task.id}.`,
      );
    }

    yield* store.closePendingQuestionsForTask(task.id, now);
    yield* recordEvent({
      runId: task.runId,
      taskId: task.id,
      eventType: "task.worker_done",
      payload: {
        dispatchId,
        status: input.status,
        summary: input.summary.trim(),
        changedFiles,
      },
      createdAt: now,
    });

    yield* scheduleReadyTasks(task.runId);
    const runStatus = yield* recomputeRunStatus(task.runId);
    const run = yield* store.getRun(task.runId);
    const updatedTask = (yield* store.getTask(task.id)) ?? task;
    if (run) {
      yield* wakeCoordinator(
        run,
        [
          `[Bot Worker Done]`,
          `Task: ${task.id} (${task.title})`,
          `Status: ${input.status}`,
          ...(task.worktreePath
            ? [`Worktree: ${task.worktreePath} (${task.branch ?? "detached"})`]
            : []),
          `Changed Files: ${changedFiles.length > 0 ? changedFiles.join(", ") : "(none)"}`,
          `Summary: ${input.summary.trim()}`,
          ...(input.result?.trim() ? [`Result:\n${input.result.trim()}`] : []),
          `Run Status: ${runStatus}`,
        ].join("\n"),
        `done:${task.id}:${dispatchId}`,
        task.workerThreadId,
      );
    }
    yield* publishSnapshot;
    return { task: updatedTask, runStatus };
  });

  const gateCreate: BotCollabService["Service"]["gateCreate"] = Effect.fn(
    "BotCollabService.gateCreate",
  )(function* (input) {
    const run = input.runId
      ? yield* store.getRun(input.runId)
      : yield* store.getActiveRunByCoordinator(input.coordinatorThreadId);
    if (!run) {
      return yield* makeBotCollabError(
        "run_not_found",
        "No active bot collaboration run found for this thread.",
      );
    }
    const now = yield* nowIso;
    const gateId = yield* newId("botgate");
    const blockedTaskIds = [...(input.blockedTaskIds ?? [])];
    const gate: BotGateRecord = {
      id: gateId,
      runId: run.id,
      title: input.title.trim(),
      question: input.question.trim(),
      blockedTaskIds,
      status: "pending",
      resolutionNote: null,
      resolvedBy: null,
      createdAt: now,
      resolvedAt: null,
    };
    yield* store.createGate(gate);
    for (const taskId of blockedTaskIds) {
      const task = yield* store.getTask(taskId);
      if (
        task &&
        task.runId === run.id &&
        (task.status === "queued" || task.status === "waiting_gate")
      ) {
        yield* store.updateTask(taskId, {
          gateId,
          status: "waiting_gate",
          updatedAt: now,
        });
      }
    }
    yield* recordEvent({
      runId: run.id,
      eventType: "gate.created",
      payload: { gateId, title: gate.title, blockedTaskIds },
      createdAt: now,
    });
    yield* publishSnapshot;
    return gate;
  });

  const gateResolve: BotCollabService["Service"]["gateResolve"] = Effect.fn(
    "BotCollabService.gateResolve",
  )(function* (input) {
    const existing = yield* store.getGate(input.gateId);
    if (!existing) {
      return yield* makeBotCollabError("gate_not_found", `Gate ${input.gateId} not found.`);
    }
    if (existing.status !== "pending") {
      return yield* makeBotCollabError(
        "gate_already_resolved",
        `Gate ${input.gateId} is already ${existing.status}.`,
      );
    }
    const now = yield* nowIso;
    const resolved = yield* store.resolveGate({
      gateId: input.gateId,
      status: input.decision,
      resolutionNote: input.note?.trim() ?? null,
      resolvedBy: input.resolvedBy,
      now,
    });
    if (!resolved) {
      return yield* makeBotCollabError(
        "gate_already_resolved",
        `Gate ${input.gateId} was already resolved.`,
      );
    }
    yield* recordEvent({
      runId: existing.runId,
      eventType: input.decision === "approved" ? "gate.approved" : "gate.rejected",
      payload: { gateId: existing.id, note: input.note ?? null, resolvedBy: input.resolvedBy },
      createdAt: now,
    });
    yield* scheduleReadyTasks(existing.runId);
    const run = yield* store.getRun(existing.runId);
    if (run) {
      yield* wakeCoordinator(
        run,
        [
          `[Decision Gate ${input.decision.toUpperCase()}]`,
          `Gate: ${existing.id} (${existing.title})`,
          `Decision: ${input.decision} by ${input.resolvedBy}`,
          ...(input.note?.trim() ? [`Note: ${input.note.trim()}`] : []),
        ].join("\n"),
        `gate:${existing.id}:${input.decision}`,
      );
    }
    yield* publishSnapshot;
    return (yield* store.getGate(input.gateId)) ?? existing;
  });

  const cancelTask: BotCollabService["Service"]["cancelTask"] = Effect.fn(
    "BotCollabService.cancelTask",
  )(function* (taskId) {
    const task = yield* store.getTask(taskId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", `Task ${taskId} not found.`);
    }
    const now = yield* nowIso;
    if (task.workerThreadId) {
      yield* threadManagement
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`bot:cancel:${taskId}:${now}`),
          threadId: ThreadId.make(task.workerThreadId),
          reason: "Cancelled by user from Bot panel.",
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    yield* store.updateTask(taskId, {
      status: "failed",
      resultStatus: "failed",
      summary: "Cancelled.",
      errorMessage: "Cancelled.",
      updatedAt: now,
    });
    yield* store.closePendingQuestionsForTask(taskId, now);
    yield* recordEvent({
      runId: task.runId,
      taskId,
      eventType: "task.failed",
      payload: { reason: "cancelled" },
      createdAt: now,
    });
    yield* scheduleReadyTasks(task.runId);
    yield* publishSnapshot;
    return (yield* store.getTask(taskId)) ?? task;
  });

  const handleDomainEvent = Effect.fn("BotCollabService.handleDomainEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    const task = yield* store.getTaskByWorkerThread(event.threadId);
    if (!task) return;
    const now = yield* nowIso;

    if (event.type === "thread.created" || event.type === "thread.metadata-updated") {
      const worktreePath = event.payload.worktreePath ?? task.worktreePath;
      const branch = event.payload.branch ?? task.branch;
      if (worktreePath !== task.worktreePath || branch !== task.branch) {
        yield* store.updateTask(task.id, { worktreePath, branch, updatedAt: now });
        yield* publishSnapshot;
      }
      return;
    }

    if (event.type === "turn-item.updated" || event.type === "message.updated") {
      if (task.status === "running" || task.status === "stuck") {
        yield* store.updateTask(task.id, {
          status: "running",
          lastActivityAt: now,
          stuckNotifiedAt: null,
          updatedAt: now,
        });
        if (task.status === "stuck") yield* publishSnapshot;
      }
      return;
    }

    if (event.type === "run.updated") {
      if (event.payload.status === "running" || event.payload.status === "starting") {
        if (task.status === "stuck") {
          yield* store.updateTask(task.id, {
            status: "running",
            lastActivityAt: now,
            stuckNotifiedAt: null,
            updatedAt: now,
          });
          yield* publishSnapshot;
        } else if (task.status === "running") {
          yield* store.updateTask(task.id, { lastActivityAt: now, updatedAt: now });
        }
        return;
      }

      if (
        (event.payload.status === "failed" || event.payload.status === "interrupted") &&
        (task.status === "running" || task.status === "stuck") &&
        task.workerDoneSubmittedAt === null
      ) {
        const reason = `Worker run ended with status "${event.payload.status}".`;
        yield* store.updateTask(task.id, {
          status: "failed",
          resultStatus: "failed",
          summary: reason,
          errorMessage: reason,
          updatedAt: now,
        });
        yield* recordEvent({
          runId: task.runId,
          taskId: task.id,
          eventType: "task.failed",
          payload: { reason },
          createdAt: now,
        });
        yield* scheduleReadyTasks(task.runId);
        const run = yield* store.getRun(task.runId);
        if (run) {
          yield* wakeCoordinator(
            run,
            `[Bot Worker Failed]\nTask: ${task.id} (${task.title})\nReason: ${reason}`,
            `fail:${task.id}:${event.payload.id}`,
            task.workerThreadId,
          );
        }
        yield* publishSnapshot;
        return;
      }

      if (
        event.payload.status === "completed" &&
        (task.status === "running" || task.status === "stuck") &&
        task.workerDoneSubmittedAt === null
      ) {
        const run = yield* store.getRun(task.runId);
        if (run) {
          yield* wakeCoordinator(
            run,
            `[Bot Worker Escalation]\nTask ${task.id} (${task.title}) ended its turn without calling \`bot_ask\` or \`bot_worker_done\`. Inspect thread ${task.workerThreadId} or ask it to report completion.`,
            `escalate:${task.id}:${event.payload.id}`,
            task.workerThreadId,
          );
        }
      }
    }
  });

  const runWatchdogPass = Effect.gen(function* () {
    const activeTasks = yield* store.listActiveTasks();
    if (activeTasks.length === 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const now = yield* nowIso;
    const timeoutMs = readWatchdogTimeoutMs();

    for (const task of activeTasks) {
      if (task.status !== "running") continue;
      const lastMs = Date.parse(task.lastActivityAt ?? task.updatedAt);
      if (!Number.isFinite(lastMs) || nowMs - lastMs < timeoutMs) continue;
      yield* store.updateTask(task.id, {
        status: "stuck",
        stuckNotifiedAt: now,
        updatedAt: now,
      });
      yield* recordEvent({
        runId: task.runId,
        taskId: task.id,
        eventType: "task.stuck",
        payload: { idleMs: nowMs - lastMs },
        createdAt: now,
      });
      const run = yield* store.getRun(task.runId);
      if (run) {
        yield* wakeCoordinator(
          run,
          `[Bot Watchdog Alert]\nWorker task ${task.id} (${task.title}) has had no activity for ${Math.round((nowMs - lastMs) / 1000)}s and is marked stuck.`,
          `stuck:${task.id}:${nowMs}`,
          task.workerThreadId,
        );
      }
      yield* publishSnapshot;
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  const reconcileOnStartup = Effect.gen(function* () {
    const activeTasks = yield* store.listActiveTasks();
    const runIds = new Set<string>();
    const now = yield* nowIso;
    for (const task of activeTasks) {
      runIds.add(task.runId);
      if ((task.status === "running" || task.status === "stuck") && task.workerThreadId) {
        const shell = yield* threadManagement
          .getThreadShell(ThreadId.make(task.workerThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null) {
          yield* store.updateTask(task.id, {
            status: "failed",
            resultStatus: "failed",
            summary: "Worker thread no longer exists.",
            errorMessage: "Worker thread deleted.",
            updatedAt: now,
          });
        }
      }
    }
    for (const runId of runIds) {
      yield* scheduleReadyTasks(runId);
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  yield* forkParked(
    Effect.gen(function* () {
      yield* reconcileOnStartup;
      const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      yield* eventSink.stream({ afterSequence, bounded: true }).pipe(
        Stream.runForEach((stored) =>
          handleDomainEvent(stored.event).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
      return yield* Effect.forever(
        Effect.sleep(Duration.millis(WATCHDOG_CHECK_INTERVAL_MS)).pipe(
          Effect.andThen(runWatchdogPass),
        ),
      );
    }),
  );

  return BotCollabService.of({
    getSnapshot: store.getSnapshot,
    subscribeChanges: Stream.fromPubSub(updatesPubSub),
    dispatch,
    ask,
    reply,
    workerDone,
    gateCreate,
    gateResolve,
    cancelTask,
  });
});

export const layer = Layer.effect(BotCollabService, make).pipe(
  Layer.provideMerge(BotCollabStore.layer),
);
