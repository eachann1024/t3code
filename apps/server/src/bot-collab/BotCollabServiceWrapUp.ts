import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  BOT_WRAP_UP_BUSY_PERCENT,
  DEFAULT_BOT_WRAP_UP,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { contextBoundaryOrdinal } from "../orchestration-v2/contextBoundary.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotWrapUp from "./BotWrapUp.ts";
import { loadBotModelRouting, routedModelsFor } from "./BotModelRouting.ts";
import type { BotRecord, BotTimelineRecord } from "./types.ts";
import {
  knownModelContextWindowTokens,
  workerModelKey,
  extractErrorMessageChain,
  classifyRetryableModelError,
  type WorkerCandidate,
  type makeBotWorkerModels,
} from "./BotCollabServiceWorkerModels.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import {
  makeBotCollabError,
  ACTIVE_TASK_STATUSES,
  withKeyedLock,
  type KeyedLock,
  itemWorkerTaskIds,
  readThreadRecords,
  type makeBotCollabContext,
  type PendingNativeQuestion,
} from "./BotCollabServiceShared.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotWorkerFolders } from "./BotCollabServiceWorkerFolders.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";

const WRAP_UP_SUMMARY_TIMEOUT_SECONDS = 60;

export function isWrapUpMessageId(messageId: string): boolean {
  return (
    messageId.startsWith(BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX) ||
    messageId.startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX)
  );
}

export const makeBotWrapUp = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly pathService: Path.Path;
    readonly projects: ProjectService.ProjectService["Service"];
    readonly managedFoldersOption: Option.Option<
      ManagedProjectFolders.ManagedProjectFolders["Service"]
    >;
    readonly textGenerationOption: Option.Option<TextGeneration.TextGeneration["Service"]>;
    readonly fs: FileSystem.FileSystem;
    readonly serverConfig: ServerConfig.ServerConfig["Service"];
    readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
    readonly pendingNativeQuestionsByRequestId: Map<string, PendingNativeQuestion>;
    readonly threadCommands: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
    readonly deletedBotIds: Set<string>;
    readonly random: SecureRandom.SecureRandom["Service"];
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "store" | "gitText" | "nowIso" | "gitIsAncestor" | "newId" | "readThreadShell"
  > &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<
      ReturnType<typeof makeBotWorkerModels>,
      | "buildWorkerModelQueue"
      | "orderUntriedCandidates"
      | "activeCooldownMap"
      | "selectCandidateFromCooldowns"
      | "modelUnavailableReason"
      | "recordWorkerModelCooldown"
    > &
    Pick<ReturnType<typeof makeBotWorkerFolders>, "reclaimTaskFolder" | "workerStillUsingFolder"> &
    Pick<ReturnType<typeof makeBotOutbox>, "makeOutboxInput" | "flushOutbox">,
) => {
  const {
    threadManagement,
    readThreadShell,
    store,
    gitText,
    pathService,
    projects,
    managedFoldersOption,
    nowIso,
    publishSnapshot,
    textGenerationOption,
    fs,
    serverConfig,
    buildWorkerModelQueue,
    orderUntriedCandidates,
    activeCooldownMap,
    selectCandidateFromCooldowns,
    modelUnavailableReason,
    recordWorkerModelCooldown,
    gitIsAncestor,
    gitDriver,
    reclaimTaskFolder,
    newId,
    workerStillUsingFolder,
    pendingNativeQuestionsByRequestId,
    makeOutboxInput,
    threadCommands,
    deletedBotIds,
    flushOutbox,
    random,
  } = deps;

  const WRAP_UP_REQUEST_COOLDOWN_MS = 30 * 60_000;
  const wrapUpRequestedAtByBotId = new Map<
    string,
    { atMs: number; reason: BotWrapUp.WrapUpReason }
  >();
  const lastWrapUpSkipByBotId = new Map<
    string,
    { readonly at: string; readonly reason: string; readonly detail: string }
  >();
  const wrapUpLocks = new Map<string, KeyedLock>();

  const readWrapUpPayload = (record: BotTimelineRecord) =>
    BotWrapUp.readWrapUpPayload(record.detail);

  const readContextUsage = Effect.fn("BotCollabService.readContextUsage")(function* (
    threadId: string,
    options?: { readonly targetRunId?: string; readonly allowEstimate?: boolean },
  ) {
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(threadId))
      .pipe(Effect.orElseSucceed(() => null));
    const activeProviderThreadId = shell?.activeProviderThreadId ?? null;

    if (options?.targetRunId !== undefined) {
      const targetRunId = options.targetRunId;
      const records = yield* threadManagement
        .getThreadRecords(ThreadId.make(threadId), ["attempts", "providerTurns"])
        .pipe(Effect.orElseSucceed(() => null));
      const targetAttempts = (records?.attempts ?? []).filter(
        (attempt) => String(attempt.runId) === targetRunId,
      );
      const targetAttemptIds = new Set(targetAttempts.map((attempt) => attempt.id));
      const targetTurnIds = new Set(
        targetAttempts.flatMap((attempt) =>
          attempt.providerTurnId === null ? [] : [attempt.providerTurnId],
        ),
      );
      const usage = (records?.providerTurns ?? [])
        .filter(
          (turn) =>
            (activeProviderThreadId === null || turn.providerThreadId === activeProviderThreadId) &&
            ((turn.runAttemptId !== null && targetAttemptIds.has(turn.runAttemptId)) ||
              targetTurnIds.has(turn.id)),
        )
        .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
        .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
      if (!usage) return null;
      const max =
        usage.maxTokens !== undefined && usage.maxTokens !== null && usage.maxTokens > 0
          ? usage.maxTokens
          : shell
            ? knownModelContextWindowTokens(
                shell.modelSelection.model,
                shell.modelSelection.options,
              )
            : null;
      return {
        used: usage.usedTokens,
        max,
        percent: max !== null && max > 0 ? (usage.usedTokens / max) * 100 : null,
        estimated: false,
      };
    }

    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(threadId), ["providerTurns"], {
        ...(activeProviderThreadId === null
          ? {}
          : { providerTurnThreadIds: [activeProviderThreadId] }),
        latestProviderTurnUsageOnly: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
    const usage = (records?.providerTurns ?? [])
      .filter(
        (turn) =>
          activeProviderThreadId === null || turn.providerThreadId === activeProviderThreadId,
      )
      .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
      .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    if (usage && usage.maxTokens !== undefined && usage.maxTokens !== null && usage.maxTokens > 0) {
      return {
        used: usage.usedTokens,
        max: usage.maxTokens,
        percent: (usage.usedTokens / usage.maxTokens) * 100,
        estimated: false,
      };
    }
    if (options?.allowEstimate === false) return null;

    // Fallback when provider (e.g. Antigravity) omits tokenUsage or maxTokens: estimate from known model capacity.
    const estimatedMax = shell
      ? knownModelContextWindowTokens(shell.modelSelection.model, shell.modelSelection.options)
      : null;
    let used = usage?.usedTokens ?? null;
    if (used === null) {
      const fullRecords = yield* threadManagement
        .getThreadRecords(ThreadId.make(threadId), ["runs", "messages", "turnItems"])
        .pipe(Effect.orElseSucceed(() => null));
      if (fullRecords) {
        const boundary = contextBoundaryOrdinal({
          runs: fullRecords.runs,
          turnItems: fullRecords.turnItems,
        });
        const activeRunIds = new Set(
          fullRecords.runs.filter((r) => r.ordinal >= boundary).map((r) => r.id),
        );
        let chars = 0;
        for (const item of fullRecords.turnItems) {
          if (item.runId !== null && activeRunIds.has(item.runId)) {
            chars += BotWrapUp.jsonLength(item);
          }
        }
        if (chars === 0) {
          for (const msg of fullRecords.messages) {
            if (msg.runId !== null && activeRunIds.has(msg.runId)) {
              chars += msg.text.length;
            }
          }
        }
        if (chars > 0) used = Math.ceil(chars / 4);
      }
    }
    if (used === null && estimatedMax === null) return null;
    const percent =
      used !== null && estimatedMax !== null && estimatedMax > 0
        ? (used / estimatedMax) * 100
        : null;
    return {
      used: used ?? 0,
      max: estimatedMax,
      percent,
      estimated: true,
    };
  });

  const activeTasksForBot = Effect.fn("BotCollabService.activeTasksForBot")(function* (
    bot: BotRecord,
  ) {
    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    return tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status));
  });

  /** The Bot's runs since its latest context boundary, as the fold reads them. */
  const readFoldRuns = Effect.fn("BotCollabService.readFoldRuns")(function* (bot: BotRecord) {
    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(bot.homeThreadId), ["runs", "messages", "turnItems"])
      .pipe(Effect.orElseSucceed(() => null));
    if (!records) return null;
    const boundary = contextBoundaryOrdinal({ runs: records.runs, turnItems: records.turnItems });
    const charsByRun = new Map<string, number>();
    for (const item of records.turnItems) {
      if (item.runId === null) continue;
      charsByRun.set(item.runId, (charsByRun.get(item.runId) ?? 0) + BotWrapUp.jsonLength(item));
    }
    const messagesByRun = new Map<string, Array<(typeof records.messages)[number]>>();
    for (const message of records.messages) {
      if (message.runId === null) continue;
      messagesByRun.set(message.runId, [...(messagesByRun.get(message.runId) ?? []), message]);
    }
    const activityByRun = new Map<string, Array<string>>();
    const handoffByRun = new Map<string, string>();
    for (const item of records.turnItems) {
      if (item.runId === null) continue;
      if (item.type === "handoff" && item.summary) {
        handoffByRun.set(item.runId, item.summary);
        continue;
      }
      const label = BotWrapUp.describeActivityItem(item);
      if (label === null) continue;
      activityByRun.set(item.runId, [...(activityByRun.get(item.runId) ?? []), label]);
    }
    return records.runs
      .filter(
        (run) =>
          run.ordinal >= boundary &&
          run.startedAt !== null &&
          (run.status === "completed" ||
            run.status === "failed" ||
            run.status === "interrupted" ||
            run.status === "cancelled") &&
          // A failed rebuild never became the context (see isFailedFreshRun); its prompt is not history.
          (run.status !== "failed" ||
            !String(run.userMessageId).startsWith(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX)),
      )
      .map((run): BotWrapUp.WrapUpRunInput => {
        const messages = (messagesByRun.get(run.id) ?? []).toSorted(
          (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
        );
        const prompt = messages.find((message) => message.id === run.userMessageId);
        return {
          id: run.id,
          ordinal: run.ordinal,
          userMessageId: run.userMessageId,
          senderThreadId: prompt?.senderThreadId ?? null,
          previousHandoff: handoffByRun.get(run.id),
          completed: run.status === "completed",
          ownerPrompt:
            prompt !== undefined &&
            prompt.createdBy === "user" &&
            (prompt.senderThreadId ?? null) === null &&
            prompt.notification === undefined,
          replied: messages.some(
            (message) => message.role === "assistant" && message.text.trim().length > 0,
          ),
          messages: messages.map((message) => ({
            id: message.id,
            role: message.role,
            text: message.text,
            attachments: message.attachments.map(
              (attachment) => `${attachment.name} (${attachment.type}, ${attachment.id})`,
            ),
          })),
          activity: activityByRun.get(run.id) ?? [],
          chars:
            charsByRun.get(run.id) ??
            messages.reduce((sum, message) => sum + message.text.length, 0),
        };
      });
  });

  /** Everything planFold reads, from the thread and the store. */
  const readFoldInputs = Effect.fn("BotCollabService.readFoldInputs")(function* (bot: BotRecord) {
    const runs = yield* readFoldRuns(bot);
    if (runs === null) return null;
    return {
      runs,
      items: yield* store.listItemsByBot(bot.id),
      tasks: yield* store.listTasksByCoordinator(bot.homeThreadId),
      itemRunLinks: yield* store.listItemRunsByBot(bot.id),
    };
  });

  /** Main checkout of a worker's folder, from its shared git dir. */
  const repoRootOfWorktree = Effect.fn("BotCollabService.repoRootOfWorktree")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* gitText(worktreePath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (!commonDir) return null;
    return pathService.basename(commonDir) === ".git" ? pathService.dirname(commonDir) : commonDir;
  });

  /**
   * Every repository the wrap-up answers for: the project, the ones the Bot names, and each repo its
   * workers ran in. A path git cannot read is returned as unreadable, never dropped.
   */
  const repoRootsFor = Effect.fn("BotCollabService.repoRootsFor")(function* (
    bot: BotRecord,
    extra: ReadonlyArray<string>,
  ) {
    const projectOpt = yield* projects
      .getById(ProjectId.make(bot.projectId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    // Workers since the last handoff, or still holding a folder; older repos were answered for then.
    const lastDone = yield* latestWrapUp(bot.id, "completed");
    const sinceMs =
      lastDone !== null
        ? Date.parse(lastDone.createdAt)
        : DateTime.toEpochMillis(yield* DateTime.now) - 3 * 86_400_000;
    const tasks = (yield* store.listTasksByCoordinator(bot.homeThreadId)).filter(
      (task) =>
        (task.worktreePath !== null && task.worktreeCleanedAt === null) ||
        Date.parse(task.updatedAt) >= sinceMs,
    );
    const targetBranchByRepo = new Map<string, string>();
    // The scratch ("No project") root is a plain folder, not a repository: nothing to check there.
    const projectIsScratch =
      Option.isSome(managedFoldersOption) &&
      (yield* managedFoldersOption.value.isScratchProject(ProjectId.make(bot.projectId)));
    const candidates = new Set<string>([
      ...extra,
      ...(Option.isSome(projectOpt) && !projectIsScratch ? [projectOpt.value.workspaceRoot] : []),
    ]);
    const unreadable: Array<string> = [];
    if (Option.isNone(projectOpt) && !projectIsScratch) unreadable.push(`project ${bot.projectId}`);
    for (const task of tasks.toSorted(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    )) {
      if (task.repoPath) {
        candidates.add(task.repoPath);
        if (task.targetBranch) targetBranchByRepo.set(task.repoPath, task.targetBranch);
      } else if (task.worktreePath && task.worktreeCleanedAt === null) {
        const root = yield* repoRootOfWorktree(task.worktreePath);
        if (root) candidates.add(root);
        else if (task.branch !== null) unreadable.push(task.worktreePath);
      }
    }
    const roots = new Set<string>();
    const targetRefByRoot: Record<string, string> = {};
    for (const candidate of candidates) {
      const root = yield* gitText(candidate, ["rev-parse", "--show-toplevel"]);
      if (!root) {
        unreadable.push(candidate);
        continue;
      }
      roots.add(root);
      const targetBranch = targetBranchByRepo.get(candidate);
      if (targetBranch) targetRefByRoot[root] ??= `refs/heads/${targetBranch}`;
    }
    for (const root of roots) {
      if (targetRefByRoot[root]) continue;
      const current = yield* gitText(root, ["symbolic-ref", "-q", "HEAD"]);
      if (current) targetRefByRoot[root] = current;
    }
    return { roots: [...roots], unreadable, targetRefByRoot };
  });

  const latestWrapUp = (botId: string, status?: string) =>
    store.getLatestTimelineOfKind({ botId, kind: "wrap_up", status });

  const recentCommitsFor = Effect.fn("BotCollabService.recentCommitsFor")(function* (
    roots: ReadonlyArray<string>,
    targetRefByRoot: Readonly<Record<string, string>>,
    sinceIso: string | null,
  ) {
    const lines: Array<string> = [];
    const heads: Record<string, string> = {};
    const headRefs: Record<string, string> = {};
    const unreadable: Array<string> = [];
    for (const root of roots) {
      const ref = targetRefByRoot[root];
      const head = yield* gitText(root, ["rev-parse", "--verify", ref ?? "HEAD"]);
      if (!head) {
        unreadable.push(root);
        continue;
      }
      heads[root] = head;
      if (ref) headRefs[root] = ref;
      const log = yield* gitText(root, [
        "log",
        "--oneline",
        "--no-decorate",
        "-n",
        "8",
        ...(sinceIso ? [`--since=${sinceIso}`] : []),
        head,
      ]);
      if (log === null) {
        unreadable.push(root);
        continue;
      }
      for (const line of log.split("\n").filter(Boolean)) {
        lines.push(roots.length > 1 ? `${pathService.basename(root)}: ${line}` : line);
      }
    }
    return { lines, heads, headRefs, unreadable };
  });

  const recordWrapUpSkip = Effect.fn("BotCollabService.recordWrapUpSkip")(function* (
    botId: string,
    trigger: BotWrapUp.WrapUpReason,
    skipReason: string,
    detail: string,
  ) {
    const at = yield* nowIso;
    lastWrapUpSkipByBotId.set(botId, { at, reason: skipReason, detail });
    yield* Effect.logDebug("bot wrap-up not triggered", {
      botId,
      trigger,
      skipReason,
      detail,
    });
  });

  const settleWrapUpRecord = Effect.fn("BotCollabService.settleWrapUpRecord")(function* (
    record: BotTimelineRecord,
    status: string,
    patch: Partial<BotWrapUp.WrapUpPayload>,
    anchorMessageId?: string,
  ) {
    const payload = readWrapUpPayload(record);
    yield* store.updateTimelineRecord({
      id: record.id,
      status,
      detail: payload === null ? record.detail : BotWrapUp.encodePayload({ ...payload, ...patch }),
      ...(anchorMessageId === undefined ? {} : { secondaryDetail: anchorMessageId }),
      now: yield* nowIso,
    });
    yield* publishSnapshot;
  });

  const LIVE_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;

  /**
   * Builds and sends the rebuild as a fresh-context run once the wrap-up's own turn has ended and
   * nothing else is queued, so the snapshot holds the turn's last answer and every later message.
   * Everything it needs is in the persisted record, so a restart only delays it.
   */
  const dispatchPendingRebuildUnlocked = Effect.fn(
    "BotCollabService.dispatchPendingRebuildUnlocked",
  )(function* (bot: BotRecord, finishedRunId: string | null) {
    const record = yield* latestWrapUp(bot.id, "pending");
    if (!record) return;
    const payload = readWrapUpPayload(record);
    if (!payload?.request) {
      yield* settleWrapUpRecord(record, "failed", {
        error: "This wrap-up kept nothing to rebuild from",
      });
      return;
    }
    const records = yield* threadManagement
      .getThreadRecords(ThreadId.make(bot.homeThreadId), ["runs"], {
        runStatuses: LIVE_RUN_STATUSES,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (!records) return;
    const isLive = (run: (typeof records.runs)[number]) =>
      String(run.id) !== finishedRunId && LIVE_RUN_STATUSES.some((status) => status === run.status);
    const anchor =
      record.anchorRunId === null
        ? undefined
        : records.runs.find((run) => String(run.id) === record.anchorRunId);
    if (anchor !== undefined && isLive(anchor)) return;
    if (records.runs.some(isLive)) return;

    const request = payload.request;
    const fold = yield* readFoldInputs(bot);
    if (fold === null) return;
    const plan = BotWrapUp.planFold({ ...fold, cardInputs: request.cards });
    const repoScan = yield* repoRootsFor(bot, request.repos);
    const lastDone = yield* latestWrapUp(bot.id, "completed");
    const commits = yield* recentCommitsFor(
      repoScan.roots,
      repoScan.targetRefByRoot,
      lastDone?.createdAt ?? null,
    );
    const openItems = fold.items.filter(
      (item) => item.state !== "done" && item.state !== "dropped",
    );
    const text = BotWrapUp.buildRebuildPrompt({
      botName: bot.name,
      threadId: bot.homeThreadId,
      nowIso: yield* nowIso,
      plan,
      items: fold.items,
      tasks: fold.tasks,
      cardInputs: request.cards,
      openItems,
      activeTasks: yield* activeTasksForBot(bot),
      recentCommits: commits.lines,
      next: request.next,
      summary: payload.summary ?? null,
    });
    const attempts = request.attempts + 1;
    const messageId = `${BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX}${record.id}:${attempts}`;
    const snapshot: Partial<BotWrapUp.WrapUpPayload> = {
      cards: plan.cards,
      foldableTokens: plan.foldableTokens,
      commits: commits.lines,
      openItemIds: openItems.map((item) => item.id),
      heads: commits.heads,
      headRefs: commits.headRefs,
      request: { ...request, attempts },
    };
    const sent = yield* threadManagement
      .sendToThread({
        projectId: ProjectId.make(bot.projectId),
        commandId: CommandId.make(`bot:wrap-up-rebuild:${record.id}:${attempts}`),
        threadId: ThreadId.make(bot.homeThreadId),
        messageId: MessageId.make(messageId),
        text,
        attachments: [],
        mode: "queue",
        freshContext: true,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.result);
    if (Result.isFailure(sent)) {
      yield* settleWrapUpRecord(record, "failed", { ...snapshot, error: String(sent.failure) });
      return;
    }
    yield* settleWrapUpRecord(record, "rebuilding", snapshot, messageId);
  });

  const dispatchPendingRebuild = (bot: BotRecord, finishedRunId: string | null) =>
    withKeyedLock(wrapUpLocks, bot.id, dispatchPendingRebuildUnlocked(bot, finishedRunId));

  /**
   * Ends a rebuild once its fresh-context run settles; a failed one gets one more try. Only a
   * completed rebuild moves the context boundary (see contextBoundary.ts).
   */
  const settleRebuildRun = Effect.fn("BotCollabService.settleRebuildRun")(function* (
    bot: BotRecord,
    userMessageId: string,
    runId: string,
    runStatus: string,
  ) {
    yield* withKeyedLock(
      wrapUpLocks,
      bot.id,
      Effect.gen(function* () {
        const recordId = userMessageId
          .slice(BotWrapUp.WRAP_UP_REBUILD_MESSAGE_PREFIX.length)
          .split(":")[0];
        const record = yield* latestWrapUp(bot.id, "rebuilding");
        if (!record || record.id !== recordId) return;
        if (runStatus === "completed") {
          const usage = yield* readContextUsage(bot.homeThreadId, { targetRunId: runId });
          yield* settleWrapUpRecord(record, "completed", { afterTokens: usage?.used ?? null });
          return;
        }
        const attempts = readWrapUpPayload(record)?.request?.attempts ?? 2;
        if (attempts < 2) {
          yield* store.updateTimelineRecord({
            id: record.id,
            status: "pending",
            now: yield* nowIso,
          });
          yield* dispatchPendingRebuildUnlocked(bot, runId);
          return;
        }
        yield* settleWrapUpRecord(record, "failed", { error: `Rebuild run ${runStatus}` });
      }),
    );
  });

  /**
   * The worker model (the one the Bot's workers use) writes the note that stands in for the folded
   * turns. The coordinator is never woken; any failure or delay returns null and the fold goes on
   * with the code-built lines.
   */
  const summarizeFold = Effect.fn("BotCollabService.summarizeFold")(
    function* (bot: BotRecord, prompt: string) {
      if (Option.isNone(textGenerationOption)) return null;
      const shell = yield* threadManagement.getThreadShell(ThreadId.make(bot.homeThreadId));
      if (shell === null) return null;
      const projectId = ProjectId.make(bot.projectId);
      const table = yield* loadBotModelRouting(fs, pathService, serverConfig.stateDir);
      const { workerDefault, selections } = yield* buildWorkerModelQueue({
        projectId,
        saved: bot.workerModelSelection,
        session: shell.modelSelection,
        routed: bot.workerModelSelection !== null ? routedModelsFor(table, "chore") : [],
      });
      const candidates: Array<WorkerCandidate> = selections.map((selection) => ({
        kind: "queue",
        key: workerModelKey(selection),
        selection,
      }));
      // Providers run in a working directory; the note needs no checkout.
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wrap-up-summary-" });
      const fullPrompt = `${prompt}\n\nReturn only a JSON object with a single "transcription" string containing the note. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.`;
      let activeCandidate: ModelSelection | null = null;
      const triedKeys: Array<string> = [];

      const runCandidates = Effect.gen(function* () {
        while (true) {
          const orderedUntried = orderUntriedCandidates(
            candidates,
            triedKeys,
            workerDefault.fallback !== null,
          );
          const cooldowns = yield* activeCooldownMap;
          const picked = selectCandidateFromCooldowns(orderedUntried, cooldowns);
          if (picked.kind === "exhausted") {
            return null;
          }
          if (picked.kind === "wait_cooldown") {
            const nowMs = yield* Clock.currentTimeMillis;
            const delayMs = Math.max(1, picked.wakeAtMs - nowMs);
            yield* Effect.sleep(Duration.millis(delayMs));
            continue;
          }
          const candidateSelection = picked.candidate.selection!;
          if ((yield* modelUnavailableReason(projectId, candidateSelection, true)) !== null) {
            triedKeys.push(picked.candidate.key);
            continue;
          }
          activeCandidate = candidateSelection;
          const attempt = yield* textGenerationOption.value
            .generateTranscriptionPostProcessing(
              { cwd, prompt: fullPrompt, modelSelection: candidateSelection },
              { allowModelFallback: false },
            )
            .pipe(Effect.result);
          activeCandidate = null;
          if (Result.isSuccess(attempt)) {
            const text = BotWrapUp.clipSummary(attempt.success.transcription);
            return text.length > 0 ? text : (null as string | null);
          }
          const errText = extractErrorMessageChain(attempt.failure);
          const classified = classifyRetryableModelError(errText);
          triedKeys.push(picked.candidate.key);
          if (classified === null) {
            return null;
          }
          yield* recordWorkerModelCooldown({
            instanceId: candidateSelection.instanceId,
            model: candidateSelection.model,
            reason: `${classified.category}: ${classified.detail}`,
          });
        }
      });

      return yield* runCandidates.pipe(
        Effect.timeout(Duration.seconds(WRAP_UP_SUMMARY_TIMEOUT_SECONDS)),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (
              activeCandidate !== null &&
              (Cause.isTimeoutError(cause) || /timeout/i.test(String(cause)))
            ) {
              yield* recordWorkerModelCooldown({
                instanceId: activeCandidate.instanceId,
                model: activeCandidate.model,
                reason: "timeout: wrap-up summary timed out",
              });
            }
            yield* Effect.logWarning("bot wrap-up summary failed; using the code-built lines", {
              botId: bot.id,
              cause,
            });
            return null;
          }),
        ),
      );
    },
    (effect, bot) =>
      effect.pipe(
        Effect.scoped,
        Effect.catchCause((cause) =>
          Effect.logWarning("bot wrap-up summary failed; using the code-built lines", {
            botId: bot.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  const wrapUpDeps: BotWrapUp.WrapUpDeps = {
    nowMs: () => DateTime.now.pipe(Effect.map(DateTime.toEpochMillis)),
    nowIso: () => nowIso,
    getBot: (botId) => store.getBot(botId),
    listTasksByCoordinator: (coordinatorThreadId) =>
      store.listTasksByCoordinator(coordinatorThreadId),
    listItemsByBot: (botId) => store.listItemsByBot(botId),
    activeTasksForBot,
    latestCompletedWrapUp: (botId) =>
      latestWrapUp(botId, "completed").pipe(
        Effect.map((record) =>
          record === null
            ? null
            : {
                createdAt: record.createdAt,
                next: readWrapUpPayload(record)?.request?.next ?? null,
              },
        ),
      ),
    repoRootsFor,
    repoRootOfWorktree,
    gitIsAncestor,
    gitStatusPorcelain: (root) =>
      gitDriver
        .execute({
          operation: "BotCollab.wrapUp",
          cwd: root,
          args: ["status", "--porcelain"],
          allowNonZeroExit: true,
          timeoutMs: 15_000,
        })
        .pipe(
          // Only the end is trimmed: each line starts with a two-column status.
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trimEnd() : null)),
          Effect.orElseSucceed(() => null),
        ),
    readDirectory: (path) =>
      fs.readDirectory(path).pipe(
        Effect.match({
          onSuccess: (list): ReadonlyArray<string> => list,
          onFailure: (error): ReadonlyArray<string> | null =>
            error.reason._tag === "NotFound" ? [] : null,
        }),
      ),
    pathBasename: (path) => pathService.basename(path),
    cleanupWorkerTask: Effect.fn("BotCollabService.cleanupWorkerTask")(function* (taskId: string) {
      const task = yield* store.getTask(taskId);
      if (!task || !task.worktreePath || task.worktreeCleanedAt !== null) {
        return { ok: true as const, cleaned: true, reason: null as string | null };
      }
      const run = yield* store.getRun(task.runId);
      if (!run) {
        return { ok: true as const, cleaned: false, reason: "Run not found." };
      }
      const reclaim = yield* reclaimTaskFolder(task, run);
      if (reclaim.cleaned) {
        yield* store.markTaskWorktreeCleaned({
          taskId: task.id,
          runId: task.runId,
          now: yield* nowIso,
          removedPaths: reclaim.removedPaths,
        });
      }
      return { ok: true as const, cleaned: reclaim.cleaned, reason: reclaim.reason };
    }),
    readFoldInputs,
    readContextUsage,
    requestedReasonForBot: (botId) => wrapUpRequestedAtByBotId.get(botId)?.reason ?? null,
    summarizeFold,
    recentCommitsFor,
  };

  const makeWrapUpRecord = Effect.fn("BotCollabService.makeWrapUpRecord")(function* (
    bot: BotRecord,
    { payload, now }: NonNullable<BotWrapUp.WrapUpResult["fold"]>,
    anchorRunId: string | null = null,
  ): Effect.fn.Return<BotTimelineRecord> {
    return {
      id: yield* newId("bottl"),
      botId: bot.id,
      threadId: bot.homeThreadId,
      kind: "wrap_up",
      anchorRunId,
      anchorMessageId: null,
      title: "Wrap-up",
      detail: BotWrapUp.encodePayload(payload),
      secondaryDetail: null,
      status: payload.throughOrdinal === undefined ? "pending" : "ready",
      noActionNeeded: true,
      relatedTaskId: null,
      relatedPeerBotId: null,
      relatedPeerRequestId: null,
      relatedBatchId: null,
      lookedAt: payload.cards.length,
      found: payload.commits.length,
      createdAt: now,
      updatedAt: now,
    };
  });

  const schedulePendingRebuild = Effect.fn("BotCollabService.schedulePendingRebuild")(function* (
    bot: BotRecord,
    fold: NonNullable<BotWrapUp.WrapUpResult["fold"]>,
  ) {
    const superseded = yield* latestWrapUp(bot.id, "pending");
    if (superseded) {
      yield* settleWrapUpRecord(superseded, "failed", { error: "Superseded by a newer wrap-up" });
    }
    const shell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    yield* store.insertTimelineRecord(
      yield* makeWrapUpRecord(bot, fold, shell?.activeRunId ?? null),
    );
    yield* publishSnapshot;
    yield* dispatchPendingRebuildUnlocked(bot, null);
  });

  const pendingDispatchStartByBotId = new Map<string, number>();

  const hasActiveWork = Effect.fn("BotCollabService.hasActiveWork")(function* (bot: BotRecord) {
    if ((pendingDispatchStartByBotId.get(bot.id) ?? 0) > 0) {
      return true;
    }
    if (yield* store.hasPendingCoordinatorWake(bot.homeThreadId)) return true;
    for (const postMerge of yield* store.listRunningPostMerge()) {
      if (postMerge.coordinatorThreadId === bot.homeThreadId) return true;
    }
    for (const pending of yield* store.listPostMergePending()) {
      if (pending.coordinatorThreadId === bot.homeThreadId) return true;
    }
    const threadId = ThreadId.make(bot.homeThreadId);
    const [records, shell] = yield* Effect.all([
      readThreadRecords(
        threadManagement.getThreadRecords(threadId, ["runs", "runtimeRequests"], {
          runStatuses: LIVE_RUN_STATUSES,
          runtimeRequestStatuses: ["pending"],
        }),
      ),
      readThreadShell(bot.homeThreadId),
    ]);
    if (records._tag === "unread" || shell._tag !== "present") return true;
    if (
      records.value.runs.some((run) => LIVE_RUN_STATUSES.some((status) => status === run.status)) ||
      records.value.runtimeRequests.length > 0 ||
      shell.shell.activeRunId !== null ||
      (shell.shell.pendingBackgroundTasks?.length ?? 0) > 0
    ) {
      return true;
    }

    const tasks = yield* store.listTasksByCoordinator(bot.homeThreadId);
    if (tasks.some((task) => ACTIVE_TASK_STATUSES.has(task.status))) {
      return true;
    }
    for (const task of tasks) {
      if (
        task.worktreePath !== null &&
        task.worktreePath !== task.repoPath &&
        task.worktreeCleanedAt === null &&
        (yield* workerStillUsingFolder(task)) !== false
      ) {
        return true;
      }
    }

    if (yield* store.hasPendingQuestionsForCoordinator(bot.homeThreadId)) {
      return true;
    }
    for (const nativeQ of pendingNativeQuestionsByRequestId.values()) {
      if (nativeQ.botId === bot.id) return true;
    }
    if (yield* store.hasPendingGatesForCoordinator(bot.homeThreadId)) {
      return true;
    }
    const pendingPeers = yield* store.listPendingPeerRequests();
    if (pendingPeers.some((req) => req.fromBotId === bot.id || req.toBotId === bot.id)) {
      return true;
    }

    return false;
  });

  /**
   * Folds what can be folded now and records it ready for the next real turn. Checks of the
   * repositories and Items run only when the last Item closed and nothing is in flight; their
   * findings go to the Bot as a separate report and never hold the fold back.
   */
  const autoFoldUnlocked = Effect.fn("BotCollabService.autoFoldUnlocked")(function* (
    bot: BotRecord,
    requestId: string,
    source: "items" | "idle",
  ): Effect.fn.Return<"handled" | "wake" | "folded"> {
    const botId = bot.id;
    const items = yield* store.listItemsByBot(botId);
    const lastItem = !items.some((item) => item.state !== "done" && item.state !== "dropped");
    const busy = yield* hasActiveWork(bot);
    // The last Item closing waits for quiet so its checks see settled repositories.
    if (source === "items" && lastItem && busy) return "handled";
    const inspect = source === "items" && lastItem && !busy;
    const skipReason: BotWrapUp.WrapUpReason =
      source === "idle" ? "context_threshold" : lastItem ? "last_item_closed" : "item_closed";
    const running = yield* latestWrapUp(bot.id);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (
      running &&
      (running.status === "pending" || running.status === "rebuilding") &&
      nowMs - Date.parse(running.updatedAt) < WRAP_UP_REQUEST_COOLDOWN_MS
    ) {
      return "handled";
    }

    const result = yield* BotWrapUp.runWrapUp(wrapUpDeps, {
      botId,
      mode: "full",
      memorySaved: false,
      repos: [],
      trigger: "auto",
      inspect,
      foldLoose: !busy,
      ...(source === "idle" ? { reason: "context_threshold" as const } : {}),
    });
    const record = result.fold === null ? undefined : yield* makeWrapUpRecord(bot, result.fold);
    const wake =
      result.blockers.length === 0
        ? undefined
        : {
            ...(yield* makeOutboxInput({
              dedupeKey: `wrap-up-blocked:${requestId}`,
              kind: "coordinator_wake",
              runId: (yield* store.getActiveRunByCoordinator(bot.homeThreadId))?.id ?? requestId,
              projectId: bot.projectId,
              targetThreadId: bot.homeThreadId,
              text: BotWrapUp.formatWrapUpBlockedPrompt(result.blockers, yield* nowIso),
              mode: "queue",
              createdAt: yield* nowIso,
            })),
            messageId: `${BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX}${bot.id}:${requestId}`,
          };
    // The same lock admits new messages. The store also compares the request ID, which
    // changes if another Item opens, closes or edits the results while we check Git.
    const saved = yield* threadCommands.withLock(
      ThreadId.make(bot.homeThreadId),
      Effect.gen(function* () {
        const currentBot = yield* store.getBot(botId);
        if (
          currentBot === null ||
          currentBot.deletedAt !== null ||
          currentBot.paused ||
          !(currentBot.wrapUp ?? DEFAULT_BOT_WRAP_UP).on ||
          (inspect && (yield* hasActiveWork(bot)))
        )
          return false;
        return yield* store.finishPendingWrapUp({ botId, requestId, record, wake });
      }),
    );
    if (!saved) return "handled";
    if (record === undefined) {
      yield* recordWrapUpSkip(botId, skipReason, "not_worth_folding", result.message);
    } else {
      lastWrapUpSkipByBotId.delete(botId);
      yield* publishSnapshot;
    }
    if (wake !== undefined) {
      wrapUpRequestedAtByBotId.set(botId, { atMs: nowMs, reason: "last_item_closed" });
      return "wake";
    }
    return record === undefined ? "handled" : "folded";
  });

  const maybeRunPendingWrapUp = Effect.fn("BotCollabService.maybeRunPendingWrapUp")(
    function* (botId: string): Effect.fn.Return<boolean> {
      const outcome = yield* withKeyedLock(
        wrapUpLocks,
        botId,
        Effect.gen(function* () {
          const requestId = yield* store.getPendingWrapUp(botId);
          if (requestId === null) return "none";
          const bot = yield* store.getBot(botId);
          if (!bot || bot.deletedAt !== null || deletedBotIds.has(botId)) {
            yield* store.finishPendingWrapUp({ botId, requestId });
            return "handled";
          }
          if (bot.paused) return "handled";
          if (!(bot.wrapUp ?? DEFAULT_BOT_WRAP_UP).on) {
            yield* store.finishPendingWrapUp({ botId, requestId });
            yield* recordWrapUpSkip(
              botId,
              "last_item_closed",
              "disabled",
              "Auto wrap-up is disabled in Bot settings.",
            );
            return "handled";
          }
          return yield* autoFoldUnlocked(bot, requestId, "items");
        }),
      );
      if (outcome === "wake") yield* flushOutbox;
      return outcome !== "none";
    },
    (effect, botId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot auto wrap-up failed", { botId, cause }).pipe(Effect.as(true)),
        ),
      ),
  );

  const maybeRunPendingWrapUpByThread = Effect.fn("BotCollabService.maybeRunPendingWrapUpByThread")(
    function* (coordinatorThreadId: string) {
      const bot = yield* store.getBotByHomeThread(coordinatorThreadId);
      if (bot) yield* maybeRunPendingWrapUp(bot.id);
    },
  );

  /** Sends the Bot the wrap-up prompt when a trigger fires and folding is worth it. */
  const maybeRequestWrapUp = Effect.fn("BotCollabService.maybeRequestWrapUp")(
    function* (botId: string, reason: BotWrapUp.WrapUpReason) {
      const recordSkip = (skipReason: string, detail: string) =>
        recordWrapUpSkip(botId, reason, skipReason, detail);

      const bot = yield* store.getBot(botId);
      if (!bot || bot.deletedAt !== null || bot.paused) {
        yield* recordSkip("paused_or_missing", "Bot is paused or deleted.");
        return;
      }
      const settings = bot.wrapUp ?? DEFAULT_BOT_WRAP_UP;
      if (!settings.on) {
        yield* recordSkip("disabled", "Auto wrap-up is disabled in Bot settings.");
        return;
      }
      const pending = yield* store.getPendingWrapUp(bot.id);
      if (pending !== null || (yield* store.getReadyWrapUpForThread(bot.homeThreadId)) !== null)
        return;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const requested = wrapUpRequestedAtByBotId.get(bot.id);
      if (requested && nowMs - requested.atMs < WRAP_UP_REQUEST_COOLDOWN_MS) {
        yield* recordSkip("cooldown", `Cooldown active after ${requested.reason}.`);
        return;
      }
      const running = yield* latestWrapUp(bot.id);
      if (
        running &&
        (running.status === "pending" || running.status === "rebuilding") &&
        nowMs - Date.parse(running.updatedAt) < WRAP_UP_REQUEST_COOLDOWN_MS
      ) {
        yield* recordSkip("in_progress", `Wrap-up ${running.id} is already ${running.status}.`);
        return;
      }
      const usage = yield* readContextUsage(bot.homeThreadId);
      const percent = usage?.percent ?? null;
      const estTag = usage?.estimated ? " (估算)" : "";
      // Finished Items, and older turns of an idle Bot, fold silently: no prompt, no model call.
      if (
        reason === "context_threshold" &&
        usage !== null &&
        usage.used >= BotWrapUp.WRAP_UP_FOLD_MIN_TOKENS
      ) {
        const requestId = yield* store.requestPendingWrapUp(bot.id);
        if (requestId !== null && (yield* autoFoldUnlocked(bot, requestId, "idle")) === "folded") {
          return;
        }
      }
      const active = yield* activeTasksForBot(bot);
      let mode: BotWrapUp.WrapUpMode = "full";
      if (active.length > 0) {
        // Busy: only the near-full fallback, which keeps open work word for word.
        if (percent === null || percent < BOT_WRAP_UP_BUSY_PERCENT) {
          yield* recordSkip(
            percent === null ? "no_context_capacity" : "busy_below_threshold",
            percent === null
              ? `Busy with ${active.length} active task(s) and context capacity unavailable.`
              : `Busy with ${active.length} active task(s); context ${percent.toFixed(1)}%${estTag} < ${BOT_WRAP_UP_BUSY_PERCENT}%.`,
          );
          return;
        }
        mode = "soft";
      } else {
        if (reason === "context_threshold") {
          // An idle Bot folds by itself when its last Item closes; context size no longer starts it.
          yield* recordSkip("not_worth_folding", "Nothing old enough to fold yet.");
          return;
        }
        const inputs = yield* readFoldInputs(bot);
        if (inputs === null) {
          yield* recordSkip("unreadable_history", "Could not read the Bot conversation.");
          return;
        }
        const plan = BotWrapUp.planFold({ ...inputs, cardInputs: [] });
        if (
          !BotWrapUp.foldWorthIt({
            reason,
            foldableTokens: plan.foldableTokens,
            cards: plan.cards.length,
            percent,
          })
        ) {
          yield* recordSkip(
            "not_worth_folding",
            `cards=${plan.cards.length}, foldableTokens=${plan.foldableTokens}, context=${percent === null ? "n/a" : `${percent.toFixed(1)}%${estTag}`}.`,
          );
          return;
        }
      }
      if (
        (yield* store.getPendingWrapUp(bot.id)) !== null ||
        (yield* store.getReadyWrapUpForThread(bot.homeThreadId)) !== null
      )
        return;
      lastWrapUpSkipByBotId.delete(bot.id);
      wrapUpRequestedAtByBotId.set(bot.id, { atMs: nowMs, reason });
      const uuid = yield* random.uuidV4();
      yield* threadManagement.sendToThread({
        projectId: ProjectId.make(bot.projectId),
        commandId: CommandId.make(`bot:wrap-up:${bot.id}:${uuid}`),
        threadId: ThreadId.make(bot.homeThreadId),
        messageId: MessageId.make(`${BotWrapUp.WRAP_UP_PROMPT_MESSAGE_PREFIX}${bot.id}:${uuid}`),
        text: BotWrapUp.buildWrapUpPrompt({ mode, reason, nowIso: yield* nowIso }),
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, botId) =>
      withKeyedLock(wrapUpLocks, botId, effect).pipe(
        Effect.catch((cause) => Effect.logWarning("bot wrap-up request skipped", { botId, cause })),
      ),
  );

  const wrapUp: BotCollabService["Service"]["wrapUp"] = Effect.fn("BotCollabService.wrapUp")(
    function* (input) {
      const bot = yield* store.getBotByHomeThread(input.callerThreadId);
      if (!bot || bot.deletedAt !== null) {
        return yield* makeBotCollabError("unauthorized", "Only a Bot conversation can wrap up.");
      }
      return yield* withKeyedLock(
        wrapUpLocks,
        bot.id,
        Effect.gen(function* () {
          const requestId = yield* store.getPendingWrapUp(bot.id);
          const result = yield* BotWrapUp.runWrapUp(wrapUpDeps, {
            botId: bot.id,
            mode: input.mode,
            memorySaved: input.memorySaved,
            repos: input.repos,
            cards: input.cards,
            next: input.next,
            trigger: "tool",
          });
          if (result.ok) {
            if (result.fold !== null) yield* schedulePendingRebuild(bot, result.fold);
            if (requestId !== null) yield* store.finishPendingWrapUp({ botId: bot.id, requestId });
            wrapUpRequestedAtByBotId.delete(bot.id);
          }
          return {
            ok: result.ok,
            steps: result.steps,
            willFold: result.fold !== null,
            message: result.message,
          };
        }),
      );
    },
  );

  /** Drop legacy patrol-created "Handoff mismatch" items that have no worker behind them. */
  const cleanupOrphanHandoffMismatchItems = Effect.fn(
    "BotCollabService.cleanupOrphanHandoffMismatchItems",
  )(function* (bot: BotRecord) {
    const items = yield* store.listItemsByBot(bot.id);
    const now = yield* nowIso;
    let cleaned = 0;
    for (const item of items) {
      if (
        item.state === "done" ||
        item.state === "dropped" ||
        item.origin !== "patrol" ||
        !item.title.startsWith("Handoff mismatch") ||
        itemWorkerTaskIds(item).length > 0
      ) {
        continue;
      }
      const updated = yield* store.updateItem({
        itemId: item.id,
        state: "dropped",
        closeNote: "Closed automatically: handoff drift is now checked in patrol checkup.",
        bumpMovedAt: true,
        now,
      });
      if (updated) cleaned += 1;
    }
    return cleaned;
  });

  /** Patrol re-check: the last handoff, the Items and the repositories must agree. */
  const checkLastHandoff = Effect.fn("BotCollabService.checkLastHandoff")(function* (
    bot: BotRecord,
  ): Effect.fn.Return<ReadonlyArray<string>> {
    const record = yield* latestWrapUp(bot.id, "completed");
    const payload = record ? readWrapUpPayload(record) : null;
    if (!record || !payload) return [];
    const items = yield* store.listItemsByBot(bot.id);
    const problems: Array<string> = [];
    for (const itemId of payload.openItemIds) {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) problems.push(`Item ${itemId} from the handoff is gone`);
      else if ((item.state === "done" || item.state === "dropped") && !item.closeNote)
        problems.push(`#${item.number} closed after the handoff without a conclusion`);
    }
    for (const item of items) {
      if (item.state === "done" || item.state === "dropped") continue;
      if (
        Date.parse(item.createdAt) < Date.parse(record.createdAt) &&
        !payload.openItemIds.includes(item.id)
      )
        problems.push(`#${item.number} was open but is missing from the handoff`);
    }
    for (const [root, head] of Object.entries(payload.heads)) {
      // Check the ref the handoff recorded; HEAD may be another branch by now.
      const ref = payload.headRefs?.[root];
      if (ref === undefined) continue;
      const onLine = yield* gitIsAncestor(root, head, ref);
      if (onLine === false)
        problems.push(`${root} ${ref} no longer contains handoff commit ${head.slice(0, 10)}`);
      else if (onLine === null)
        problems.push(`${root}: could not check handoff commit ${head.slice(0, 10)} on ${ref}`);
    }
    return problems.map((problem) => `Handoff mismatch: ${problem}`);
  });

  const triggerDeterministicWrapUp: BotCollabService["Service"]["triggerDeterministicWrapUp"] =
    Effect.fn("BotCollabService.triggerDeterministicWrapUp")(function* (input) {
      const bot = yield* store.getBot(input.botId);
      if (!bot || bot.deletedAt !== null) {
        return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
      }
      if (yield* hasActiveWork(bot)) {
        return {
          status: "busy" as const,
          detail: "Bot currently has active work in progress.",
          recordId: null,
        };
      }
      const existingReady = yield* store.getReadyWrapUpForThread(bot.homeThreadId);
      if (existingReady !== null) {
        return {
          status: "already_ready" as const,
          detail: "A wrap-up is already ready for the next turn.",
          recordId: existingReady.id,
        };
      }
      const requestId = yield* store.requestPendingWrapUp(bot.id);
      if (requestId === null) {
        const recheckedReady = yield* store.getReadyWrapUpForThread(bot.homeThreadId);
        if (recheckedReady !== null) {
          return {
            status: "already_ready" as const,
            detail: "A wrap-up is already ready for the next turn.",
            recordId: recheckedReady.id,
          };
        }
        return {
          status: "busy" as const,
          detail: "Another wrap-up check is already in progress.",
          recordId: null,
        };
      }
      const outcome = yield* withKeyedLock(
        wrapUpLocks,
        bot.id,
        autoFoldUnlocked(bot, requestId, "idle"),
      );
      if (outcome === "folded") {
        const ready = yield* store.getReadyWrapUpForThread(bot.homeThreadId);
        return {
          status: "triggered" as const,
          detail: "Deterministic wrap-up is ready for the next turn.",
          recordId: ready?.id ?? null,
        };
      }
      return {
        status: "nothing_to_wrap" as const,
        detail: "Not enough completed conversation to wrap up yet.",
        recordId: null,
      };
    });

  return {
    lastWrapUpSkipByBotId,
    readWrapUpPayload,
    readContextUsage,
    settleWrapUpRecord,
    dispatchPendingRebuild,
    settleRebuildRun,
    pendingDispatchStartByBotId,
    maybeRunPendingWrapUp,
    maybeRunPendingWrapUpByThread,
    maybeRequestWrapUp,
    wrapUp,
    cleanupOrphanHandoffMismatchItems,
    checkLastHandoff,
    triggerDeterministicWrapUp,
  };
};
