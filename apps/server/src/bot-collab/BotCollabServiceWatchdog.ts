import { CommandId, ThreadId, isLiveSubagentShell } from "@t3tools/contracts";
import { BOT_STUCK_REWAKE_MAX, BOT_STUCK_REWAKE_MS } from "@t3tools/shared/botItemStatus";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotVault from "./BotVault.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";
import type { BotTaskRecord } from "./types.ts";
import {
  formatWorkSpan,
  readWorkLimitOverrideMs,
  CHAT_WORK_LIMIT_MS,
  postMergeInterruptedText,
  postMergeLimitText,
  FINISHED_THREAD_ARCHIVE_MS,
  readWatchdogTimeoutMs,
  readPrepWatchdogTimeoutMs,
  readRunningToolWatchdogTimeoutMs,
  GATE_REWAKE_MS,
  GATE_REWAKE_MAX,
  gateWakeText,
} from "./BotCollabServiceTaskPolicy.ts";
import {
  clipText,
  readThreadRecords,
  isRunningTaskStatus,
  itemWorkerTaskIds,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type makeBotWorkerLifecycle } from "./BotCollabServiceWorkerLifecycle.ts";
import { type makeBotPostMerge } from "./BotCollabServicePostMerge.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";
import { type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { type makeBotItems } from "./BotCollabServiceItems.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotTaskActions } from "./BotCollabServiceTaskActions.ts";
import { type makeBotWorkerFolders } from "./BotCollabServiceWorkerFolders.ts";

export const makeBotWatchdog = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
    readonly random: SecureRandom.SecureRandom["Service"];
    readonly serviceScope: Scope.Scope;
    readonly workerLaunches: ReadonlySet<string>;
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "readThreadShell" | "store" | "nowIso" | "workerThreadLink"
  > &
    Pick<
      ReturnType<typeof makeBotWorkerLifecycle>,
      | "WORKER_TOOL_ITEM_TYPES"
      | "describeToolItem"
      | "failDeletedWorkerTask"
      | "queueWorkerTurnSettlement"
      | "scheduleReadyTasks"
      | "cooldownRetryTimers"
      | "hasRunningWorkerTool"
      | "workerTurnSnapshot"
      | "launchWorkerTask"
      | "scheduleCooldownRetry"
      | "withRunLock"
    > &
    Pick<
      ReturnType<typeof makeBotPostMerge>,
      "postMergeProgressByRepo" | "postMergeStartedHere" | "triggerPendingPostMerges"
    > &
    Pick<
      ReturnType<typeof makeBotOutbox>,
      "makeOutboxInput" | "settleStoppingTakeover" | "enqueueAndFlushWake" | "flushOutbox"
    > &
    Pick<ReturnType<typeof makeBotActivity>, "drainVaultLogPass"> &
    Pick<
      ReturnType<typeof makeBotWrapUp>,
      "cleanupOrphanHandoffMismatchItems" | "maybeRunPendingWrapUp"
    > &
    Pick<ReturnType<typeof makeBotItems>, "sweepStaleItemsForBot" | "maybeAutoCloseItemsForTask"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotTaskActions>, "liveTakeoverIds"> &
    Pick<ReturnType<typeof makeBotWorkerFolders>, "reclaimSettledWorkerFolder">,
) => {
  const {
    readThreadShell,
    threadManagement,
    WORKER_TOOL_ITEM_TYPES,
    describeToolItem,
    gitDriver,
    store,
    nowIso,
    postMergeProgressByRepo,
    makeOutboxInput,
    triggerPendingPostMerges,
    random,
    failDeletedWorkerTask,
    queueWorkerTurnSettlement,
    drainVaultLogPass,
    cleanupOrphanHandoffMismatchItems,
    sweepStaleItemsForBot,
    publishSnapshot,
    liveTakeoverIds,
    settleStoppingTakeover,
    scheduleReadyTasks,
    reclaimSettledWorkerFolder,
    enqueueAndFlushWake,
    cooldownRetryTimers,
    flushOutbox,
    hasRunningWorkerTool,
    workerTurnSnapshot,
    workerThreadLink,
    maybeRunPendingWrapUp,
    launchWorkerTask,
    scheduleCooldownRetry,
    serviceScope,
    workerLaunches,
    withRunLock,
    postMergeStartedHere,
    maybeAutoCloseItemsForTask,
  } = deps;

  const isWorkCountable = Effect.fn("BotCollabService.isWorkCountable")(function* (
    task: BotTaskRecord,
  ) {
    if (task.takeoverState === "stopping") return false;
    if (task.status !== "running" && task.status !== "stuck") return false;
    if (task.dispatchId === null) return false;
    if (task.workerThreadId === null) return true;
    const workerThreadId = ThreadId.make(task.workerThreadId);
    const shellRead = yield* readThreadShell(task.workerThreadId);
    if (shellRead._tag === "unread") return null;
    if (
      shellRead._tag === "absent" ||
      shellRead.shell.deletedAt !== null ||
      shellRead.shell.pendingRuntimeRequest !== null
    ) {
      return false;
    }
    const records = yield* readThreadRecords(
      threadManagement.getThreadRecords(workerThreadId, ["runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      }),
    );
    if (records._tag === "unread") return null;
    return !records.value.runtimeRequests.some((req) => req.status === "pending");
  });

  const workLimitFacts = Effect.fn("BotCollabService.workLimitFacts")(function* (
    task: BotTaskRecord,
    elapsedMs: number,
    nowMs: number,
  ) {
    let runLine = "no worker thread yet (workspace preparation)";
    const lines: Array<string> = [];
    if (task.workerThreadId !== null) {
      const workerThreadId = ThreadId.make(task.workerThreadId);
      const shell = yield* threadManagement
        .getThreadShell(workerThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const runId = shell?.activeRunId ?? null;
      if (shell === null || shell.deletedAt !== null) {
        runLine = "worker thread is missing";
      } else if (runId === null) {
        runLine = "not running";
      } else {
        runLine = `alive (${shell.activityRunStatus ?? "running"})`;
      }
      if (shell && shell.deletedAt === null && runId !== null) {
        const records = yield* threadManagement
          .getThreadRecords(workerThreadId, ["turnItems"], {
            turnItemRunId: runId,
            turnItemTypes: [...WORKER_TOOL_ITEM_TYPES, "assistant_message"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        const items = (records?.turnItems ?? []).toSorted((a, b) => b.ordinal - a.ordinal);
        const running = items.filter(
          (item) =>
            item.status === "running" &&
            (item.type === "command_execution" ||
              item.type === "dynamic_tool" ||
              item.type === "subagent"),
        );
        const runningLines = running.slice(0, 6).map((item) => {
          const started = item.startedAt === null ? null : DateTime.toEpochMillis(item.startedAt);
          const dur =
            started === null ? "" : ` for ${formatWorkSpan(Math.max(0, nowMs - started))}`;
          return `- ${describeToolItem(item) ?? item.type}${dur}`;
        });
        lines.push(`Running tools:`, ...(runningLines.length > 0 ? runningLines : ["- (none)"]));
        const recent = items.slice(0, 5).flatMap((item) => {
          if (item.type === "assistant_message" && item.text.trim().length > 0) {
            return [`- message "${clipText(item.text, 160)}"`];
          }
          const described = describeToolItem(item);
          return described ? [`- ${described}`] : [];
        });
        lines.push(`Recent:`, ...(recent.length > 0 ? recent : ["- (none)"]));
      }
    }
    lines.unshift(`Run: ${runLine}`);
    lines.unshift(`Counted work: ${formatWorkSpan(elapsedMs)}`);

    if (task.worktreePath === null) {
      lines.push(`Worktree: (none)`, `Uncommitted files: n/a`, `Commits ahead of target: n/a`);
    } else {
      const status = yield* gitDriver
        .execute({
          operation: "BotCollab.workLimit",
          cwd: task.worktreePath,
          args: ["status", "--porcelain"],
          allowNonZeroExit: true,
          timeoutMs: 15_000,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const uncommitted =
        status !== null && status.exitCode === 0
          ? status.stdout.split("\n").filter((line) => line.trim().length > 0).length
          : null;
      const ahead =
        task.targetBranch === null
          ? null
          : yield* gitDriver
              .execute({
                operation: "BotCollab.workLimit",
                cwd: task.worktreePath,
                args: ["rev-list", "--count", `refs/heads/${task.targetBranch}..HEAD`],
                allowNonZeroExit: true,
                timeoutMs: 15_000,
              })
              .pipe(Effect.orElseSucceed(() => null));
      const commits = ahead !== null && ahead.exitCode === 0 ? ahead.stdout.trim() || "0" : null;
      lines.push(
        `Worktree: ${task.worktreePath}`,
        `Uncommitted files: ${uncommitted === null ? "unreadable" : String(uncommitted)}`,
        `Commits ahead of ${task.targetBranch ?? "target"}: ${commits === null ? "unreadable" : commits}`,
      );
    }

    const siblings = yield* store.listTasksByRun(task.runId);
    const blocked = siblings.filter(
      (other) =>
        other.id !== task.id &&
        (other.status === "queued" ||
          other.status === "running" ||
          other.status === "waiting_reply" ||
          other.status === "waiting_gate" ||
          other.status === "stuck") &&
        (other.dependsOn.includes(task.id) ||
          (other.queue?.waitingOn.some((waiting) => waiting.taskId === task.id) ?? false)),
    );
    lines.push(
      `Blocked tasks: ${
        blocked.length === 0
          ? "(none)"
          : blocked
              .slice(0, 8)
              .map((other) => `${other.id} (${other.title}) ${other.status}`)
              .join("; ")
      }`,
    );
    return lines;
  });

  const workLimitMsForThread = Effect.fn("BotCollabService.workLimitMsForThread")(function* (
    coordinatorThreadId: string,
  ) {
    const override = readWorkLimitOverrideMs();
    if (override !== null) return override;
    const bot = yield* store.getBotByHomeThread(coordinatorThreadId);
    if (!bot || bot.deletedAt !== null) return CHAT_WORK_LIMIT_MS;
    const minutes = bot.workLimitMinutes ?? 0;
    return minutes > 0 ? minutes * 60_000 : Number.POSITIVE_INFINITY;
  });

  const sweepPostMergeClocks = Effect.fn("BotCollabService.sweepPostMergeClocks")(function* () {
    const rows = yield* store.listRunningPostMerge();
    const nowMs = yield* Clock.currentTimeMillis;
    const now = yield* nowIso;
    let flushed = false;
    for (const row of rows) {
      const local = postMergeProgressByRepo.get(row.repoPath);
      const attached = local?.attemptId === row.attemptId;
      if (!attached) {
        const alive = row.commands.some((command) =>
          BotVault.repoCommandStillRuns({ ...command, nowMs }),
        );
        if (!alive) {
          const startedMs = Date.parse(row.startedAt);
          const elapsed = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
          let retrySha: string | undefined;
          if (row.step !== "install" && postMergeStartedHere.get(row.repoPath) !== row.attemptId) {
            for (const taskId of [...row.taskIds].reverse()) {
              const task = yield* store.getTask(taskId);
              if (task?.mergedCommitSha != null) {
                retrySha = task.mergedCommitSha;
                break;
              }
            }
          }
          const outbox = yield* makeOutboxInput({
            dedupeKey: `post-merge-interrupted:${row.attemptId}`,
            kind: "coordinator_wake",
            runId: row.runId,
            taskId: row.taskIds[0] ?? null,
            projectId: row.projectId,
            targetThreadId: row.coordinatorThreadId,
            text: postMergeInterruptedText({
              repoPath: row.repoPath,
              targetBranch: row.targetBranch,
              step: row.step,
              elapsedMs: elapsed,
              taskIds: row.taskIds,
              retry: retrySha !== undefined,
            }),
            mode: "queue",
            createdAt: now,
          });
          const marked = yield* store.interruptPostMerge({
            attemptId: row.attemptId,
            now,
            ...(retrySha !== undefined ? { retrySha } : {}),
            outbox,
          });
          if (marked) flushed = true;
          continue;
        }
      }
      const startedMs = Date.parse(row.startedAt);
      if (!Number.isFinite(startedMs)) continue;
      const elapsed = nowMs - startedMs;
      const workLimitMs = yield* workLimitMsForThread(row.coordinatorThreadId);
      if (elapsed < workLimitMs) continue;
      const bucket = Math.floor(elapsed / workLimitMs);
      if (bucket <= row.alertsSent) continue;
      const step = attached && local ? local.step : row.step;
      const outbox = yield* makeOutboxInput({
        dedupeKey: `post-merge-limit:${row.attemptId}:${bucket}`,
        kind: "coordinator_wake",
        runId: row.runId,
        taskId: row.taskIds[0] ?? null,
        projectId: row.projectId,
        targetThreadId: row.coordinatorThreadId,
        text: postMergeLimitText({
          repoPath: row.repoPath,
          targetBranch: row.targetBranch,
          step,
          elapsedMs: elapsed,
          bucket,
          taskIds: row.taskIds,
          attached,
        }),
        mode: "queue",
        createdAt: now,
      });
      const claimed = yield* store.claimPostMergeAlert({
        attemptId: row.attemptId,
        bucket,
        now,
        outbox,
      });
      if (claimed) flushed = true;
    }
    // A command left by the previous process blocks a new check until it exits. Once sweep
    // has marked that attempt interrupted, a batch recorded before the restart can start.
    yield* triggerPendingPostMerges();
    return flushed;
  });

  // Clients that know nothing of Bots, like the phone app, only leave archived threads out.
  const archiveFinishedThreads = Effect.gen(function* () {
    const cutoffMs = (yield* Clock.currentTimeMillis) - FINISHED_THREAD_ARCHIVE_MS;
    const before = DateTime.formatIso(DateTime.makeUnsafe(cutoffMs));
    for (const id of yield* store.listArchivableThreadIds(before)) {
      const threadId = ThreadId.make(id);
      yield* Effect.gen(function* () {
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return;
        if (isLiveSubagentShell(shell) || shell.activeRunId !== null) return;
        const lastRunAt = shell.latestRunCompletedAt ?? shell.latestRunRequestedAt ?? null;
        if (lastRunAt !== null && DateTime.toEpochMillis(lastRunAt) > cutoffMs) return;
        yield* threadManagement.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`bot:archive:${id}:${yield* random.uuidV4()}`),
          threadId,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not archive a finished Bot thread", { threadId, cause }),
        ),
      );
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  const reconcileIdleWorker = Effect.fn("BotCollabService.reconcileIdleWorker")(function* (
    task: BotTaskRecord,
    now: string,
  ) {
    if (task.takeoverState === "stopping" || task.workerThreadId === null) return;
    if (task.status !== "running" && task.status !== "stuck") return;
    const read = yield* readThreadShell(task.workerThreadId);
    if (read._tag === "unread") return;
    if (read._tag === "absent" || read.shell.deletedAt !== null) {
      yield* failDeletedWorkerTask(task, now);
    } else if (read.shell.activeRunId === null) {
      yield* queueWorkerTurnSettlement({ task });
    }
  });

  const runWatchdogPass = Effect.gen(function* () {
    yield* drainVaultLogPass;
    yield* archiveFinishedThreads;
    let totalItemUpdates = 0;
    for (const bot of yield* store.listBots()) {
      totalItemUpdates += yield* cleanupOrphanHandoffMismatchItems(bot);
      if (!bot.paused) {
        totalItemUpdates += yield* sweepStaleItemsForBot(bot);
      }
    }
    if (totalItemUpdates > 0) {
      yield* publishSnapshot;
    }

    const activeTasks = yield* store.listActiveTasks();
    const nowMs = yield* Clock.currentTimeMillis;
    const now = yield* nowIso;
    const execTimeoutMs = readWatchdogTimeoutMs();
    const prepTimeoutMs = readPrepWatchdogTimeoutMs(execTimeoutMs);
    const toolTimeoutMs = readRunningToolWatchdogTimeoutMs(execTimeoutMs);

    for (const task of activeTasks) {
      if (task.takeoverState !== "stopping" || liveTakeoverIds.has(task.id)) continue;
      const outcome = yield* settleStoppingTakeover(task, now);
      if (outcome === "relaunched") yield* scheduleReadyTasks(task.runId);
    }

    for (const task of activeTasks) {
      if (
        task.workerThreadId === null &&
        task.dispatchId !== null &&
        (task.status === "running" || task.status === "stuck") &&
        task.takeoverState === null &&
        !workerLaunches.has(task.id)
      ) {
        const run = yield* store.getRun(task.runId);
        if (run) {
          const dispatchId = task.dispatchId;
          yield* withRunLock(
            run.id,
            Effect.gen(function* () {
              const current = yield* store.getTask(task.id);
              if (
                current?.dispatchId !== dispatchId ||
                current.workerThreadId !== null ||
                (current.status !== "running" && current.status !== "stuck")
              )
                return;
              const outcome = yield* launchWorkerTask(run, current, dispatchId);
              if (outcome.kind === "cooldown_wait")
                yield* scheduleCooldownRetry(run.id, outcome.wakeAtMs);
            }),
          ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(serviceScope));
        }
      } else {
        yield* reconcileIdleWorker(task, now);
      }
    }

    // A worker that finished keeps its folder until its turn ends, so this catches the ones
    // whose turn ended while no event was being watched.
    for (const task of yield* store.listUncleanedFinishedTasks(now)) {
      yield* reclaimSettledWorkerFolder(task);
    }

    // A pending gate is only the Bot's to settle, so it keeps being woken until it does.
    const gateIdsChecked = new Set<string>();
    for (const task of activeTasks) {
      if (task.status !== "waiting_gate" || task.gateId === null) continue;
      if (gateIdsChecked.has(task.gateId)) continue;
      gateIdsChecked.add(task.gateId);
      const gate = yield* store.getGate(task.gateId);
      if (gate === null || gate.status !== "pending") continue;
      const createdMs = Date.parse(gate.createdAt);
      if (!Number.isFinite(createdMs)) continue;
      const bucket = Math.floor((nowMs - createdMs) / GATE_REWAKE_MS);
      if (bucket < 1 || bucket > GATE_REWAKE_MAX) continue;
      const gateRun = yield* store.getRun(gate.runId);
      if (!gateRun) continue;
      const gateBot = yield* store.getBotByHomeThread(gateRun.coordinatorThreadId);
      if (!gateBot || gateBot.deletedAt !== null || gateBot.paused) continue;
      yield* enqueueAndFlushWake({
        run: gateRun,
        taskId: task.id,
        dedupeKey: `gate-wake:${gate.id}:${bucket}`,
        text: gateWakeText(gate),
      });
    }

    const queuedRunIds = new Set(
      activeTasks.filter((t) => t.status === "queued" && t.dispatchId === null).map((t) => t.runId),
    );
    for (const queuedRunId of queuedRunIds) {
      if (!cooldownRetryTimers.has(queuedRunId)) {
        yield* scheduleReadyTasks(queuedRunId);
      }
    }

    for (const task of activeTasks) {
      if (!isRunningTaskStatus(task.status)) continue;
      // Takeover owns this run until it has stopped. Silence must not fail it or start another.
      if (task.takeoverState === "stopping" || task.mergeState === "merging") continue;
      const anchorStr = task.lastActivityAt ?? task.updatedAt;
      const lastMs = Date.parse(anchorStr);

      if (task.workerThreadId === null) {
        if (task.status !== "running" || task.dispatchId === null || !Number.isFinite(lastMs)) {
          continue;
        }
        if (nowMs - lastMs < prepTimeoutMs) continue;
        // The list was read before this pass began: judge the deadline again on the newest anchor.
        const latestPrepTask = yield* store.getTask(task.id);
        if (
          !latestPrepTask ||
          latestPrepTask.status !== "running" ||
          latestPrepTask.dispatchId !== task.dispatchId ||
          latestPrepTask.workerThreadId !== null
        ) {
          continue;
        }
        const prepAnchor = latestPrepTask.lastActivityAt ?? latestPrepTask.updatedAt;
        const prepMs = Date.parse(prepAnchor);
        if (!Number.isFinite(prepMs) || nowMs - prepMs < prepTimeoutMs) continue;
        const run = yield* store.getRun(task.runId);
        const stuckOutbox = run
          ? yield* makeOutboxInput({
              dedupeKey: `stuck:${task.id}:${task.dispatchId}:${prepAnchor}`,
              kind: "coordinator_wake",
              runId: run.id,
              taskId: task.id,
              projectId: run.projectId,
              targetThreadId: run.coordinatorThreadId,
              text: `[Bot Watchdog Alert]\nWorker task ${task.id} (${task.title}) has been stuck in workspace preparation for ${Math.round((nowMs - prepMs) / 1000)}s.`,
              mode: "queue",
              createdAt: now,
            })
          : null;
        const stuck = yield* store.markTaskStuckIfIdle({
          taskId: task.id,
          dispatchId: task.dispatchId,
          expectedActivityAt: prepAnchor,
          now,
          idleMs: nowMs - prepMs,
          outbox: stuckOutbox,
        });
        if (stuck) {
          yield* flushOutbox;
          yield* publishSnapshot;
        }
        continue;
      }

      const workerThreadId = ThreadId.make(task.workerThreadId);
      const shellRead = yield* readThreadShell(task.workerThreadId);
      if (shellRead._tag === "unread") continue;
      const shell = shellRead._tag === "present" ? shellRead.shell : null;
      if (shell === null || shell.deletedAt !== null) {
        yield* failDeletedWorkerTask(task, now);
        continue;
      }
      if (task.status !== "running" || task.dispatchId === null || !Number.isFinite(lastMs)) {
        continue;
      }

      const recordsRead = yield* readThreadRecords(
        threadManagement.getThreadRecords(workerThreadId, ["runs", "runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
          latestRunLimit: 5,
        }),
      );
      if (recordsRead._tag === "unread") continue;
      const records = recordsRead.value;

      const hasPendingApproval =
        shell.pendingRuntimeRequest !== null ||
        records.runtimeRequests.some((req) => req.status === "pending");
      if (hasPendingApproval) {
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
          ? records.runs.find((r) => r.id === shell.activeRunId)
          : undefined;
      if (shell.activeRunId === null) continue;

      // A reply on its way to the worker is not the worker's silence.
      const replyWaiting =
        task.dispatchId !== null &&
        (yield* store.hasPendingWorkerReply({
          taskId: task.id,
          dispatchId: task.dispatchId,
        }));
      if (replyWaiting) {
        yield* store.touchTaskActivity({
          taskId: task.id,
          dispatchId: task.dispatchId,
          allowResumeStuck: false,
          now,
        });
        continue;
      }

      const inPrepOrQueue =
        shell.activityRunStatus === "preparing" ||
        shell.activityRunStatus === "starting" ||
        shell.blockedOnThreadWait === true ||
        activeRun?.status === "queued" ||
        activeRun?.status === "starting";
      const taskExecTimeoutMs = BotRepoWorkspace.isReadOnlyTaskKind(task.kind)
        ? Math.max(execTimeoutMs * 3, 15 * 60_000)
        : execTimeoutMs;
      const baseDeadlineMs = inPrepOrQueue ? prepTimeoutMs : taskExecTimeoutMs;
      if (nowMs - lastMs < baseDeadlineMs) continue;
      // A command or subagent still running is work, not silence: it only earns a longer
      // allowance, so one that hangs is still caught.
      const liveTool = inPrepOrQueue
        ? false
        : yield* hasRunningWorkerTool(workerThreadId, shell.activeRunId);
      if (liveTool === null) continue;
      const deadlineMs = liveTool ? Math.max(baseDeadlineMs, toolTimeoutMs) : baseDeadlineMs;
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
      const latestMs = Date.parse(latestAnchor);
      // The first read can be stale by the time the row is re-read; judge the new anchor.
      if (!Number.isFinite(latestMs) || nowMs - latestMs < deadlineMs) continue;
      const run = yield* store.getRun(latestTask.runId);
      const snapshot = run
        ? yield* workerTurnSnapshot(
            latestTask.workerThreadId,
            shell.activeRunId === null ? null : String(shell.activeRunId),
          )
        : null;
      const stuckOutbox = run
        ? yield* makeOutboxInput({
            dedupeKey: `stuck:${latestTask.id}:${latestTask.dispatchId}:${latestAnchor}`,
            kind: "coordinator_wake",
            runId: run.id,
            taskId: latestTask.id,
            projectId: run.projectId,
            targetThreadId: run.coordinatorThreadId,
            senderThreadId: latestTask.workerThreadId,
            text: [
              `[Bot Watchdog Alert]`,
              `Worker task ${latestTask.id} (${latestTask.title}) has had no activity for ${Math.round((nowMs - latestMs) / 1000)}s${liveTool ? " even though a command is still running" : ""} and is marked stuck.`,
              ...(snapshot
                ? [
                    `Last tool: ${snapshot.lastTool}`,
                    `Last message: ${snapshot.lastMessage}`,
                    `Thread: ${workerThreadLink(latestTask.workerThreadId, latestTask.title)}`,
                  ]
                : []),
            ].join("\n"),
            mode: "queue",
            createdAt: now,
          })
        : null;
      const stuck = yield* store.markTaskStuckIfIdle({
        taskId: latestTask.id,
        dispatchId: latestTask.dispatchId,
        expectedActivityAt: latestAnchor,
        now,
        idleMs: nowMs - latestMs,
        outbox: stuckOutbox,
      });
      if (stuck) {
        yield* flushOutbox;
        yield* publishSnapshot;
      }
    }

    // The first notice goes out when the task is marked stuck. Later ones reuse that timestamp,
    // so a restart does not send the earlier notices again and does not forget the last one.
    for (const task of activeTasks) {
      if (task.status !== "stuck") continue;
      if (
        task.takeoverState === "stopping" ||
        task.mergeState === "merging" ||
        task.dispatchId === null
      )
        continue;
      const notifiedMs = Date.parse(task.stuckNotifiedAt ?? "");
      if (!Number.isFinite(notifiedMs)) continue;
      const bucket = Math.floor((nowMs - notifiedMs) / BOT_STUCK_REWAKE_MS);
      if (bucket < 1 || bucket > BOT_STUCK_REWAKE_MAX) continue;
      const run = yield* store.getRun(task.runId);
      if (!run) continue;
      const stuckBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      if (!stuckBot || stuckBot.deletedAt !== null || stuckBot.paused) continue;
      yield* enqueueAndFlushWake({
        run,
        taskId: task.id,
        dedupeKey: `stuck-rewake:${task.id}:${task.dispatchId}:${task.stuckNotifiedAt}:${bucket}`,
        senderThreadId: task.workerThreadId,
        text: [
          `[Bot Watchdog Alert]`,
          `Worker task ${task.id} (${task.title}) is still stuck (notice ${bucket} of ${BOT_STUCK_REWAKE_MAX}).`,
          `Nothing has moved since it was marked stuck. Read thread ${workerThreadLink(task.workerThreadId, task.title)}, then take it over with \`bot_task\` takeover or narrow it with \`bot_task\` amend. Do not dispatch a second copy.`,
        ].join("\n"),
      });
    }

    let flushedLimit = false;
    const workLimitByRun = new Map<string, number>();
    for (const task of activeTasks) {
      if (task.takeoverState === "stopping" || task.mergeState === "merging") continue;
      let workLimitMs = workLimitByRun.get(task.runId);
      if (workLimitMs === undefined) {
        const limitRun = yield* store.getRun(task.runId);
        workLimitMs = limitRun
          ? yield* workLimitMsForThread(limitRun.coordinatorThreadId)
          : Number.POSITIVE_INFINITY;
        workLimitByRun.set(task.runId, workLimitMs);
      }
      const countable = yield* isWorkCountable(task);
      const sinceMs = task.workCountingSince ? Date.parse(task.workCountingSince) : Number.NaN;
      const openSegment = Number.isFinite(sinceMs);
      if (countable !== null && (countable || openSegment)) {
        let projected = task.workElapsedMs ?? 0;
        if (countable && openSegment && nowMs > sinceMs) projected += nowMs - sinceMs;
        const bucket = workLimitMs > 0 ? Math.floor(projected / workLimitMs) : 0;
        const shouldAlert = bucket > (task.workAlertsSent ?? 0);
        const run = shouldAlert ? yield* store.getRun(task.runId) : null;
        const facts = shouldAlert && run ? yield* workLimitFacts(task, projected, nowMs) : null;
        const outbox =
          facts && run
            ? yield* makeOutboxInput({
                dedupeKey: `work-limit:${task.id}:${task.dispatchId}:${bucket}`,
                kind: "coordinator_wake",
                runId: run.id,
                taskId: task.id,
                projectId: run.projectId,
                targetThreadId: run.coordinatorThreadId,
                senderThreadId: task.workerThreadId,
                text: [
                  `[Bot Work Limit]`,
                  `Task ${task.id} (${task.title}) has counted ${formatWorkSpan(projected)} of work (dispatch ${task.dispatchId ?? "?"}, notice ${bucket}). The worker was not stopped.`,
                  ...facts,
                  `Optional actions: T3 will not stop the worker or change its model.`,
                  `- Narrow the rest and give it a time limit: \`bot_task\` amend with \`appendSpec\`.`,
                  `- Stop this worker and continue in the same folder: \`bot_task\` takeover.`,
                  `- If this is real progress, leave it running.`,
                ].join("\n"),
                mode: "queue",
                createdAt: now,
              })
            : null;
        const synced = yield* store.syncWorkClock({
          taskId: task.id,
          dispatchId: task.dispatchId,
          now,
          nowMs,
          countable,
          thresholdMs: workLimitMs,
          outbox,
        });
        if (synced?.alerted) flushedLimit = true;
      }
    }
    if (yield* sweepPostMergeClocks()) flushedLimit = true;
    if (flushedLimit) yield* flushOutbox;

    for (const botId of yield* store.listPendingWrapUpBotIds) {
      yield* maybeRunPendingWrapUp(botId);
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
          expectedStatuses: ["running", "stuck"],
          ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
          summary: `Run ${task.runId} was missing during startup recovery.`,
          errorMessage: `Run ${task.runId} missing.`,
          now,
        });
        continue;
      }
      if (task.dispatchId !== null) {
        const outcome = yield* launchWorkerTask(run, task, task.dispatchId);
        if (outcome.kind === "cooldown_wait") {
          yield* scheduleCooldownRetry(run.id, outcome.wakeAtMs);
        }
      }
    }

    const activeTasks = yield* store.listActiveTasks();
    for (const task of activeTasks) {
      runIds.add(task.runId);
      if (task.takeoverState === "stopping") {
        const outcome = yield* settleStoppingTakeover(task, now);
        if (outcome !== "active") continue;
      }
      yield* reconcileIdleWorker(task, now);
    }

    for (const runId of runIds) {
      yield* scheduleReadyTasks(runId);
    }
    for (const bot of yield* store.listBots()) {
      const autoCloseTaskIds = new Set<string>();
      for (const item of yield* store.listItemsByBot(bot.id)) {
        if (item.autoClose === true && item.state !== "done" && item.state !== "dropped") {
          for (const taskId of itemWorkerTaskIds(item)) autoCloseTaskIds.add(taskId);
        }
      }
      for (const taskId of autoCloseTaskIds) {
        yield* maybeAutoCloseItemsForTask(taskId);
      }
    }
    yield* sweepPostMergeClocks();
    yield* flushOutbox;
    for (const botId of yield* store.listPendingWrapUpBotIds) {
      yield* maybeRunPendingWrapUp(botId);
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  return { runWatchdogPass, reconcileOnStartup };
};
