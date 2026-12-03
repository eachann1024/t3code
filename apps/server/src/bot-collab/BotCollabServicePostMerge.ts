import { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotVault from "./BotVault.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";
import type { BotGateRecord, BotRunRecord, BotTaskRecord } from "./types.ts";
import {
  clipText,
  isRepoWriteTask,
  itemWorkerTaskIds,
  OPEN_ITEM_STATES,
  withKeyedLock,
  type KeyedLock,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotOutbox } from "./BotCollabServiceOutbox.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";

export const makeBotPostMerge = (
  deps: {
    readonly serviceScope: Scope.Scope;
    readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
    readonly workerAdmission: Semaphore.Semaphore;
    readonly ownsRepoCommandGroup: boolean;
    readonly dispatch: BotCollabService["Service"]["dispatch"];
    readonly maybeRunPendingWrapUpByThread: (coordinatorThreadId: string) => Effect.Effect<void>;
    readonly scheduleReadyTasks: (runId: string) => Effect.Effect<void>;
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "store" | "readGlobalDefaults" | "nowIso" | "newId" | "gitText" | "isBotPausedForThread"
  > &
    Pick<ReturnType<typeof makeBotActivity>, "recordQuiet"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotOutbox>, "makeOutboxInput" | "flushOutbox">,
) => {
  const {
    store,
    readGlobalDefaults,
    nowIso,
    newId,
    dispatch,
    recordQuiet,
    publishSnapshot,
    serviceScope,
    gitText,
    gitDriver,
    makeOutboxInput,
    flushOutbox,
    maybeRunPendingWrapUpByThread,
    isBotPausedForThread,
    workerAdmission,
    ownsRepoCommandGroup,
    scheduleReadyTasks,
  } = deps;

  const postMergeRunningThreadByRepo = new Map<string, string>();
  const postMergeTriggerLocks = new Map<string, KeyedLock>();
  interface PostMergeProgress {
    readonly attemptId: string;
    readonly run: BotRunRecord;
    readonly targetBranch: string;
    readonly taskIds: ReadonlyArray<string>;
    readonly latestSha: string;
    step: string;
  }
  const postMergeProgressByRepo = new Map<string, PostMergeProgress>();
  const postMergeStartedHere = new Map<string, string>();
  // The commit each repository's post-merge checks last passed on: the next run checks only what
  // merged since, instead of every unpushed commit again.
  const lastCheckedShaByRepo = new Map<string, string>();

  const repoSettingsFor = Effect.fn("BotCollabService.repoSettingsFor")(function* (
    repoPath: string,
  ) {
    const own = yield* store.getRepoSettings(repoPath);
    return own ?? { repoPath, ...(yield* readGlobalDefaults).repoDefaults };
  });

  const hasCjk = (...texts: ReadonlyArray<string | null | undefined>) =>
    texts.some((text) => text !== null && text !== undefined && /[\u3400-\u9fff]/.test(text));

  /**
   * A check or install that failed after a merge gets one fix task on the same Item, with the
   * failing step's log, at the default worker model. Once per batch; a failure of that fix is the
   * Bot's. True when the fix was dispatched.
   */
  const autoFixPostMerge = Effect.fn("BotCollabService.autoFixPostMerge")(function* (input: {
    readonly run: BotRunRecord;
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly taskIds: ReadonlyArray<string>;
    readonly step: string;
    readonly log: string;
  }) {
    const { run } = input;
    const bot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
    if (!bot || bot.deletedAt !== null || bot.paused) return false;
    for (const id of input.taskIds) {
      if (yield* store.hasQuietEvent(`post-merge-fix-task:${id}`)) return false;
    }
    const merged: Array<BotTaskRecord> = [];
    for (const id of input.taskIds) {
      const task = yield* store.getTask(id);
      if (task) merged.push(task);
    }
    const batchKey = `post-merge-autofix:${[...input.taskIds].toSorted().join(",")}`;
    const now = yield* nowIso;
    const claimed = yield* store.addQuietEvent({
      id: yield* newId("botq"),
      threadId: run.coordinatorThreadId,
      dedupeKey: batchKey,
      text: "",
      createdAt: now,
    });
    if (!claimed) return false;

    const mergedIds = new Set(input.taskIds);
    const item = (yield* store.listItemsByBot(bot.id))
      .filter((entry) => itemWorkerTaskIds(entry).some((id) => mergedIds.has(id)))
      .toSorted((a, b) => b.number - a.number)[0];
    if (item && !OPEN_ITEM_STATES.has(item.state)) {
      yield* store.updateItem({
        itemId: item.id,
        state: "in_progress",
        waitingReason: null,
        bumpMovedAt: true,
        now,
      });
    }
    const titles = merged.map((task) => `- ${task.title}`).join("\n");
    const dispatched = yield* dispatch({
      coordinatorThreadId: ThreadId.make(run.coordinatorThreadId),
      runId: run.id,
      tasks: [
        {
          title: `Fix ${input.step} on ${input.targetBranch} after merge`,
          spec: [
            `After these tasks were merged into \`${input.targetBranch}\` of ${input.repoPath}, the post-merge step \`${input.step}\` failed:`,
            titles || "(merged tasks unknown)",
            ``,
            `Last output of the failing step:`,
            "```",
            input.log.trim() || "(no output)",
            "```",
            ``,
            `Find the cause and fix it so that step passes again. Keep the change small and do not undo the merged work. Put what you did in plain words in the \`bot_worker_done\` summary.`,
          ].join("\n"),
          repo: input.repoPath,
          ...(item ? { itemId: item.id, autoClose: true } : {}),
        },
      ],
    }).pipe(Effect.exit);
    if (dispatched._tag !== "Success") return false;
    const fixTask = dispatched.value.tasks.at(-1);
    if (fixTask) {
      yield* store.addQuietEvent({
        id: yield* newId("botq"),
        threadId: run.coordinatorThreadId,
        dedupeKey: `post-merge-fix-task:${fixTask.id}`,
        text: "",
        createdAt: now,
      });
    }
    const zh = hasCjk(...merged.map((task) => task.title));
    yield* recordQuiet({
      threadId: run.coordinatorThreadId,
      dedupeKey: `post-merge-autofix-note:${batchKey}`,
      line: `Post-merge ${input.step} failed on ${input.targetBranch}; T3 dispatched fix task ${fixTask?.id ?? "?"}${item ? ` on Item #${item.number}` : ""}.`,
      notice: {
        title: zh
          ? `合入后检查没过（${input.step}），已自动派工人修复`
          : `Post-merge ${input.step} failed; a worker was dispatched to fix it`,
        detail: clipText(input.log, 400),
        status: "failed",
        taskId: fixTask?.id ?? null,
      },
    });
    return true;
  });

  /** A failed check or install nobody is fixing shows on its Item, the only place the owner looks. */
  const markPostMergeFailed = Effect.fn("BotCollabService.markPostMergeFailed")(
    function* (input: {
      readonly coordinatorThreadId: string;
      readonly taskIds: ReadonlyArray<string>;
      readonly step: string;
      readonly zh: boolean;
    }) {
      const bot = yield* store.getBotByHomeThread(input.coordinatorThreadId);
      if (!bot || bot.deletedAt !== null) return;
      const merged = new Set(input.taskIds);
      const item = (yield* store.listItemsByBot(bot.id))
        .filter((entry) => itemWorkerTaskIds(entry).some((id) => merged.has(id)))
        .toSorted((a, b) => b.number - a.number)[0];
      if (!item || item.state === "dropped") return;
      yield* store.updateItem({
        itemId: item.id,
        state: "waiting",
        waitingReason: input.zh
          ? `代码已合入，但合入后的 ${input.step} 没过，自动修复也没成。`
          : `The code is merged, but the ${input.step} after the merge failed and the automatic fix did not help.`,
        bumpMovedAt: true,
        now: yield* nowIso,
      });
      yield* publishSnapshot;
    },
    Effect.ignoreCause({ log: true }),
  );

  const runPostMergeForRepo = Effect.fn("BotCollabService.runPostMergeForRepo")(
    function* (repoPath: string) {
      const progress = postMergeProgressByRepo.get(repoPath);
      if (!progress) return;
      const taskIds = progress.taskIds;
      const attemptId = progress.attemptId;
      const commands: Array<{
        readonly pid: number;
        readonly command: string;
        readonly startedAtMs: number;
      }> = [];
      const commandLock = Semaphore.makeUnsafe(1);
      const writeLive = Effect.fn("BotCollabService.writePostMergeLive")(function* () {
        yield* store.updatePostMergeLive({
          attemptId,
          step: progress.step,
          commands: [...commands],
          now: yield* nowIso,
        });
      });
      const setStep = Effect.fn("BotCollabService.setPostMergeStep")(function* (step: string) {
        progress.step = step;
        yield* commandLock.withPermits(1)(writeLive());
      });
      const runTracked = Effect.fn("BotCollabService.runTrackedPostMergeCommand")(function* (
        cwd: string,
        command: string,
        args: ReadonlyArray<string>,
        timeoutMs: number,
      ) {
        const startedAtMs = yield* Clock.currentTimeMillis;
        return yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            BotVault.startRepoCommand(cwd, command, args, timeoutMs, ownsRepoCommandGroup),
          ),
          (handle) =>
            Effect.gen(function* () {
              const { pid } = handle;
              if (pid === null) return yield* Effect.promise(() => handle.result);
              yield* commandLock.withPermits(1)(
                Effect.gen(function* () {
                  commands.push({ pid, command: [command, ...args].join(" "), startedAtMs });
                  yield* writeLive();
                }),
              );
              const result = yield* Effect.promise(() => handle.result);
              yield* commandLock.withPermits(1)(
                Effect.gen(function* () {
                  const index = commands.findIndex((entry) => entry.pid === pid);
                  if (index >= 0) commands.splice(index, 1);
                  yield* writeLive();
                }),
              );
              return result;
            }),
          (handle) => Effect.sync(handle.cancel),
        );
      });
      const settings = yield* repoSettingsFor(repoPath);
      const redact = yield* Effect.promise(() => BotVault.secretRedactor());
      const checkedOut = yield* gitText(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      const expectedHead = yield* gitText(repoPath, ["rev-parse", "--verify", "HEAD"]);
      const readableTarget =
        checkedOut === progress.targetBranch &&
        expectedHead !== null &&
        (yield* BotRepoWorkspace.isAncestor(
          gitDriver,
          repoPath,
          progress.latestSha,
          expectedHead,
        )) === true;
      if (!readableTarget) {
        const wake = yield* makeOutboxInput({
          dedupeKey: `post-merge-checkout:${attemptId}`,
          kind: "coordinator_wake",
          runId: progress.run.id,
          projectId: progress.run.projectId,
          targetThreadId: progress.run.coordinatorThreadId,
          taskId: taskIds[0] ?? null,
          mode: "queue",
          createdAt: yield* nowIso,
          text: redact(
            `Post-merge checks could not start in ${repoPath}. The checkout must be readable and on ${progress.targetBranch} with merge ${progress.latestSha} present.`,
          ),
        });
        yield* store.finishPostMerge(attemptId, wake);
        yield* flushOutbox;
        return;
      }
      const runCommand = (command: string, timeoutMs: number) =>
        runTracked(repoPath, "/bin/sh", ["-c", command], timeoutMs).pipe(
          Effect.map((result) => ({ ...result, output: redact(result.output) })),
        );

      yield* setStep(
        settings.checkCommand !== ""
          ? settings.prebuildCommand !== ""
            ? "check and build"
            : "check"
          : settings.prebuildCommand !== ""
            ? "build"
            : "install",
      );
      // The build does not depend on the check, so it runs beside it; a failed build is not judged here.
      const prebuild =
        settings.prebuildCommand !== ""
          ? yield* runCommand(settings.prebuildCommand, 20 * 60_000).pipe(Effect.forkChild)
          : null;
      let checkSummary = "skipped (no check command)";
      let checkOk = true;
      let failedStep: { readonly step: string; readonly log: string } | null = null;
      if (settings.checkCommand !== "") {
        const headBeforeCheck = yield* gitText(repoPath, ["rev-parse", "HEAD"]);
        const lastChecked = lastCheckedShaByRepo.get(repoPath);
        const since =
          lastChecked !== undefined &&
          (yield* BotRepoWorkspace.isAncestor(gitDriver, repoPath, lastChecked, "HEAD")) === true
            ? lastChecked
            : "";
        const res = yield* runCommand(
          settings.checkCommand.replaceAll("{since}", since),
          15 * 60_000,
        );
        if (res.ok && headBeforeCheck !== null) lastCheckedShaByRepo.set(repoPath, headBeforeCheck);
        checkOk = res.ok;
        if (!res.ok) failedStep = { step: "check", log: res.output.slice(-3000) };
        checkSummary = res.ok
          ? "check passed"
          : `check failed (exit ${res.exitCode}): ${res.output.slice(-600)}`;
      }

      if (prebuild !== null) {
        yield* setStep("build");
        const build = yield* Fiber.join(prebuild);
        if (!build.ok && settings.installCommand === "" && failedStep === null) {
          failedStep = { step: "build", log: build.output.slice(-3000) };
          checkSummary = `build failed (exit ${build.exitCode}): ${build.output.slice(-600)}`;
        }
      }
      let installSummary = "skipped";
      let installTail = "";
      let skippedMovedCheckout = false;
      if (settings.installCommand === "") {
        installSummary = "skipped (no install command)";
      } else if (!checkOk) {
        installSummary = "skipped (check failed)";
      } else if (
        (yield* gitText(repoPath, ["rev-parse", "--verify", "HEAD"])) !== expectedHead ||
        (yield* gitText(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"])) !==
          progress.targetBranch
      ) {
        skippedMovedCheckout = true;
        installSummary = "skipped (the checkout moved during the checks)";
      } else {
        yield* setStep("install");
        const res = yield* runCommand(settings.installCommand, 20 * 60_000);
        const lastLines = res.output.split("\n").filter(Boolean).slice(-4).join(" | ");
        installTail = res.ok ? clipText(lastLines, 240) : "";
        installSummary = res.ok
          ? lastLines || "install completed"
          : `install failed (exit ${res.exitCode}): ${res.output.slice(-600)}`;
        if (!res.ok) failedStep = { step: "install", log: res.output.slice(-3000) };
      }

      const headSha = yield* gitText(repoPath, ["rev-parse", "HEAD"]);
      const shaLine = `Main SHA: ${headSha?.slice(0, 10) ?? "(unknown)"}`;

      const coordinatorIsBot =
        (yield* store.getBotByHomeThread(progress.run.coordinatorThreadId))?.deletedAt === null;
      if (coordinatorIsBot && !skippedMovedCheckout) {
        const sha = (headSha ?? progress.latestSha).slice(0, 10);
        if (failedStep === null) {
          const zh = hasCjk(progress.run.objective);
          const installed = settings.installCommand !== "";
          yield* recordQuiet({
            threadId: progress.run.coordinatorThreadId,
            dedupeKey: `post-merge:${repoPath}:${headSha ?? progress.latestSha}:${taskIds.join(",")}`,
            line: installed
              ? `Installed at ${sha}.`
              : `Post-merge checks passed at ${sha}; nothing to install.`,
            notice: {
              title: installed
                ? zh
                  ? `已安装（${sha}）`
                  : `Installed (${sha}).`
                : zh
                  ? `合入后检查通过（${sha}）`
                  : `Post-merge checks passed (${sha}).`,
              ...(installed && installTail !== "" ? { detail: installTail } : {}),
              status: "info",
              taskId: taskIds[0] ?? null,
            },
          });
          yield* store.finishPostMerge(attemptId);
          return;
        }
        const fixing = yield* autoFixPostMerge({
          run: progress.run,
          repoPath,
          targetBranch: progress.targetBranch,
          taskIds,
          step: failedStep.step,
          log: failedStep.log,
        }).pipe(Effect.orElseSucceed(() => false));
        if (fixing) {
          yield* store.finishPostMerge(attemptId);
          return;
        }
        yield* markPostMergeFailed({
          coordinatorThreadId: progress.run.coordinatorThreadId,
          taskIds,
          step: failedStep.step,
          zh: hasCjk(progress.run.objective),
        });
      }

      const wake = yield* makeOutboxInput({
        kind: "coordinator_wake",
        runId: progress.run.id,
        projectId: progress.run.projectId,
        targetThreadId: progress.run.coordinatorThreadId,
        mode: "queue",
        createdAt: yield* nowIso,
        taskId: taskIds[0] ?? null,
        text: [
          `[Bot Post-Merge Check & Install]`,
          `Repo: ${repoPath} (${progress.targetBranch})`,
          `Merged Tasks: ${taskIds.join(", ")}`,
          `Checks: ${checkSummary}`,
          `Install: ${installSummary}`,
          shaLine,
          ...(failedStep && coordinatorIsBot
            ? [
                `T3 has already tried an automatic fix for this batch, or could not start one: decide what to do.`,
              ]
            : []),
        ].join("\n"),
        dedupeKey: `post-merge:${repoPath}:${headSha ?? progress.latestSha}:${taskIds.join(",")}`,
      });
      yield* store.finishPostMerge(attemptId, wake);
      yield* flushOutbox;
    },
    (effect, repoPath) =>
      effect.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            const threadId = postMergeRunningThreadByRepo.get(repoPath);
            postMergeRunningThreadByRepo.delete(repoPath);
            postMergeProgressByRepo.delete(repoPath);
            yield* maybeTriggerPostMergeForRepo(repoPath);
            yield* scheduleRepoWritersAfterPostMerge(repoPath);
            if (threadId) yield* maybeRunPendingWrapUpByThread(threadId);
          }),
        ),
        Effect.ignoreCause({ log: true }),
      ),
  );

  const maybeTriggerPostMergeForRepo = Effect.fn("BotCollabService.maybeTriggerPostMergeForRepo")(
    function* (repoPath: string | null): Effect.fn.Return<void> {
      if (!repoPath) return;
      // Once claimed, an interrupted caller must not leave the batch reserved with nobody running it.
      const dropped = yield* withKeyedLock(
        postMergeTriggerLocks,
        repoPath,
        workerAdmission.withPermits(1)(triggerPostMergeLocked(repoPath)),
      ).pipe(Effect.uninterruptible);
      if (dropped !== null) yield* maybeRunPendingWrapUpByThread(dropped);
    },
  );

  /** Returns the thread whose batch was dropped without a check, or null. */
  const triggerPostMergeLocked = Effect.fn("BotCollabService.triggerPostMergeLocked")(function* (
    repoPath: string,
  ): Effect.fn.Return<string | null> {
    const pending = yield* store.getPostMergePending(repoPath);
    if (!pending) return null;
    const settings = yield* repoSettingsFor(repoPath);
    if (
      settings.checkCommand === "" &&
      settings.prebuildCommand === "" &&
      settings.installCommand === ""
    ) {
      yield* store.deletePostMergePending(repoPath, pending.latestSha);
      return pending.coordinatorThreadId;
    }
    if (postMergeRunningThreadByRepo.has(repoPath)) return null;
    const active = yield* store.listActiveTasks();
    if (
      active.some(
        (task) =>
          task.repoPath === repoPath &&
          (task.status === "running" || task.status === "waiting_reply" || task.status === "stuck"),
      )
    ) {
      return null;
    }
    const queuedSameRepoWriters = active.filter(
      (task) => task.repoPath === repoPath && task.status === "queued" && isRepoWriteTask(task),
    );
    if (queuedSameRepoWriters.length > 0) {
      const runStateCache = new Map<
        string,
        {
          readonly activeAndUnpaused: boolean;
          readonly taskById: ReadonlyMap<string, BotTaskRecord>;
          readonly gateById: ReadonlyMap<string, BotGateRecord>;
        }
      >();
      for (const candidate of queuedSameRepoWriters) {
        let cached = runStateCache.get(candidate.runId);
        if (cached === undefined) {
          const candidateRun = yield* store.getRun(candidate.runId);
          const activeAndUnpaused =
            candidateRun !== null &&
            candidateRun.status === "active" &&
            !(yield* isBotPausedForThread(candidateRun.coordinatorThreadId));
          const [runTasks, runGates] = activeAndUnpaused
            ? yield* Effect.all([
                store.listTasksByRun(candidate.runId),
                store.listGatesByRun(candidate.runId),
              ])
            : [[], []];
          cached = {
            activeAndUnpaused,
            taskById: new Map(runTasks.map((t) => [t.id, t])),
            gateById: new Map(runGates.map((g) => [g.id, g])),
          };
          runStateCache.set(candidate.runId, cached);
        }
        if (!cached.activeAndUnpaused) continue;
        const depsSatisfied = candidate.dependsOn.every(
          (depId) => cached.taskById.get(depId)?.status === "completed",
        );
        if (!depsSatisfied) continue;
        if (candidate.gateId) {
          const gate = cached.gateById.get(candidate.gateId);
          if (!gate || gate.status !== "approved") continue;
        }
        return null;
      }
    }
    // A row still marked running belongs to this process or to a command a restart left
    // behind. A live command must not be joined by a second check; a dead one stays until
    // sweep marks it interrupted, and that pass then starts whatever is still waiting.
    const running = (yield* store.listRunningPostMerge()).find((row) => row.repoPath === repoPath);
    if (running) return null;
    const run = yield* store.getRun(pending.runId);
    if (!run) {
      yield* store.deletePostMergePending(repoPath, pending.latestSha);
      return pending.coordinatorThreadId;
    }
    const attemptId = yield* newId("botpm");
    const startedAt = yield* nowIso;
    // Reserve this attempt before the write, so a sweep between the commit and the
    // next tick sees the row as this process's and does not mark it interrupted.
    postMergeProgressByRepo.set(repoPath, {
      attemptId,
      run,
      targetBranch: pending.targetBranch,
      taskIds: pending.taskIds,
      latestSha: pending.latestSha,
      step: "starting",
    });
    postMergeRunningThreadByRepo.set(repoPath, run.coordinatorThreadId);
    const claimedExit = yield* Effect.exit(
      store.claimPostMergePending({
        repoPath,
        attemptId,
        step: "starting",
        startedAt,
        now: startedAt,
      }),
    );
    if (claimedExit._tag !== "Success" || claimedExit.value === null) {
      if (postMergeProgressByRepo.get(repoPath)?.attemptId === attemptId) {
        postMergeProgressByRepo.delete(repoPath);
        postMergeRunningThreadByRepo.delete(repoPath);
        // Forked: scheduling re-enters this repo's trigger lock, which is held here.
        yield* scheduleRepoWritersAfterPostMerge(repoPath).pipe(Effect.forkIn(serviceScope));
      }
      return null;
    }
    const claimed = claimedExit.value;
    postMergeProgressByRepo.set(repoPath, {
      attemptId,
      run,
      targetBranch: claimed.targetBranch,
      taskIds: claimed.taskIds,
      latestSha: claimed.latestSha,
      step: "starting",
    });
    postMergeStartedHere.set(repoPath, attemptId);
    yield* runPostMergeForRepo(repoPath).pipe(Effect.interruptible, Effect.forkIn(serviceScope));
    return null;
  });

  const scheduleRepoWritersAfterPostMerge = Effect.fn(
    "BotCollabService.scheduleRepoWritersAfterPostMerge",
  )(function* (repoPath: string) {
    const runIds = new Set<string>();
    for (const task of yield* store.listActiveTasks()) {
      if (
        task.repoPath === repoPath &&
        (task.status === "queued" || task.status === "waiting_gate") &&
        isRepoWriteTask(task)
      ) {
        runIds.add(task.runId);
      }
    }
    for (const runId of runIds) {
      yield* scheduleReadyTasks(runId).pipe(Effect.ignoreCause({ log: true }));
    }
  });

  /** Re-check every repo this run touched once a task may have left the active set. */
  const triggerPostMergeForRun = Effect.fn("BotCollabService.triggerPostMergeForRun")(function* (
    runId: string,
  ) {
    const pending = yield* store.listPostMergePending();
    if (pending.length === 0) return;
    const waiting = new Set(pending.map((row) => row.repoPath));
    const seen = new Set<string>();
    for (const task of yield* store.listTasksByRun(runId)) {
      if (!task.repoPath || !waiting.has(task.repoPath) || seen.has(task.repoPath)) continue;
      seen.add(task.repoPath);
      yield* maybeTriggerPostMergeForRepo(task.repoPath);
    }
  });

  const triggerPendingPostMerges = Effect.fn("BotCollabService.triggerPendingPostMerges")(
    function* () {
      for (const row of yield* store.listPostMergePending()) {
        yield* maybeTriggerPostMergeForRepo(row.repoPath);
      }
    },
  );

  return {
    postMergeStartedHere,
    postMergeProgressByRepo,
    repoSettingsFor,
    maybeTriggerPostMergeForRepo,
    triggerPostMergeForRun,
    triggerPendingPostMerges,
  };
};
