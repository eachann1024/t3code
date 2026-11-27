import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  isProviderAvailable,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { withLegacyUltracodeEffort } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  interactionModeRank,
} from "../mcp/delegatedTaskModes.ts";
import type { CallerLimits } from "../mcp/threadAccess.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import type {
  BotCollabSnapshot,
  BotGateRecord,
  BotOutboxRecord,
  BotQuestionRecord,
  BotRunRecord,
  BotTaskRecord,
  BotTaskTarget,
} from "./types.ts";

const DEFAULT_WATCHDOG_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_PREP_WATCHDOG_TIMEOUT_MS = 10 * 60_000;
const WATCHDOG_CHECK_INTERVAL_MS = 30_000;
const EVENT_CHECKPOINT_NAME = "orchestration_event_sink";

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
  readonly callerThreadId?: ThreadId | undefined;
  readonly callerLimits?: CallerLimits | undefined;
  readonly callerLinkOrigin?: OrchestrationV2LinkOrigin | undefined;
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
  readonly callerThreadId?: ThreadId | undefined;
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
  readonly callerThreadId?: ThreadId | undefined;
}

export interface BotCancelTaskInput {
  readonly taskId: string;
  readonly callerThreadId?: ThreadId | undefined;
}

export interface BotCleanupWorktreeInput {
  readonly taskId: string;
  readonly callerThreadId?: ThreadId | undefined;
}

export interface BotCleanupWorktreeResult {
  readonly taskId: string;
  readonly cleaned: boolean;
  readonly removedPaths: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  readonly reason: string | null;
}

function readWatchdogTimeoutMs(): number {
  const raw = process.env["T3_FORK_BOT_WATCHDOG_MS"];
  if (!raw) return DEFAULT_WATCHDOG_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_WATCHDOG_TIMEOUT_MS;
}

function readPrepWatchdogTimeoutMs(execTimeoutMs: number): number {
  return Math.min(Math.max(execTimeoutMs * 2, DEFAULT_PREP_WATCHDOG_TIMEOUT_MS), 30 * 60_000);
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

function minRuntimeMode(a: RuntimeMode, b: RuntimeMode | undefined): RuntimeMode {
  if (b === undefined) return a;
  return runtimeModeRank(b) < runtimeModeRank(a) ? b : a;
}

function minInteractionMode(
  a: ProviderInteractionMode,
  b: ProviderInteractionMode | undefined,
): ProviderInteractionMode {
  if (b === undefined) return a;
  return interactionModeRank(b) < interactionModeRank(a) ? b : a;
}

function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

function detectCycleInDag(adjacency: ReadonlyMap<string, ReadonlyArray<string>>): string | null {
  // 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Map<string, number>();
  const stack: Array<string> = [];

  const dfs = (node: string): string | null => {
    state.set(node, 1);
    stack.push(node);
    const deps = adjacency.get(node) ?? [];
    for (const dep of deps) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const cycleStart = stack.indexOf(dep);
        return [...stack.slice(cycleStart), dep].join(" -> ");
      }
      if (depState === 0) {
        const nested = dfs(dep);
        if (nested !== null) return nested;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of adjacency.keys()) {
    if ((state.get(node) ?? 0) === 0) {
      const cycle = dfs(node);
      if (cycle !== null) return cycle;
    }
  }
  return null;
}

function buildCombinedReplyText(
  answeredBy: "coordinator" | "user",
  batch: ReadonlyArray<BotQuestionRecord>,
): string {
  const blocks = batch.map((q, index) => {
    const header =
      batch.length > 1
        ? `Question ${index + 1} (${q.id}): ${q.question}`
        : `Question ID: ${q.id}\nQuestion: ${q.question}`;
    return `${header}\nAnswer: ${q.answer ?? ""}`;
  });
  return [
    `[Reply from ${answeredBy}]`,
    ...blocks,
    ``,
    `Continue your task and call \`bot_worker_done\` once finished.`,
  ].join("\n");
}

function makeShortId(uuid: string, prefix: string): string {
  return `${prefix}_${uuid.replaceAll("-", "").slice(0, 16)}`;
}

export class BotCollabService extends Context.Service<
  BotCollabService,
  {
    readonly getSnapshot: (runId?: string) => Effect.Effect<BotCollabSnapshot>;
    readonly getSnapshotForCaller: (input: {
      readonly callerThreadId: ThreadId;
      readonly runId?: string | undefined;
    }) => Effect.Effect<BotCollabSnapshot, BotCollabError>;
    readonly subscribeChanges: Stream.Stream<BotCollabSnapshot>;
    readonly subscribeWithSnapshot: Stream.Stream<BotCollabSnapshot>;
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
    readonly cancelTask: (
      input: BotCancelTaskInput,
    ) => Effect.Effect<BotTaskRecord, BotCollabError>;
    readonly cleanupWorktree: (
      input: BotCleanupWorktreeInput,
    ) => Effect.Effect<BotCleanupWorktreeResult, BotCollabError>;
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
  const taskFolders = yield* TaskFolders.TaskFolders;
  const fs = yield* FileSystem.FileSystem;
  const eventSink = yield* EventSink.EventSinkV2;
  const random = yield* SecureRandom.SecureRandom;

  const updatesPubSub = yield* Effect.acquireRelease(
    PubSub.sliding<BotCollabSnapshot>(64),
    PubSub.shutdown,
  );
  const outboxSemaphore = Semaphore.makeUnsafe(1);
  const runSemaphores = new Map<string, Semaphore.Semaphore>();
  const withRunLock = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) => {
    let sem = runSemaphores.get(runId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      runSemaphores.set(runId, sem);
    }
    return sem.withPermits(1)(effect);
  };

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const newId = (prefix: string) =>
    random.uuidV4().pipe(Effect.map((uuid) => makeShortId(uuid, prefix)));

  const publishSnapshot = Effect.gen(function* () {
    const snapshot = yield* store.getSnapshot();
    yield* PubSub.publish(updatesPubSub, snapshot);
  }).pipe(Effect.ignoreCause({ log: true }));

  const subscribeWithSnapshot: Stream.Stream<BotCollabSnapshot> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(updatesPubSub);
      const initial = yield* store.getSnapshot();
      let lastVersion = initial.version;
      const live = Stream.fromSubscription(subscription).pipe(
        Stream.filter((snapshot) => {
          if (snapshot.version <= lastVersion) return false;
          lastVersion = snapshot.version;
          return true;
        }),
      );
      return Stream.concat(Stream.make(initial), live);
    }),
  );

  const makeOutboxInput = Effect.fn("BotCollabService.makeOutboxInput")(function* (input: {
    readonly dedupeKey: string;
    readonly kind: BotOutboxRecord["kind"];
    readonly runId: string;
    readonly taskId?: string | null;
    readonly projectId: string;
    readonly targetThreadId: string;
    readonly senderThreadId?: string | null;
    readonly waitForRunId?: string | null;
    readonly text: string;
    readonly mode: "auto" | "queue";
    readonly createdAt: string;
  }) {
    const uuid = yield* random.uuidV4();
    const nowMs = yield* Clock.currentTimeMillis;
    const prefix = input.kind === "worker_reply" ? "reply" : "wake";
    return {
      id: makeShortId(uuid, "botout"),
      dedupeKey: input.dedupeKey,
      kind: input.kind,
      runId: input.runId,
      taskId: input.taskId ?? null,
      projectId: input.projectId,
      targetThreadId: input.targetThreadId,
      senderThreadId: input.senderThreadId ?? null,
      waitForRunId: input.waitForRunId ?? null,
      text: input.text,
      commandId: CommandId.make(`bot:${prefix}:${uuid}`),
      messageId: MessageId.make(`bot-msg:${prefix}:${uuid}`),
      mode: input.mode,
      nextAttemptAtMs: nowMs,
      createdAt: input.createdAt,
    } satisfies BotCollabStore.NewOutboxInput;
  });

  const isPermanentDeliveryError = (detail: string): boolean => {
    const lower = detail.toLowerCase();
    return (
      lower.includes("not found") ||
      lower.includes("deleted") ||
      lower.includes("archived") ||
      lower.includes("missing")
    );
  };

  const flushOutbox = outboxSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const pending = yield* store.listPendingOutbox(nowMs);
      if (pending.length === 0) return;

      const now = yield* nowIso;
      for (const item of pending) {
        if (item.kind === "worker_reply" && item.taskId !== null) {
          const task = yield* store.getTask(item.taskId);
          if (
            !task ||
            task.status === "completed" ||
            task.status === "failed" ||
            task.workerDoneSubmittedAt !== null
          ) {
            yield* store.markOutboxDead(item.id, "Worker task is already settled.");
            continue;
          }
        }

        const shell = yield* threadManagement
          .getThreadShell(ThreadId.make(item.targetThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
          yield* store.markOutboxDead(
            item.id,
            `Target thread ${item.targetThreadId} is no longer available.`,
          );
          continue;
        }

        if (
          item.kind === "worker_reply" &&
          item.waitForRunId !== null &&
          shell.activeRunId === item.waitForRunId
        ) {
          // Wait until the worker's ask turn settles so reply triggers a clean turn without mid-turn injection.
          continue;
        }

        const sendExit = yield* threadManagement
          .sendToThread({
            projectId: ProjectId.make(item.projectId),
            commandId: CommandId.make(item.commandId),
            threadId: ThreadId.make(item.targetThreadId),
            ...(item.senderThreadId ? { senderThreadId: ThreadId.make(item.senderThreadId) } : {}),
            messageId: MessageId.make(item.messageId),
            text: item.text,
            attachments: [],
            mode: item.mode,
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.exit);

        if (sendExit._tag === "Success") {
          yield* store.markOutboxDelivered(item.id, now);
        } else {
          const errMsg = String(sendExit.cause);
          if (isPermanentDeliveryError(errMsg) || item.attempts >= 12) {
            yield* store.markOutboxDead(item.id, errMsg);
          } else {
            const backoffMs = Math.min(60_000, 1_500 * 2 ** Math.min(item.attempts, 5));
            yield* store.markOutboxRetry(item.id, errMsg, nowMs + backoffMs);
          }
        }
      }
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  const enqueueAndFlushWake = Effect.fn("BotCollabService.enqueueAndFlushWake")(function* (input: {
    readonly run: BotRunRecord;
    readonly taskId?: string | null;
    readonly text: string;
    readonly dedupeKey: string;
    readonly senderThreadId?: string | null;
  }) {
    const outbox = yield* makeOutboxInput({
      dedupeKey: input.dedupeKey,
      kind: "coordinator_wake",
      runId: input.run.id,
      taskId: input.taskId ?? null,
      projectId: input.run.projectId,
      targetThreadId: input.run.coordinatorThreadId,
      senderThreadId: input.senderThreadId ?? null,
      text: input.text,
      mode: "queue",
      createdAt: yield* nowIso,
    });
    yield* store.enqueueOutbox(outbox);
    yield* flushOutbox;
  });

  const resolveTargetConfiguration = Effect.fn("BotCollabService.resolveTargetConfiguration")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly coordinatorSelection: ModelSelection;
      readonly parentRuntimeMode: RuntimeMode;
      readonly parentInteractionMode: ProviderInteractionMode;
      readonly target: BotTaskTarget | null;
    }): Effect.fn.Return<
      {
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
      },
      BotCollabError
    > {
      const providers = yield* providersRegistry.getProviders;
      const capableIds = yield* providerAdapters.list().pipe(Effect.map((ids) => new Set(ids)));

      let provider: ServerProvider | undefined;
      if (input.target?.providerInstanceId) {
        provider = providers.find((entry) => entry.instanceId === input.target?.providerInstanceId);
        if (!provider) {
          return yield* makeBotCollabError(
            "provider_unavailable",
            `Provider instance ${input.target.providerInstanceId} was not found.`,
          );
        }
      } else if (input.target?.driverKind) {
        const driver = ProviderDriverKind.make(input.target.driverKind);
        const candidates = providers.filter(
          (entry) =>
            entry.driver === driver &&
            entry.enabled &&
            entry.installed &&
            entry.auth.status !== "unauthenticated" &&
            isProviderAvailable(entry) &&
            capableIds.has(entry.instanceId),
        );
        for (const candidate of candidates) {
          const enabledForProject = yield* threadManagement
            .isProviderInstanceEnabledForProject({
              projectId: input.projectId,
              instanceId: candidate.instanceId,
            })
            .pipe(Effect.orElseSucceed(() => false));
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
        provider.auth.status === "unauthenticated" ||
        !isProviderAvailable(provider) ||
        !capableIds.has(provider.instanceId)
      ) {
        return yield* makeBotCollabError(
          "provider_unavailable",
          `Target provider ${provider?.instanceId ?? input.coordinatorSelection.instanceId} is unavailable.`,
        );
      }

      const enabledForProject = yield* threadManagement
        .isProviderInstanceEnabledForProject({
          projectId: input.projectId,
          instanceId: provider.instanceId,
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (!enabledForProject) {
        return yield* makeBotCollabError(
          "provider_unavailable",
          `Provider instance ${provider.instanceId} is not enabled for this project.`,
        );
      }

      const model =
        input.target?.model ??
        (provider.instanceId === input.coordinatorSelection.instanceId
          ? input.coordinatorSelection.model
          : provider.models[0]?.slug);
      if (!model) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Provider ${provider.instanceId} has no model available.`,
        );
      }
      if (
        input.target?.model !== undefined &&
        provider.models.length > 0 &&
        !provider.models.some((m) => m.slug === model)
      ) {
        return yield* makeBotCollabError(
          "model_unavailable",
          `Model ${model} is not advertised by provider ${provider.instanceId}.`,
        );
      }

      const advertised = provider.models.find((m) => m.slug === model);
      const descriptors = advertised?.capabilities?.optionDescriptors;
      const requestedOptions = withLegacyUltracodeEffort(descriptors, input.target?.options);
      if (requestedOptions !== undefined) {
        const problems = invalidOptionSelections(requestedOptions, descriptors);
        if (problems.length > 0) {
          return yield* makeBotCollabError(
            "invalid_request",
            `Model ${model} on provider ${provider.instanceId} rejected options: ${problems.join(" ")}`,
          );
        }
        yield* refuseAgentModePick({
          callerRuntimeMode: input.parentRuntimeMode,
          picked: requestedOptions,
          descriptors: descriptors ?? [],
          held:
            provider.instanceId === input.coordinatorSelection.instanceId
              ? input.coordinatorSelection.options
              : undefined,
        }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));
      }

      const sameModelAsParent =
        provider.instanceId === input.coordinatorSelection.instanceId &&
        model === input.coordinatorSelection.model;
      let options = sameModelAsParent
        ? knownOptions(
            withLegacyUltracodeEffort(descriptors, input.coordinatorSelection.options),
            descriptors,
          )
        : undefined;
      if (requestedOptions !== undefined) {
        const merged = new Map(
          (requestedOptions.length === 0 ? [] : (options ?? [])).map((selection) => [
            selection.id,
            selection,
          ]),
        );
        for (const selection of requestedOptions) {
          merged.set(selection.id, selection);
        }
        options = [...merged.values()];
      }

      const modelSelection: ModelSelection = {
        instanceId: provider.instanceId,
        model,
        ...(options !== undefined && options.length > 0 ? { options } : {}),
      };

      const runtimeMode = yield* resolveRuntimeMode(
        input.parentRuntimeMode,
        input.target?.runtimeMode,
        {
          modelSelection,
          supportedRuntimeModes: provider.supportedRuntimeModes,
        },
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      const interactionMode = yield* resolveInteractionMode(
        input.parentInteractionMode,
        input.target?.interactionMode,
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      const allProviderDescriptors = providerOptionDescriptors(provider);
      if (requestedOptions !== undefined && allProviderDescriptors.length > 0 && !descriptors) {
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          picked: requestedOptions,
          descriptors: allProviderDescriptors,
          held:
            provider.instanceId === input.coordinatorSelection.instanceId
              ? input.coordinatorSelection.options
              : undefined,
        }).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));
      }

      return {
        modelSelection,
        runtimeMode,
        interactionMode,
        supportedRuntimeModes: provider.supportedRuntimeModes,
      };
    },
  );

  const launchWorkerTask = Effect.fn("BotCollabService.launchWorkerTask")(function* (
    run: BotRunRecord,
    task: BotTaskRecord,
    resumeDispatchId?: string,
  ): Effect.fn.Return<
    { readonly kind: "launched" | "failed" | "skipped"; readonly task: BotTaskRecord | null },
    never
  > {
    const now = yield* nowIso;
    let claimed: BotTaskRecord | null = task;
    let dispatchId = resumeDispatchId;

    if (dispatchId === undefined) {
      dispatchId = yield* newId("botdisp");
      claimed = yield* store.claimTaskForLaunch({
        taskId: task.id,
        runId: run.id,
        dispatchId,
        now,
      });
      if (claimed === null) {
        return { kind: "skipped" as const, task: null };
      }
    }

    const activeTask = claimed;
    const activeDispatchId = dispatchId;

    const executeLaunch = Effect.gen(function* () {
      const coordinatorThreadId = ThreadId.make(run.coordinatorThreadId);
      const coordinatorShell = yield* threadManagement
        .getThreadShell(coordinatorThreadId)
        .pipe(Effect.mapError((error) => makeBotCollabError("orchestration_error", String(error))));
      if (!coordinatorShell || coordinatorShell.deletedAt !== null) {
        return yield* makeBotCollabError(
          "coordinator_not_found",
          `Coordinator thread ${run.coordinatorThreadId} was not found.`,
        );
      }

      const activeLimit = yield* DispatchModeLimit;
      const effectiveParentRuntime = minRuntimeMode(
        coordinatorShell.runtimeMode,
        activeLimit?.runtimeMode,
      );
      const effectiveParentInteraction = minInteractionMode(
        coordinatorShell.interactionMode,
        activeLimit?.interactionMode,
      );

      const resolved = yield* resolveTargetConfiguration({
        projectId: ProjectId.make(run.projectId),
        coordinatorSelection: coordinatorShell.modelSelection,
        parentRuntimeMode: effectiveParentRuntime,
        parentInteractionMode: effectiveParentInteraction,
        target: activeTask.target,
      });

      const taskRuntimeMode = yield* resolveRuntimeMode(
        effectiveParentRuntime,
        activeTask.runtimeMode ?? undefined,
        {
          modelSelection: resolved.modelSelection,
          supportedRuntimeModes: resolved.supportedRuntimeModes,
        },
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      const taskInteractionMode = yield* resolveInteractionMode(
        effectiveParentInteraction,
        activeTask.interactionMode ?? undefined,
      ).pipe(Effect.mapError((err) => makeBotCollabError(err.code, err.message)));

      if (
        coordinatorShell.linkOrigin !== undefined &&
        activeTask.linkOrigin !== null &&
        coordinatorShell.linkOrigin.sessionId !== activeTask.linkOrigin.sessionId
      ) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Task ${activeTask.id} link origin does not match coordinator thread link origin.`,
        );
      }
      const effectiveLinkOrigin = activeTask.linkOrigin ?? coordinatorShell.linkOrigin ?? undefined;

      const projectId = ProjectId.make(run.projectId);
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
                Effect.map((r) => r.commitSha),
                Effect.orElseSucceed(() => "HEAD"),
              );
        workspaceStrategy = {
          type: "worktree",
          baseRef,
          startFromOrigin: false,
        };
      }

      const commandId = CommandId.make(`bot:launch:${activeTask.id}:${activeDispatchId}`);
      const launchResult = yield* threadLaunch
        .launch({
          commandId,
          projectId,
          title: `[Bot] ${activeTask.title}`,
          titleRenamed: true,
          modelSelection: resolved.modelSelection,
          runtimeMode: taskRuntimeMode,
          interactionMode: taskInteractionMode,
          ...(effectiveLinkOrigin !== undefined ? { linkOrigin: effectiveLinkOrigin } : {}),
          workspaceStrategy,
          createdBy: "agent",
          creationSource: "mcp",
          initialMessage: {
            senderThreadId: coordinatorThreadId,
            text: buildWorkerPreamble({
              runId: run.id,
              taskId: activeTask.id,
              dispatchId: activeDispatchId,
              coordinatorThreadId: run.coordinatorThreadId,
              title: activeTask.title,
              spec: activeTask.spec,
            }),
            attachments: [],
          },
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: taskRuntimeMode,
            interactionMode: taskInteractionMode,
          }),
          Effect.mapError((error) =>
            makeBotCollabError(
              "launch_failed",
              `Failed to launch worker for ${activeTask.id}: ${error.message}`,
            ),
          ),
        );

      const attachNow = yield* nowIso;
      const attached = yield* store.attachWorkerThread({
        taskId: activeTask.id,
        dispatchId: activeDispatchId,
        workerThreadId: launchResult.threadId,
        providerInstanceId: resolved.modelSelection.instanceId,
        model: resolved.modelSelection.model,
        worktreePath: launchResult.projection.thread.worktreePath,
        branch: launchResult.projection.thread.branch,
        now: attachNow,
      });
      return attached;
    });

    const exit = yield* executeLaunch.pipe(Effect.exit);
    if (exit._tag === "Success") {
      return { kind: "launched" as const, task: exit.value };
    }
    const failNow = yield* nowIso;
    const reason = String(exit.cause);
    const failed = yield* store.failTaskFromNonTerminal({
      taskId: activeTask.id,
      expectedStatuses: ["queued", "running", "stuck"],
      dispatchId: activeDispatchId,
      summary: reason,
      errorMessage: reason,
      now: failNow,
      eventType: "task.failed",
      payload: { reason: "launch_failed", error: reason },
    });
    return { kind: "failed" as const, task: failed };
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
    yield* withRunLock(
      runId,
      Effect.gen(function* () {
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

            const missingDep = task.dependsOn.find((depId) => !taskById.has(depId));
            if (missingDep !== undefined) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Missing dependency ${missingDep} in run ${runId}.`,
                errorMessage: `Missing dependency ${missingDep}.`,
                now,
                eventType: "task.failed",
                payload: { reason: "missing_dependency", missingDep },
              });
              if (failed) progressed = true;
              continue;
            }

            const failedDep = task.dependsOn.find(
              (depId) => taskById.get(depId)?.status === "failed",
            );
            if (failedDep !== undefined) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Blocked because upstream task ${failedDep} failed.`,
                errorMessage: `Upstream task ${failedDep} failed.`,
                now,
                eventType: "task.failed",
                payload: { reason: "upstream_failed", failedDep },
              });
              if (failed) progressed = true;
              continue;
            }

            const depsCompleted = task.dependsOn.every(
              (depId) => taskById.get(depId)?.status === "completed",
            );
            if (!depsCompleted) continue;

            const gate = task.gateId ? gateById.get(task.gateId) : undefined;
            if (task.gateId && (!gate || gate.runId !== runId)) {
              const failed = yield* store.failTaskFromNonTerminal({
                taskId: task.id,
                expectedStatuses: ["queued", "waiting_gate"],
                summary: `Gate ${task.gateId} not found in run ${runId}.`,
                errorMessage: `Gate ${task.gateId} missing or cross-run.`,
                now,
                eventType: "task.failed",
                payload: { reason: "invalid_gate", gateId: task.gateId },
              });
              if (failed) progressed = true;
              continue;
            }
            if (gate) {
              if (gate.status === "rejected") {
                const failed = yield* store.failTaskFromNonTerminal({
                  taskId: task.id,
                  expectedStatuses: ["queued", "waiting_gate"],
                  summary: `Gate "${gate.title}" was rejected.`,
                  errorMessage: gate.resolutionNote ?? `Gate ${gate.id} rejected.`,
                  now,
                  eventType: "task.failed",
                  payload: { reason: "gate_rejected", gateId: gate.id },
                });
                if (failed) progressed = true;
                continue;
              }
              if (gate.status === "pending") {
                if (task.status !== "waiting_gate") {
                  const changed = yield* store.markTaskWaitingGate({
                    taskId: task.id,
                    runId,
                    gateId: gate.id,
                    now,
                    payload: { gateId: gate.id },
                  });
                  if (changed) progressed = true;
                }
                continue;
              }
            }

            const launchOutcome = yield* launchWorkerTask(run, task);
            if (launchOutcome.kind === "launched" || launchOutcome.kind === "failed") {
              progressed = true;
            }
          }
        }
        yield* recomputeRunStatus(runId);
        yield* publishSnapshot;
      }),
    );
  });

  const dispatch: BotCollabService["Service"]["dispatch"] = Effect.fn("BotCollabService.dispatch")(
    function* (input) {
      if (input.tasks.length === 0) {
        return yield* makeBotCollabError("invalid_request", "At least one task is required.");
      }
      if (
        input.callerThreadId !== undefined &&
        input.coordinatorThreadId !== input.callerThreadId
      ) {
        return yield* makeBotCollabError(
          "unauthorized",
          "Caller thread does not match coordinatorThreadId.",
        );
      }

      const shell = yield* threadManagement
        .getThreadShell(input.coordinatorThreadId)
        .pipe(Effect.mapError((error) => makeBotCollabError("orchestration_error", String(error))));
      if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
        return yield* makeBotCollabError(
          "thread_not_found",
          `Thread ${input.coordinatorThreadId} was not found or is archived.`,
        );
      }

      const activeLimit = yield* DispatchModeLimit;
      const effectiveParentRuntime = minRuntimeMode(
        minRuntimeMode(shell.runtimeMode, input.callerLimits?.runtimeMode),
        activeLimit?.runtimeMode,
      );
      const effectiveParentInteraction = minInteractionMode(
        minInteractionMode(shell.interactionMode, input.callerLimits?.interactionMode),
        activeLimit?.interactionMode,
      );
      const effectiveLinkOrigin = input.callerLinkOrigin ?? shell.linkOrigin ?? null;

      let existingRun: BotRunRecord | null = null;
      if (input.runId !== undefined) {
        existingRun = yield* store.getRun(input.runId);
        if (!existingRun) {
          return yield* makeBotCollabError("run_not_found", `Run ${input.runId} was not found.`);
        }
        if (existingRun.coordinatorThreadId !== input.coordinatorThreadId) {
          return yield* makeBotCollabError(
            "unauthorized",
            `Run ${input.runId} belongs to a different coordinator thread.`,
          );
        }
      } else if (!input.newRun) {
        existingRun = yield* store.getActiveRunByCoordinator(input.coordinatorThreadId);
      }

      const now = yield* nowIso;
      const runId = existingRun ? existingRun.id : yield* newId("botrun");
      const createRunRecord: BotRunRecord | undefined = existingRun
        ? undefined
        : {
            id: runId,
            projectId: shell.projectId,
            coordinatorThreadId: input.coordinatorThreadId,
            objective: input.objective?.trim() || input.tasks[0]?.title || "Bot collaboration run",
            status: "active",
            createdAt: now,
            updatedAt: now,
          };

      const aliasMap = new Map<string, string>();
      const preparedIds: Array<string> = [];
      for (const taskInput of input.tasks) {
        const taskId = yield* newId("bottask");
        preparedIds.push(taskId);
        if (taskInput.alias) {
          if (aliasMap.has(taskInput.alias)) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Duplicate task alias "${taskInput.alias}" in dispatch batch.`,
            );
          }
          aliasMap.set(taskInput.alias, taskId);
        }
      }
      const preparedIdSet = new Set(preparedIds);
      const existingTasks = existingRun ? yield* store.listTasksByRun(existingRun.id) : [];
      const existingTaskById = new Map(existingTasks.map((t) => [t.id, t]));
      const existingGates = existingRun ? yield* store.listGatesByRun(existingRun.id) : [];
      const existingGateById = new Map(existingGates.map((g) => [g.id, g]));

      // Validate targets, dependencies, gates, and DAG acyclicity BEFORE mutating DB.
      const resolvedConfigs: Array<{
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      }> = [];
      const resolvedDepsList: Array<ReadonlyArray<string>> = [];
      const adjacency = new Map<string, ReadonlyArray<string>>();
      for (const existing of existingTasks) {
        adjacency.set(existing.id, existing.dependsOn);
      }

      const gatesToCreate: Array<BotGateRecord> = [];
      const gateIdByIndex: Array<{
        readonly gateId: string | null;
        readonly initialPending: boolean;
      }> = [];

      for (const [index, taskInput] of input.tasks.entries()) {
        const taskId = preparedIds[index]!;
        const resolvedConfig = yield* resolveTargetConfiguration({
          projectId: shell.projectId,
          coordinatorSelection: shell.modelSelection,
          parentRuntimeMode: effectiveParentRuntime,
          parentInteractionMode: effectiveParentInteraction,
          target: taskInput.target ?? null,
        });
        resolvedConfigs.push({
          runtimeMode: resolvedConfig.runtimeMode,
          interactionMode: resolvedConfig.interactionMode,
        });

        const deps = (taskInput.dependsOn ?? []).map((dep) => aliasMap.get(dep) ?? dep);
        const dedupedDeps = [...new Set(deps)];
        for (const depId of dedupedDeps) {
          if (depId === taskId) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Task "${taskInput.title}" cannot depend on itself (${depId}).`,
            );
          }
          const existingDep = existingTaskById.get(depId);
          if (!preparedIdSet.has(depId) && existingDep === undefined) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Dependency "${depId}" for task "${taskInput.title}" was not found in run ${runId}.`,
            );
          }
          if (existingDep?.status === "failed") {
            return yield* makeBotCollabError(
              "invalid_request",
              `Dependency "${depId}" is already failed and cannot satisfy "${taskInput.title}".`,
            );
          }
        }
        resolvedDepsList.push(dedupedDeps);
        adjacency.set(taskId, dedupedDeps);

        let gateId = taskInput.gateId ?? null;
        let initialPending = false;
        if (gateId !== null) {
          const gate = existingGateById.get(gateId) ?? (yield* store.getGate(gateId));
          if (!gate || gate.runId !== runId) {
            return yield* makeBotCollabError(
              "invalid_request",
              `Gate ${gateId} does not exist in run ${runId}.`,
            );
          }
          if (gate.status === "rejected") {
            return yield* makeBotCollabError(
              "invalid_request",
              `Gate ${gateId} is already rejected.`,
            );
          }
          initialPending = gate.status === "pending";
        } else if (taskInput.requiresGate === true) {
          const createdGateId = yield* newId("botgate");
          gateId = createdGateId;
          initialPending = true;
          gatesToCreate.push({
            id: createdGateId,
            runId,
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
        }
        gateIdByIndex.push({ gateId, initialPending });
      }

      const cycle = detectCycleInDag(adjacency);
      if (cycle !== null) {
        return yield* makeBotCollabError(
          "invalid_request",
          `Cyclic dependency detected in task graph: ${cycle}`,
        );
      }

      const tasksToCreate: Array<BotTaskRecord> = [];
      for (const [index, taskInput] of input.tasks.entries()) {
        const taskId = preparedIds[index]!;
        const cfg = resolvedConfigs[index]!;
        const deps = resolvedDepsList[index]!;
        const { gateId, initialPending } = gateIdByIndex[index]!;
        tasksToCreate.push({
          id: taskId,
          runId,
          title: taskInput.title.trim(),
          spec: taskInput.spec.trim(),
          dependsOn: deps,
          gateId,
          target: taskInput.target ?? null,
          runtimeMode: cfg.runtimeMode,
          interactionMode: cfg.interactionMode,
          linkOrigin: effectiveLinkOrigin,
          status: initialPending ? "waiting_gate" : "queued",
          dispatchId: null,
          workerThreadId: null,
          providerInstanceId: null,
          model: null,
          worktreePath: null,
          branch: null,
          worktreeCleanedAt: null,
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
      }

      yield* store.createDispatchBatch({
        ...(createRunRecord ? { createRun: createRunRecord } : { reactivateRunId: runId }),
        gates: gatesToCreate,
        tasks: tasksToCreate,
        now,
      });

      yield* scheduleReadyTasks(runId);
      const updatedRun = (yield* store.getRun(runId)) ?? createRunRecord ?? existingRun!;
      const allTasks = yield* store.listTasksByRun(runId);
      const createdTasks = allTasks.filter((task) => preparedIdSet.has(task.id));
      return { run: updatedRun, tasks: createdTasks };
    },
  );

  const resolveWorkerTask = Effect.fn("BotCollabService.resolveWorkerTask")(function* (input: {
    readonly callerThreadId: ThreadId;
    readonly taskId?: string | undefined;
    readonly dispatchId?: string | undefined;
    readonly allowedStatuses: ReadonlyArray<BotTaskRecord["status"]>;
  }) {
    const task = input.taskId
      ? yield* store.getTask(input.taskId)
      : yield* store.getTaskByWorkerThread(input.callerThreadId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", "No matching bot worker task was found.");
    }
    if (task.workerThreadId !== input.callerThreadId) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Caller thread ${input.callerThreadId} is not the assigned worker for task ${task.id}.`,
      );
    }
    if (task.dispatchId === null) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${task.id} has no active dispatch yet.`,
      );
    }
    if (input.dispatchId !== undefined && input.dispatchId !== task.dispatchId) {
      return yield* makeBotCollabError(
        "dispatch_mismatch",
        "Dispatch ID does not match active worker dispatch.",
      );
    }
    if (!input.allowedStatuses.includes(task.status)) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${task.id} cannot perform this action while in status "${task.status}".`,
      );
    }
    return task;
  });

  const ask: BotCollabService["Service"]["ask"] = Effect.fn("BotCollabService.ask")(
    function* (input) {
      const task = yield* resolveWorkerTask({
        callerThreadId: input.callerThreadId,
        taskId: input.taskId,
        dispatchId: input.dispatchId,
        allowedStatuses: ["running", "waiting_reply"],
      });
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

      const workerShell = yield* threadManagement
        .getThreadShell(input.callerThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const originRunId = workerShell?.activeRunId ?? null;

      const now = yield* nowIso;
      const questionId = yield* newId("botq");
      const question: BotQuestionRecord = {
        id: questionId,
        runId: task.runId,
        taskId: task.id,
        dispatchId: task.dispatchId!,
        workerThreadId: input.callerThreadId,
        originRunId,
        question: input.question.trim(),
        options: input.options ?? [],
        status: "pending",
        answer: null,
        answeredBy: null,
        createdAt: now,
        answeredAt: null,
        deliveredAt: null,
      };
      const wakeOutbox = yield* makeOutboxInput({
        dedupeKey: `ask:${questionId}`,
        kind: "coordinator_wake",
        runId: run.id,
        taskId: task.id,
        projectId: run.projectId,
        targetThreadId: run.coordinatorThreadId,
        senderThreadId: task.workerThreadId,
        text: [
          `[Bot Worker Question]`,
          `Task: ${task.id} (${task.title})`,
          `Question ID: ${questionId}`,
          `Question: ${question.question}`,
          ...(question.options.length > 0 ? [`Options: ${question.options.join(" | ")}`] : []),
          `Reply with \`bot_reply\` (questionId: "${questionId}") or answer directly in the Bot Panel.`,
        ].join("\n"),
        mode: "queue",
        createdAt: now,
      });

      const res = yield* store.askQuestionAtomically({
        question,
        now,
        outbox: wakeOutbox,
      });
      if (!res.ok || !res.task) {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${task.id} could not transition to waiting_reply.`,
        );
      }
      yield* publishSnapshot;
      yield* flushOutbox;
      return { question: res.question, task: res.task };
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
      const run = yield* store.getRun(existing.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${existing.runId} was not found.`);
      }
      if (input.callerThreadId !== undefined && run.coordinatorThreadId !== input.callerThreadId) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Only coordinator thread ${run.coordinatorThreadId} may reply via bot_reply.`,
        );
      }
      if (existing.status !== "pending") {
        return yield* makeBotCollabError(
          "already_answered",
          `Question ${input.questionId} was already answered.`,
        );
      }

      const now = yield* nowIso;
      const nowMs = yield* Clock.currentTimeMillis;
      const replyUuid = yield* random.uuidV4();
      const res = yield* store.answerQuestionAtomically({
        questionId: input.questionId,
        answer: input.answer.trim(),
        answeredBy: input.answeredBy,
        now,
        makeReplyOutbox: (batch, resumedTask) => {
          const batchKey = batch.map((q) => q.id).join(",");
          let waitForRunId: string | null = null;
          for (let i = batch.length - 1; i >= 0; i--) {
            const candidate = batch[i]?.originRunId ?? null;
            if (candidate !== null) {
              waitForRunId = candidate;
              break;
            }
          }
          return {
            id: makeShortId(replyUuid, "botout"),
            dedupeKey: `reply-batch:${resumedTask.id}:${resumedTask.dispatchId ?? ""}:${batchKey}`,
            kind: "worker_reply",
            runId: run.id,
            taskId: resumedTask.id,
            projectId: run.projectId,
            targetThreadId: resumedTask.workerThreadId ?? existing.workerThreadId,
            senderThreadId: run.coordinatorThreadId,
            waitForRunId,
            text: buildCombinedReplyText(input.answeredBy, batch),
            commandId: CommandId.make(`bot:reply:${replyUuid}`),
            messageId: MessageId.make(`bot-msg:reply:${replyUuid}`),
            mode: "auto",
            nextAttemptAtMs: nowMs,
            createdAt: now,
          };
        },
      });
      if (!res.answered || !res.question || !res.task) {
        return yield* makeBotCollabError(
          "already_answered",
          `Question ${input.questionId} was already answered.`,
        );
      }
      yield* publishSnapshot;
      if (res.resumed) {
        yield* flushOutbox;
      }
      return { question: res.question, task: res.task };
    },
  );

  const workerDone: BotCollabService["Service"]["workerDone"] = Effect.fn(
    "BotCollabService.workerDone",
  )(function* (input) {
    const task = yield* resolveWorkerTask({
      callerThreadId: input.callerThreadId,
      taskId: input.taskId,
      dispatchId: input.dispatchId,
      allowedStatuses: ["running", "stuck"],
    });
    if (task.workerDoneSubmittedAt !== null) {
      return yield* makeBotCollabError(
        "already_submitted",
        `worker_done was already submitted for task ${task.id} at ${task.workerDoneSubmittedAt}.`,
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
      workerThreadId: input.callerThreadId,
      dispatchId: task.dispatchId!,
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

    yield* scheduleReadyTasks(task.runId);
    const runStatus = yield* recomputeRunStatus(task.runId);
    const run = yield* store.getRun(task.runId);
    const updatedTask = (yield* store.getTask(task.id)) ?? task;
    if (run) {
      yield* enqueueAndFlushWake({
        run,
        taskId: task.id,
        text: [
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
        dedupeKey: `done:${task.id}:${task.dispatchId!}`,
        senderThreadId: task.workerThreadId,
      });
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
        "No matching bot collaboration run found for this thread.",
      );
    }
    if (run.coordinatorThreadId !== input.coordinatorThreadId) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Run ${run.id} belongs to coordinator thread ${run.coordinatorThreadId}.`,
      );
    }

    const blockedTaskIds = [...new Set(input.blockedTaskIds ?? [])];
    for (const taskId of blockedTaskIds) {
      const task = yield* store.getTask(taskId);
      if (!task || task.runId !== run.id) {
        return yield* makeBotCollabError(
          "invalid_request",
          `Blocked task ${taskId} does not exist in run ${run.id}.`,
        );
      }
      if (task.status !== "queued" && task.status !== "waiting_gate") {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${taskId} is "${task.status}" and can no longer be blocked by a new gate.`,
        );
      }
    }

    const now = yield* nowIso;
    const gateId = yield* newId("botgate");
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
    yield* store.createGateAndBlockTasks({ gate, now });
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
    const run = yield* store.getRun(existing.runId);
    if (!run) {
      return yield* makeBotCollabError("run_not_found", `Run ${existing.runId} not found.`);
    }
    if (input.callerThreadId !== undefined && run.coordinatorThreadId !== input.callerThreadId) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Only coordinator thread ${run.coordinatorThreadId} or an authorized user may resolve gate ${existing.id}.`,
      );
    }
    if (existing.status !== "pending") {
      return yield* makeBotCollabError(
        "gate_already_resolved",
        `Gate ${input.gateId} is already ${existing.status}.`,
      );
    }
    const now = yield* nowIso;
    const wakeOutbox = yield* makeOutboxInput({
      dedupeKey: `gate:${existing.id}:${input.decision}`,
      kind: "coordinator_wake",
      runId: run.id,
      projectId: run.projectId,
      targetThreadId: run.coordinatorThreadId,
      text: [
        `[Decision Gate ${input.decision.toUpperCase()}]`,
        `Gate: ${existing.id} (${existing.title})`,
        `Decision: ${input.decision} by ${input.resolvedBy}`,
        ...(input.note?.trim() ? [`Note: ${input.note.trim()}`] : []),
      ].join("\n"),
      mode: "queue",
      createdAt: now,
    });

    const resolved = yield* store.resolveGateAndUpdateTasks({
      gateId: input.gateId,
      runId: existing.runId,
      decision: input.decision,
      resolutionNote: input.note?.trim() ?? null,
      resolvedBy: input.resolvedBy,
      now,
      outbox: wakeOutbox,
    });
    if (!resolved) {
      return yield* makeBotCollabError(
        "gate_already_resolved",
        `Gate ${input.gateId} was already resolved.`,
      );
    }
    yield* scheduleReadyTasks(existing.runId);
    yield* flushOutbox;
    yield* publishSnapshot;
    return resolved;
  });

  const cancelTask: BotCollabService["Service"]["cancelTask"] = Effect.fn(
    "BotCollabService.cancelTask",
  )(function* (input) {
    const task = yield* store.getTask(input.taskId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", `Task ${input.taskId} not found.`);
    }
    const run = yield* store.getRun(task.runId);
    if (
      input.callerThreadId !== undefined &&
      (!run || run.coordinatorThreadId !== input.callerThreadId)
    ) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Only coordinator thread may cancel task ${input.taskId}.`,
      );
    }
    const now = yield* nowIso;
    const cancelled = yield* store.cancelTaskAtomically({ taskId: input.taskId, now });
    if (!cancelled.updated || !cancelled.task) {
      return yield* makeBotCollabError(
        "already_settled",
        `Task ${input.taskId} is already in terminal status "${task.status}" and cannot be cancelled.`,
      );
    }
    if (cancelled.task.workerThreadId) {
      yield* threadManagement
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`bot:cancel:${input.taskId}:${now}`),
          threadId: ThreadId.make(cancelled.task.workerThreadId),
          reason: "Cancelled by user from Bot panel.",
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    yield* scheduleReadyTasks(cancelled.task.runId);
    yield* publishSnapshot;
    return (yield* store.getTask(input.taskId)) ?? cancelled.task;
  });

  const cleanupWorktree: BotCollabService["Service"]["cleanupWorktree"] = Effect.fn(
    "BotCollabService.cleanupWorktree",
  )(function* (input) {
    const task = yield* store.getTask(input.taskId);
    if (!task) {
      return yield* makeBotCollabError("task_not_found", `Task ${input.taskId} not found.`);
    }
    const run = yield* store.getRun(task.runId);
    if (!run) {
      return yield* makeBotCollabError("run_not_found", `Run ${task.runId} not found.`);
    }
    if (input.callerThreadId !== undefined && run.coordinatorThreadId !== input.callerThreadId) {
      return yield* makeBotCollabError(
        "unauthorized",
        `Only coordinator thread ${run.coordinatorThreadId} may clean up task ${task.id}.`,
      );
    }
    if (task.status !== "completed" && task.status !== "failed") {
      return yield* makeBotCollabError(
        "invalid_state",
        `Task ${task.id} must be completed or failed before cleaning up its worktree.`,
      );
    }
    if (!task.worktreePath) {
      return {
        taskId: task.id,
        cleaned: false,
        removedPaths: [],
        kept: [],
        reason: "Task does not use a worktree.",
      };
    }
    if (task.worktreeCleanedAt !== null) {
      return {
        taskId: task.id,
        cleaned: true,
        removedPaths: [],
        kept: [],
        reason: "Worktree was already cleaned up.",
      };
    }

    const projectId = ProjectId.make(run.projectId);
    const projectOpt = yield* projects
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const projectRoot = Option.isSome(projectOpt) ? projectOpt.value.workspaceRoot : null;
    const coordShell = yield* threadManagement
      .getThreadShell(ThreadId.make(run.coordinatorThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    const activeTasks = yield* store.listActiveTasks();

    if (
      projectRoot === task.worktreePath ||
      coordShell?.worktreePath === task.worktreePath ||
      activeTasks.some((t) => t.id !== task.id && t.worktreePath === task.worktreePath)
    ) {
      return yield* makeBotCollabError(
        "invalid_state",
        `Refusing to remove ${task.worktreePath} because it is shared with the project root, coordinator thread, or another active task.`,
      );
    }

    const exists = yield* fs.exists(task.worktreePath).pipe(Effect.orElseSucceed(() => false));
    const now = yield* nowIso;
    if (!exists) {
      yield* store.markTaskWorktreeCleaned({
        taskId: task.id,
        runId: task.runId,
        now,
        removedPaths: [],
      });
      yield* publishSnapshot;
      return {
        taskId: task.id,
        cleaned: true,
        removedPaths: [],
        kept: [],
        reason: "Worktree directory already absent on disk.",
      };
    }

    const projectCommands: TaskFolders.ProjectCommands = task.linkOrigin
      ? TaskFolders.projectCommandsForLink(task.linkOrigin)
      : task.runtimeMode === "full-access"
        ? "permitted"
        : "agent-below-full-access";

    const folder = yield* taskFolders
      .find(task.worktreePath)
      .pipe(Effect.orElseSucceed(() => null));

    if (folder !== null) {
      const removal = yield* taskFolders
        .remove({
          root: folder.root,
          force: false,
          forget: true,
          projectCommands,
          inspect: (checkout) =>
            gitDriver.status({ cwd: checkout.worktreePath }).pipe(
              Effect.map((status) =>
                status.isRepo &&
                (status.hasWorkingTreeChanges || status.workingTree.files.length > 0)
                  ? { keep: "Worktree has uncommitted local changes.", force: false }
                  : { keep: null, force: false },
              ),
              Effect.orElseSucceed(() => ({
                keep: "Could not inspect git working tree status.",
                force: false,
              })),
            ),
        })
        .pipe(
          Effect.mapError((err) =>
            makeBotCollabError(
              "cleanup_failed",
              `Failed to inspect/remove task folder: ${err.message}`,
            ),
          ),
        );
      if (removal.kept.length === 0) {
        yield* store.markTaskWorktreeCleaned({
          taskId: task.id,
          runId: task.runId,
          now,
          removedPaths: removal.removed,
        });
        yield* publishSnapshot;
        return {
          taskId: task.id,
          cleaned: true,
          removedPaths: removal.removed,
          kept: [],
          reason: null,
        };
      }
      return {
        taskId: task.id,
        cleaned: false,
        removedPaths: removal.removed,
        kept: removal.kept,
        reason: removal.kept.map((k) => `${k.path}: ${k.reason}`).join("; "),
      };
    }

    const statusOpt = yield* gitDriver.status({ cwd: task.worktreePath }).pipe(Effect.option);
    if (Option.isSome(statusOpt)) {
      const status = statusOpt.value;
      if (status.isRepo && (status.hasWorkingTreeChanges || status.workingTree.files.length > 0)) {
        const kept = [
          { path: task.worktreePath, reason: "Worktree has uncommitted local changes." },
        ];
        return {
          taskId: task.id,
          cleaned: false,
          removedPaths: [],
          kept,
          reason: kept[0]!.reason,
        };
      }
      if (status.isRepo && projectRoot !== null) {
        yield* gitDriver
          .removeWorktree({
            cwd: projectRoot,
            path: task.worktreePath,
            force: false,
          })
          .pipe(
            Effect.mapError((err) =>
              makeBotCollabError("cleanup_failed", `Failed to remove worktree: ${err.message}`),
            ),
          );
        yield* store.markTaskWorktreeCleaned({
          taskId: task.id,
          runId: task.runId,
          now,
          removedPaths: [task.worktreePath],
        });
        yield* publishSnapshot;
        return {
          taskId: task.id,
          cleaned: true,
          removedPaths: [task.worktreePath],
          kept: [],
          reason: null,
        };
      }
    }

    return yield* makeBotCollabError(
      "cleanup_failed",
      `Path ${task.worktreePath} is neither a managed task folder nor a removable git worktree.`,
    );
  });

  const handleTerminalWorkerRun = Effect.fn("BotCollabService.handleTerminalWorkerRun")(
    function* (input: {
      readonly task: BotTaskRecord;
      readonly runId: string;
      readonly runStatus: "failed" | "interrupted" | "completed";
    }) {
      const { task } = input;
      if (task.workerDoneSubmittedAt !== null) return;
      if (task.status !== "running" && task.status !== "stuck") return;

      const now = yield* nowIso;
      if (input.runStatus === "failed" || input.runStatus === "interrupted") {
        const reason = `Worker run ended with status "${input.runStatus}".`;
        const run = yield* store.getRun(task.runId);
        const failOutbox = run
          ? yield* makeOutboxInput({
              dedupeKey: `fail:${task.id}:${input.runId}`,
              kind: "coordinator_wake",
              runId: run.id,
              taskId: task.id,
              projectId: run.projectId,
              targetThreadId: run.coordinatorThreadId,
              senderThreadId: task.workerThreadId,
              text: `[Bot Worker Failed]\nTask: ${task.id} (${task.title})\nReason: ${reason}`,
              mode: "queue",
              createdAt: now,
            })
          : undefined;
        const failed = yield* store.failTaskFromNonTerminal({
          taskId: task.id,
          expectedStatuses: ["running", "stuck"],
          ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
          summary: reason,
          errorMessage: reason,
          now,
          eventType: "task.failed",
          payload: { reason, workerRunId: input.runId },
          outbox: failOutbox,
        });
        if (failed) {
          yield* scheduleReadyTasks(task.runId);
          yield* flushOutbox;
          yield* publishSnapshot;
        }
        return;
      }

      const run = yield* store.getRun(task.runId);
      if (run) {
        yield* enqueueAndFlushWake({
          run,
          taskId: task.id,
          text: `[Bot Worker Escalation]\nTask ${task.id} (${task.title}) ended its turn without calling \`bot_ask\` or \`bot_worker_done\`. Inspect thread ${task.workerThreadId} or ask it to report completion.`,
          dedupeKey: `escalate:${task.id}:${input.runId}`,
          senderThreadId: task.workerThreadId,
        });
      }
    },
  );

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
        const updated = yield* store.updateTaskWorkspace({
          taskId: task.id,
          dispatchId: task.dispatchId,
          workerThreadId: event.threadId,
          worktreePath,
          branch,
          now,
        });
        if (updated) yield* publishSnapshot;
      }
      return;
    }

    if (event.type === "turn-item.updated" || event.type === "message.updated") {
      const res = yield* store.touchTaskActivity({
        taskId: task.id,
        dispatchId: task.dispatchId,
        allowResumeStuck: true,
        now,
      });
      if (res.wasStuck) yield* publishSnapshot;
      return;
    }

    if (event.type === "run.updated") {
      if (event.payload.status === "running" || event.payload.status === "starting") {
        const res = yield* store.touchTaskActivity({
          taskId: task.id,
          dispatchId: task.dispatchId,
          allowResumeStuck: true,
          now,
        });
        if (res.wasStuck) yield* publishSnapshot;
        return;
      }

      if (
        event.payload.status === "failed" ||
        event.payload.status === "interrupted" ||
        event.payload.status === "completed"
      ) {
        // First deliver any deferred worker_reply waiting on this turn to settle!
        yield* flushOutbox;
        const refreshedTask = yield* store.getTask(task.id);
        if (!refreshedTask) return;
        yield* handleTerminalWorkerRun({
          task: refreshedTask,
          runId: event.payload.id,
          runStatus: event.payload.status,
        });
      }
    }
  });

  const runWatchdogPass = Effect.gen(function* () {
    const activeTasks = yield* store.listActiveTasks();
    const nowMs = yield* Clock.currentTimeMillis;
    const now = yield* nowIso;
    const execTimeoutMs = readWatchdogTimeoutMs();
    const prepTimeoutMs = readPrepWatchdogTimeoutMs(execTimeoutMs);

    for (const task of activeTasks) {
      if (task.status !== "running" || task.dispatchId === null) continue;
      const anchorStr = task.lastActivityAt ?? task.updatedAt;
      const lastMs = Date.parse(anchorStr);
      if (!Number.isFinite(lastMs)) continue;

      if (task.workerThreadId === null) {
        // Prep / launch in flight before worker thread attaches.
        if (nowMs - lastMs < prepTimeoutMs) continue;
        const run = yield* store.getRun(task.runId);
        const stuckOutbox = run
          ? yield* makeOutboxInput({
              dedupeKey: `stuck:${task.id}:${task.dispatchId}:${anchorStr}`,
              kind: "coordinator_wake",
              runId: run.id,
              taskId: task.id,
              projectId: run.projectId,
              targetThreadId: run.coordinatorThreadId,
              text: `[Bot Watchdog Alert]\nWorker task ${task.id} (${task.title}) has been stuck in workspace preparation for ${Math.round((nowMs - lastMs) / 1000)}s.`,
              mode: "queue",
              createdAt: now,
            })
          : null;
        const stuck = yield* store.markTaskStuckIfIdle({
          taskId: task.id,
          dispatchId: task.dispatchId,
          expectedActivityAt: anchorStr,
          now,
          idleMs: nowMs - lastMs,
          outbox: stuckOutbox,
        });
        if (stuck) {
          yield* flushOutbox;
          yield* publishSnapshot;
        }
        continue;
      }

      const workerThreadId = ThreadId.make(task.workerThreadId);
      const shell = yield* threadManagement
        .getThreadShell(workerThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null) {
        const failed = yield* store.failTaskFromNonTerminal({
          taskId: task.id,
          expectedStatuses: ["running", "stuck", "waiting_reply"],
          dispatchId: task.dispatchId,
          summary: "Worker thread no longer exists.",
          errorMessage: "Worker thread deleted.",
          now,
          eventType: "task.failed",
          payload: { reason: "worker_thread_deleted" },
        });
        if (failed) {
          yield* scheduleReadyTasks(task.runId);
          yield* publishSnapshot;
        }
        continue;
      }

      const records = yield* threadManagement
        .getThreadRecords(workerThreadId, ["runs", "runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
          latestRunLimit: 5,
        })
        .pipe(Effect.orElseSucceed(() => null));

      const hasPendingApproval =
        shell.pendingRuntimeRequest !== null ||
        (records?.runtimeRequests.some((req) => req.status === "pending") ?? false);
      if (hasPendingApproval) {
        // Waiting on human/client permission approval is normal wait, not stuck.
        yield* store.touchTaskActivity({
          taskId: task.id,
          dispatchId: task.dispatchId,
          allowResumeStuck: false,
          now,
        });
        continue;
      }

      const activeRun =
        shell.activeRunId !== null
          ? records?.runs.find((r) => r.id === shell.activeRunId)
          : undefined;
      if (shell.activeRunId === null && records?.runs[0]) {
        const latestRun = records.runs[0];
        if (
          latestRun.status === "failed" ||
          latestRun.status === "interrupted" ||
          latestRun.status === "completed"
        ) {
          yield* handleTerminalWorkerRun({
            task,
            runId: latestRun.id,
            runStatus: latestRun.status,
          });
          continue;
        }
      }

      const inPrepOrQueue =
        shell.activityRunStatus === "preparing" ||
        shell.activityRunStatus === "starting" ||
        shell.blockedOnThreadWait === true ||
        activeRun?.status === "queued" ||
        activeRun?.status === "starting";
      const deadlineMs = inPrepOrQueue ? prepTimeoutMs : execTimeoutMs;
      if (nowMs - lastMs < deadlineMs) continue;

      const latestTask = yield* store.getTask(task.id);
      if (
        !latestTask ||
        latestTask.status !== "running" ||
        latestTask.dispatchId !== task.dispatchId
      ) {
        continue;
      }
      const latestAnchor = latestTask.lastActivityAt ?? latestTask.updatedAt;
      const run = yield* store.getRun(latestTask.runId);
      const stuckOutbox = run
        ? yield* makeOutboxInput({
            dedupeKey: `stuck:${latestTask.id}:${latestTask.dispatchId}:${latestAnchor}`,
            kind: "coordinator_wake",
            runId: run.id,
            taskId: latestTask.id,
            projectId: run.projectId,
            targetThreadId: run.coordinatorThreadId,
            senderThreadId: latestTask.workerThreadId,
            text: `[Bot Watchdog Alert]\nWorker task ${latestTask.id} (${latestTask.title}) has had no activity for ${Math.round((nowMs - lastMs) / 1000)}s and is marked stuck.`,
            mode: "queue",
            createdAt: now,
          })
        : null;
      const stuck = yield* store.markTaskStuckIfIdle({
        taskId: latestTask.id,
        dispatchId: latestTask.dispatchId,
        expectedActivityAt: latestAnchor,
        now,
        idleMs: nowMs - lastMs,
        outbox: stuckOutbox,
      });
      if (stuck) {
        yield* flushOutbox;
        yield* publishSnapshot;
      }
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  const reconcileOnStartup = Effect.gen(function* () {
    const now = yield* nowIso;
    const interrupted = yield* store.listInterruptedLaunches();
    const runIds = new Set<string>();
    for (const task of interrupted) {
      runIds.add(task.runId);
      const run = yield* store.getRun(task.runId);
      if (!run) {
        yield* store.failTaskFromNonTerminal({
          taskId: task.id,
          expectedStatuses: ["running"],
          ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
          summary: `Run ${task.runId} was missing during startup recovery.`,
          errorMessage: `Run ${task.runId} missing.`,
          now,
        });
        continue;
      }
      if (task.dispatchId !== null) {
        yield* launchWorkerTask(run, task, task.dispatchId);
      }
    }

    const activeTasks = yield* store.listActiveTasks();
    for (const task of activeTasks) {
      runIds.add(task.runId);
      if ((task.status === "running" || task.status === "stuck") && task.workerThreadId) {
        const workerThreadId = ThreadId.make(task.workerThreadId);
        const shell = yield* threadManagement
          .getThreadShell(workerThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null || shell.deletedAt !== null) {
          yield* store.failTaskFromNonTerminal({
            taskId: task.id,
            expectedStatuses: ["running", "stuck", "waiting_reply"],
            ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
            summary: "Worker thread no longer exists.",
            errorMessage: "Worker thread deleted.",
            now,
          });
          continue;
        }
        if (shell.activeRunId === null && task.workerDoneSubmittedAt === null) {
          const records = yield* threadManagement
            .getThreadRecords(workerThreadId, ["runs"], { latestRunLimit: 3 })
            .pipe(Effect.orElseSucceed(() => null));
          const latestRun = records?.runs[0];
          if (
            latestRun &&
            (latestRun.status === "failed" ||
              latestRun.status === "interrupted" ||
              latestRun.status === "completed")
          ) {
            yield* handleTerminalWorkerRun({
              task,
              runId: latestRun.id,
              runStatus: latestRun.status,
            });
          }
        }
      }
    }

    for (const runId of runIds) {
      yield* scheduleReadyTasks(runId);
    }
    yield* flushOutbox;
  }).pipe(Effect.ignoreCause({ log: true }));

  yield* forkParked(
    Effect.gen(function* () {
      yield* reconcileOnStartup;
      const savedCheckpoint = yield* store.getCheckpoint(EVENT_CHECKPOINT_NAME);
      const afterSequence =
        savedCheckpoint !== null
          ? savedCheckpoint
          : yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      if (savedCheckpoint === null) {
        yield* store.saveCheckpoint(EVENT_CHECKPOINT_NAME, afterSequence, yield* nowIso);
      }

      yield* eventSink.stream({ afterSequence, bounded: false }).pipe(
        Stream.runForEach((stored) =>
          Effect.gen(function* () {
            yield* handleDomainEvent(stored.event);
            yield* store.saveCheckpoint(EVENT_CHECKPOINT_NAME, stored.sequence, yield* nowIso);
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );

      return yield* Effect.forever(
        Effect.sleep(Duration.millis(WATCHDOG_CHECK_INTERVAL_MS)).pipe(
          Effect.andThen(flushOutbox),
          Effect.andThen(runWatchdogPass),
        ),
      );
    }),
  );

  const getSnapshot: BotCollabService["Service"]["getSnapshot"] = (runId) =>
    store.getSnapshot({ runId });

  const getSnapshotForCaller: BotCollabService["Service"]["getSnapshotForCaller"] = Effect.fn(
    "BotCollabService.getSnapshotForCaller",
  )(function* (input) {
    if (input.runId !== undefined) {
      const run = yield* store.getRun(input.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${input.runId} was not found.`);
      }
      if (run.coordinatorThreadId !== input.callerThreadId) {
        return yield* makeBotCollabError(
          "unauthorized",
          `Run ${input.runId} belongs to a different coordinator thread.`,
        );
      }
    }
    return yield* store.getSnapshot({
      runId: input.runId,
      coordinatorThreadId: input.callerThreadId,
    });
  });

  return BotCollabService.of({
    getSnapshot,
    getSnapshotForCaller,
    subscribeChanges: Stream.fromPubSub(updatesPubSub),
    subscribeWithSnapshot,
    dispatch,
    ask,
    reply,
    workerDone,
    gateCreate,
    gateResolve,
    cancelTask,
    cleanupWorktree,
  });
});

export const layer = Layer.effect(BotCollabService, make).pipe(
  Layer.provideMerge(BotCollabStore.layer),
);
