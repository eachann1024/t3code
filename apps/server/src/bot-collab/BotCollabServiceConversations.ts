import {
  CommandId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotVault from "./BotVault.ts";
import { workIsWithWorker } from "./types.ts";
import type { BotGateRecord, BotQuestionRecord, BotTaskRecord } from "./types.ts";
import {
  makeBotCollabError,
  BOT_RUNTIME_MODE,
  makeShortId,
  nativeQuestionTimelineId,
  readThreadRecords,
  type makeBotCollabContext,
  type PendingNativeQuestion,
} from "./BotCollabServiceShared.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { type makeBotItems } from "./BotCollabServiceItems.ts";
import { type makeBotWorkerLifecycle } from "./BotCollabServiceWorkerLifecycle.ts";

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
    `Continue your task. You can use \`bot_worker_done\` to attach a report before your run ends.`,
  ].join("\n");
}

export const makeBotConversations = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly pendingNativeQuestionsByRequestId: Map<string, PendingNativeQuestion>;
    readonly random: SecureRandom.SecureRandom["Service"];
  } & Pick<ReturnType<typeof makeBotCollabContext>, "store" | "nowIso" | "newId"> &
    Pick<ReturnType<typeof makeBotOutbox>, "makeOutboxInput" | "flushOutbox"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<
      ReturnType<typeof makeBotWrapUp>,
      "maybeRunPendingWrapUp" | "maybeRunPendingWrapUpByThread"
    > &
    Pick<ReturnType<typeof makeBotItems>, "linkItemToActiveRun" | "resolveOptionalBoard"> &
    Pick<ReturnType<typeof makeBotWorkerLifecycle>, "scheduleReadyTasks">,
) => {
  const {
    store,
    threadManagement,
    nowIso,
    newId,
    makeOutboxInput,
    publishSnapshot,
    flushOutbox,
    pendingNativeQuestionsByRequestId,
    random,
    maybeRunPendingWrapUp,
    linkItemToActiveRun,
    maybeRunPendingWrapUpByThread,
    resolveOptionalBoard,
    scheduleReadyTasks,
  } = deps;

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
      if (!workIsWithWorker(task)) {
        return yield* makeBotCollabError(
          "already_settled",
          "This worker already submitted worker_done.",
        );
      }
      const run = yield* store.getRun(task.runId);
      if (!run) {
        return yield* makeBotCollabError("run_not_found", `Run ${task.runId} not found.`);
      }

      const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
      const isBotCoordinator = coordBot !== null && coordBot.deletedAt === null;

      const workerShell = yield* threadManagement
        .getThreadShell(input.callerThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const originRunId = workerShell?.activeRunId ?? null;

      const now = yield* nowIso;
      const questionId = yield* newId("botq");
      // A worker can paste a key into a question; blank it before the database and the wake message.
      const redact = yield* Effect.promise(() => BotVault.secretRedactor());
      const question: BotQuestionRecord = {
        id: questionId,
        runId: task.runId,
        taskId: task.id,
        dispatchId: task.dispatchId!,
        workerThreadId: input.callerThreadId,
        originRunId,
        question: redact(input.question.trim()),
        options: (input.options ?? []).map(redact),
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
          isBotCoordinator
            ? `Answer directly yourself with \`bot_reply\` (questionId: "${questionId}"). Do NOT ask the owner or tell the owner to reply.`
            : `Reply with \`bot_reply\` (questionId: "${questionId}").`,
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

      if (isBotCoordinator) {
        const homeShell = yield* threadManagement
          .getThreadShell(ThreadId.make(coordBot.homeThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        yield* store.insertTimelineRecord({
          id: yield* newId("bottl"),
          botId: coordBot.id,
          threadId: coordBot.homeThreadId,
          kind: "worker_qa",
          anchorRunId: homeShell?.activeRunId ?? null,
          anchorMessageId: null,
          title: task.title,
          detail: question.question,
          secondaryDetail: null,
          status: "pending",
          noActionNeeded: true,
          relatedTaskId: task.id,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: null,
          lookedAt: null,
          found: null,
          createdAt: now,
          updatedAt: now,
        });
      }

      yield* publishSnapshot;
      yield* flushOutbox;
      return { question: res.question, task: res.task };
    },
  );

  const reply: BotCollabService["Service"]["reply"] = Effect.fn("BotCollabService.reply")(
    function* (input) {
      if (yield* Effect.promise(() => BotVault.containsAnySecret(input.answer))) {
        return yield* makeBotCollabError(
          "secret_rejected",
          "Use the vault to share credentials in this answer.",
        );
      }
      // Allow coordinator Bot to answer native `user_input` questions via `bot_reply` cleanly too.
      let nativePending = pendingNativeQuestionsByRequestId.get(input.questionId);
      if (!nativePending) {
        const line = yield* store.getTimelineRecord(nativeQuestionTimelineId(input.questionId));
        const bot = line?.status === "pending" ? yield* store.getBot(line.botId) : null;
        const worker = line?.relatedTaskId ? yield* store.getTask(line.relatedTaskId) : null;
        const workerThreadId = line?.relatedThreadId ?? worker?.workerThreadId;
        if (line && bot?.deletedAt === null && workerThreadId) {
          if (input.callerThreadId !== undefined && input.callerThreadId !== bot.homeThreadId) {
            return yield* makeBotCollabError(
              "unauthorized",
              "Only the coordinator may answer this question.",
            );
          }
          const records = yield* readThreadRecords(
            threadManagement.getThreadRecords(
              ThreadId.make(workerThreadId),
              ["turnItems", "runtimeRequests"],
              { runtimeRequestStatuses: ["pending"], turnItemTypes: ["user_input_request"] },
            ),
          );
          if (records._tag === "unread")
            return yield* makeBotCollabError(
              "orchestration_error",
              "Could not read the worker question. Try again.",
            );
          const pending = records.value.runtimeRequests.some(
            (request) => request.id === input.questionId,
          );
          const question = records.value.turnItems.find(
            (item) => item.type === "user_input_request" && item.requestId === input.questionId,
          );
          if (pending && question?.type === "user_input_request") {
            nativePending = {
              botId: bot.id,
              homeThreadId: bot.homeThreadId,
              workerThreadId,
              workerLabel: line.title ?? "Worker",
              relatedTaskId: line.relatedTaskId,
              timelineId: line.id,
              questionIds: question.questions.map((entry) => entry.id),
            };
          }
        }
      }
      if (nativePending) {
        if (
          input.callerThreadId !== undefined &&
          nativePending.homeThreadId !== input.callerThreadId
        ) {
          return yield* makeBotCollabError(
            "unauthorized",
            `Only coordinator thread ${nativePending.homeThreadId} may answer this question.`,
          );
        }
        const answers: ProviderUserInputAnswers = Object.fromEntries(
          nativePending.questionIds.map((qId) => [qId, input.answer.trim()]),
        );
        yield* threadManagement
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`bot:native-reply:${input.questionId}`),
            threadId: ThreadId.make(nativePending.workerThreadId),
            requestId: RuntimeRequestId.make(input.questionId),
            answers,
          })
          .pipe(Effect.mapError((err) => makeBotCollabError("orchestration_error", String(err))));
        const now = yield* nowIso;
        const redact = yield* Effect.promise(() => BotVault.secretRedactor());
        yield* store.updateTimelineRecord({
          id: nativePending.timelineId,
          secondaryDetail: redact(input.answer.trim()),
          status: "answered",
          noActionNeeded: true,
          now,
        });
        pendingNativeQuestionsByRequestId.delete(input.questionId);
        yield* publishSnapshot;
        yield* maybeRunPendingWrapUp(nativePending.botId);
        const fallbackTask =
          (nativePending.relatedTaskId
            ? yield* store.getTask(nativePending.relatedTaskId)
            : null) ??
          ({
            id: nativePending.relatedTaskId ?? input.questionId,
            runId: "",
            title: nativePending.workerLabel,
            spec: "",
            dependsOn: [],
            gateId: null,
            target: null,
            runtimeMode: BOT_RUNTIME_MODE,
            interactionMode: "default",
            linkOrigin: null,
            status: "running",
            dispatchId: null,
            workerThreadId: nativePending.workerThreadId,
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
            lastActivityAt: now,
            stuckNotifiedAt: null,
            repoPath: null,
            targetBranch: null,
            scope: [],
            mergeState: null,
            mergeNote: null,
            mergeAttempts: 0,
            queue: null,
            createdAt: now,
            updatedAt: now,
          } satisfies BotTaskRecord);
        const fallbackQuestion: BotQuestionRecord = {
          id: input.questionId,
          runId: fallbackTask.runId,
          taskId: fallbackTask.id,
          dispatchId: fallbackTask.dispatchId ?? "",
          workerThreadId: nativePending.workerThreadId,
          originRunId: null,
          question: "",
          options: [],
          status: "answered",
          answer: input.answer.trim(),
          answeredBy: input.answeredBy,
          createdAt: now,
          answeredAt: now,
          deliveredAt: now,
        };
        return { question: fallbackQuestion, task: fallbackTask };
      }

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

      const timelineRow = yield* store.findTimelineByTaskAndKind({
        relatedTaskId: res.task.id,
        kind: "worker_qa",
      });
      if (timelineRow && timelineRow.status === "pending") {
        yield* store.updateTimelineRecord({
          id: timelineRow.id,
          secondaryDetail: input.answer.trim(),
          status: "answered",
          noActionNeeded: true,
          now,
        });
      }

      const answeredItem = yield* store.getItemByWorkerTask(res.task.id);
      if (answeredItem) yield* linkItemToActiveRun(answeredItem.botId, answeredItem.id);
      yield* publishSnapshot;
      if (res.resumed) {
        yield* flushOutbox;
      }
      yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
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
      allowedStatuses: ["running", "stuck", "waiting_reply"],
    });
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    const board = yield* resolveOptionalBoard(
      `worker:${task.id}:${task.dispatchId!}`,
      input.board,
      redact,
    );
    const updated = yield* store.saveWorkerReport({
      taskId: task.id,
      workerThreadId: input.callerThreadId,
      dispatchId: task.dispatchId!,
      summary: redact(input.summary.trim()),
      result: input.result?.trim() ? redact(input.result.trim()) : null,
      board: board.provided ? board.board : null,
      changedFiles: (input.changedFiles ?? []).map(redact),
      needsCoordinator: input.needsCoordinator === true,
      needsCoordinatorReason:
        input.needsCoordinator && input.needsCoordinatorReason?.trim()
          ? redact(input.needsCoordinatorReason.trim()).slice(0, 500)
          : null,
      now: yield* nowIso,
    });
    if (updated === null)
      return yield* makeBotCollabError("invalid_state", `Task ${task.id} is already settling.`);
    yield* publishSnapshot;
    const run = yield* store.getRun(task.runId);
    return { task: updated, runStatus: run?.status ?? "active" };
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
      if (task.status !== "queued") {
        return yield* makeBotCollabError(
          "invalid_state",
          `Task ${taskId} is "${task.status}" and can no longer be blocked by a new gate.`,
        );
      }
    }

    const now = yield* nowIso;
    const gateId = yield* newId("botgate");
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    const gate: BotGateRecord = {
      id: gateId,
      runId: run.id,
      title: redact(input.title.trim()),
      question: redact(input.question.trim()),
      blockedTaskIds,
      status: "pending",
      resolutionNote: null,
      resolvedBy: null,
      createdAt: now,
      resolvedAt: null,
    };
    if (!(yield* store.createGateAndBlockTasks({ gate, now }))) {
      return yield* makeBotCollabError(
        "invalid_state",
        "A selected task is no longer queued. Refresh its status before creating the gate.",
      );
    }
    const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
    if (coordBot && coordBot.deletedAt === null) {
      const homeShell = yield* threadManagement
        .getThreadShell(ThreadId.make(coordBot.homeThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      yield* store.insertTimelineRecord({
        id: yield* newId("bottl"),
        botId: coordBot.id,
        threadId: coordBot.homeThreadId,
        kind: "worker_gate",
        anchorRunId: homeShell?.activeRunId ?? null,
        anchorMessageId: null,
        title: gate.title,
        detail: gate.question,
        secondaryDetail: null,
        status: "pending",
        noActionNeeded: true,
        relatedTaskId: gate.blockedTaskIds[0] ?? null,
        relatedPeerBotId: null,
        relatedPeerRequestId: null,
        relatedBatchId: null,
        lookedAt: null,
        found: null,
        createdAt: now,
        updatedAt: now,
      });
    }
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
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    const note = input.note?.trim() ? redact(input.note.trim()) : null;
    const wakeOutbox = yield* makeOutboxInput({
      dedupeKey: `gate:${existing.id}:${input.decision}`,
      kind: "coordinator_wake",
      runId: run.id,
      projectId: run.projectId,
      targetThreadId: run.coordinatorThreadId,
      text: [
        `[Decision Gate ${input.decision.toUpperCase()}]`,
        `Gate: ${existing.id} (${redact(existing.title)})`,
        `Decision: ${input.decision} by ${input.resolvedBy}`,
        ...(note ? [`Note: ${note}`] : []),
      ].join("\n"),
      mode: "queue",
      createdAt: now,
    });

    const resolved = yield* store.resolveGateAndUpdateTasks({
      gateId: input.gateId,
      runId: existing.runId,
      decision: input.decision,
      resolutionNote: note,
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
    if (existing.blockedTaskIds[0]) {
      const timelineRow = yield* store.findTimelineByTaskAndKind({
        relatedTaskId: existing.blockedTaskIds[0],
        kind: "worker_gate",
      });
      if (timelineRow && timelineRow.status === "pending") {
        yield* store.updateTimelineRecord({
          id: timelineRow.id,
          secondaryDetail: note || (input.decision === "approved" ? "Approved" : "Rejected"),
          status: input.decision,
          noActionNeeded: true,
          now,
        });
      }
    }
    yield* scheduleReadyTasks(existing.runId);
    yield* flushOutbox;
    yield* publishSnapshot;
    yield* maybeRunPendingWrapUpByThread(run.coordinatorThreadId);
    return resolved;
  });

  return { ask, reply, workerDone, gateCreate, gateResolve };
};
