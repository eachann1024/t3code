import {
  ProjectId,
  applyBotGlobalDefaultsPatch,
  BOT_OVERRIDE_KEYS,
  DEFAULT_BOT_GLOBAL_DEFAULTS,
  type BotGlobalDefaults,
} from "@t3tools/contracts";
import { botItemPublicStatus } from "@t3tools/shared/botItemStatus";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import { writeBotGlobalDefaults } from "./BotGlobalDefaults.ts";
import { type BotRepoSettings } from "./types.ts";
import type { BotRecord } from "./types.ts";
import {
  type BotRepoStatus,
  type BotDemandStatus,
  type BotStatusExtras,
} from "./BotCollabServiceTypes.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import { makeBotCollabError, type makeBotCollabContext } from "./BotCollabServiceShared.ts";
import { type makeBotPostMerge } from "./BotCollabServicePostMerge.ts";
import { type makeBotWrapUp } from "./BotCollabServiceWrapUp.ts";
import { type makeBotRoutines } from "./BotCollabServiceRoutines.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";

export const makeBotSettings = (
  deps: {
    readonly projects: ProjectService.ProjectService["Service"];
    readonly pathService: Path.Path;
    readonly globalDefaultsWriteLock: Semaphore.Semaphore;
    readonly fs: FileSystem.FileSystem;
    readonly serverConfig: ServerConfig.ServerConfig["Service"];
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "store" | "gitText" | "nowIso" | "readGlobalDefaults"
  > &
    Pick<ReturnType<typeof makeBotPostMerge>, "repoSettingsFor" | "maybeTriggerPostMergeForRepo"> &
    Pick<ReturnType<typeof makeBotWrapUp>, "readContextUsage" | "lastWrapUpSkipByBotId"> &
    Pick<ReturnType<typeof makeBotRoutines>, "syncTidyTask" | "syncPatrolTask"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot">,
) => {
  const {
    store,
    projects,
    gitText,
    repoSettingsFor,
    readContextUsage,
    lastWrapUpSkipByBotId,
    pathService,
    nowIso,
    maybeTriggerPostMergeForRepo,
    readGlobalDefaults,
    syncTidyTask,
    syncPatrolTask,
    publishSnapshot,
    globalDefaultsWriteLock,
    fs,
    serverConfig,
  } = deps;

  const getStatusExtrasForCaller: BotCollabService["Service"]["getStatusExtrasForCaller"] =
    Effect.fn("BotCollabService.getStatusExtrasForCaller")(function* (input) {
      const bot = yield* store.getBotByHomeThread(input.callerThreadId);
      const tasks = yield* store.listTasksByCoordinator(input.callerThreadId);
      const repoCandidates = new Set<string>();
      for (const task of tasks) {
        if (task.repoPath) repoCandidates.add(task.repoPath);
      }
      if (bot) {
        const projectOpt = yield* projects
          .getById(ProjectId.make(bot.projectId))
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(projectOpt)) {
          const root = yield* gitText(projectOpt.value.workspaceRoot, [
            "rev-parse",
            "--show-toplevel",
          ]);
          if (root) repoCandidates.add(root);
        }
      }
      const demands: Array<BotDemandStatus> = [];
      if (bot && bot.deletedAt === null) {
        const nowMs = yield* Clock.currentTimeMillis;
        const tasksById = new Map(tasks.map((task) => [task.id, task]));
        const questions = yield* store.listPendingQuestionsForCoordinator(input.callerThreadId);
        for (const item of yield* store.listItemsByBot(bot.id)) {
          const { status } = botItemPublicStatus({
            item,
            tasksById,
            questions: questions.map((question) => ({ ...question, status: "pending" })),
            nowMs,
          });
          if (status === null) continue;
          demands.push({
            itemId: item.id,
            number: item.number,
            title: item.title,
            iterations: Math.max(1, item.iterations?.length ?? 0),
            status,
          });
        }
      }
      const repos: Array<BotRepoStatus> = [];
      for (const repoPath of repoCandidates) {
        const [branch, headSha, porcelain, repoSettings] = yield* Effect.all([
          gitText(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
          gitText(repoPath, ["rev-parse", "HEAD"]),
          gitText(repoPath, ["status", "--porcelain"]),
          repoSettingsFor(repoPath),
        ]);
        const postMergeEnabled =
          repoSettings.checkCommand !== "" ||
          repoSettings.prebuildCommand !== "" ||
          repoSettings.installCommand !== "";
        repos.push({
          repoPath,
          branch,
          headSha,
          dirty: porcelain !== null && porcelain.length > 0,
          postMergeEnabled,
        });
      }
      let wrapUpDiagnostic: BotStatusExtras["wrapUpDiagnostic"] = null;
      if (bot && bot.deletedAt === null) {
        const usage = yield* readContextUsage(bot.homeThreadId);
        const skip = lastWrapUpSkipByBotId.get(bot.id) ?? null;
        wrapUpDiagnostic = {
          lastSkipReason: skip?.reason ?? null,
          lastSkipDetail: skip?.detail ?? null,
          lastSkipAt: skip?.at ?? null,
          contextPercent:
            usage?.percent !== null && usage?.percent !== undefined
              ? Math.round(usage.percent * 10) / 10
              : null,
          contextEstimated: usage?.estimated ?? false,
        };
      }
      const demandCount = demands.length;
      const acceptedShown = new Set(
        demands
          .filter((demand) => demand.status === "accepted")
          .toSorted((a, b) => b.number - a.number)
          .slice(0, 20)
          .map((demand) => demand.itemId),
      );
      const listedDemands = demands.filter(
        (demand) => demand.status !== "accepted" || acceptedShown.has(demand.itemId),
      );
      return { demandCount, demands: listedDemands, repos, wrapUpDiagnostic };
    });

  const setRepoSettings: BotCollabService["Service"]["setRepoSettings"] = Effect.fn(
    "BotCollabService.setRepoSettings",
  )(function* (input) {
    const settings: BotRepoSettings = {
      repoPath: pathService.resolve(input.repoPath),
      checkCommand: input.checkCommand.trim(),
      installCommand: input.installCommand.trim(),
      prebuildCommand: input.prebuildCommand.trim(),
    };
    yield* store.setRepoSettings({ settings, now: yield* nowIso });
    yield* maybeTriggerPostMergeForRepo(settings.repoPath).pipe(Effect.ignoreCause({ log: true }));
    return settings;
  });

  /** Every project a Bot has worked in, with the commands it runs and whether they are its own. */
  const listRepoSettings: BotCollabService["Service"]["listRepoSettings"] = Effect.fn(
    "BotCollabService.listRepoSettings",
  )(function* () {
    const saved = yield* store.listRepoSettings();
    const known = new Set(saved.map((row) => row.repoPath));
    const { repoDefaults } = yield* readGlobalDefaults;
    const unset = (yield* store.listTaskRepoPaths())
      .filter((repoPath) => !known.has(repoPath))
      .map((repoPath) => ({ repoPath, ...repoDefaults, isOverride: false }));
    return [...saved.map((row) => ({ ...row, isOverride: true })), ...unset].toSorted((a, b) =>
      a.repoPath.localeCompare(b.repoPath),
    );
  });

  const resetRepoSettings: BotCollabService["Service"]["resetRepoSettings"] = Effect.fn(
    "BotCollabService.resetRepoSettings",
  )(function* (input) {
    const repoPath = pathService.resolve(input.repoPath);
    yield* store.deleteRepoSettings(repoPath);
    yield* maybeTriggerPostMergeForRepo(repoPath).pipe(Effect.ignoreCause({ log: true }));
    return { ok: true as const };
  });

  /** Reschedules the patrol and upkeep each Bot now follows, then pushes the change to clients. */
  const resyncRoutines = Effect.fn("BotCollabService.resyncRoutines")(function* (
    targets: ReadonlyArray<{
      readonly bot: BotRecord;
      readonly patrol: boolean;
      readonly tidy: boolean;
    }>,
  ) {
    for (const target of targets) {
      if (target.tidy) yield* syncTidyTask(target.bot).pipe(Effect.ignoreCause({ log: true }));
      if (target.patrol) yield* syncPatrolTask(target.bot).pipe(Effect.ignoreCause({ log: true }));
    }
    // Bumped only now, so no client keeps a snapshot with new settings and old run times.
    yield* store.bumpSnapshot;
    yield* publishSnapshot;
  });

  const saveGlobalDefaults = Effect.fn("BotCollabService.saveGlobalDefaults")(function* (
    next: (current: BotGlobalDefaults) => BotGlobalDefaults,
  ) {
    const globalDefaults = yield* globalDefaultsWriteLock.withPermits(1)(
      Effect.gen(function* () {
        const saved = next(yield* readGlobalDefaults);
        yield* writeBotGlobalDefaults(fs, pathService, serverConfig.stateDir, saved).pipe(
          Effect.mapError((cause) =>
            makeBotCollabError(
              "bot_files_failed",
              `Could not save the Bot global defaults: ${cause.message}`,
            ),
          ),
        );
        return saved;
      }),
    );
    const bots = yield* store.listBots();
    yield* resyncRoutines(
      bots.map((bot) => ({
        bot,
        patrol: !bot.overrides.includes("patrol"),
        tidy: !bot.overrides.includes("tidy"),
      })),
    );
    return { globalDefaults };
  });

  const getGlobalDefaults: BotCollabService["Service"]["getGlobalDefaults"] = Effect.fn(
    "BotCollabService.getGlobalDefaults",
  )(function* () {
    return {
      globalDefaults: yield* readGlobalDefaults,
      builtInDefaults: DEFAULT_BOT_GLOBAL_DEFAULTS,
    };
  });

  const updateGlobalDefaults: BotCollabService["Service"]["updateGlobalDefaults"] = Effect.fn(
    "BotCollabService.updateGlobalDefaults",
  )(function* (input) {
    return yield* saveGlobalDefaults((current) =>
      applyBotGlobalDefaultsPatch(current, input.patch),
    );
  });

  const resetGlobalDefaults: BotCollabService["Service"]["resetGlobalDefaults"] = Effect.fn(
    "BotCollabService.resetGlobalDefaults",
  )(function* () {
    // Repository commands are edited in their own section, so this reset leaves them alone.
    return yield* saveGlobalDefaults((current) => ({
      ...DEFAULT_BOT_GLOBAL_DEFAULTS,
      repoDefaults: current.repoDefaults,
    }));
  });

  const resetBotOverrides: BotCollabService["Service"]["resetBotOverrides"] = Effect.fn(
    "BotCollabService.resetBotOverrides",
  )(function* (input) {
    if ((input.botId === undefined) !== (input.all === true)) {
      return yield* makeBotCollabError(
        "invalid_request",
        "Send either `botId` for one Bot or `all: true` for every Bot.",
      );
    }
    const bots = yield* store.listBots();
    const selected =
      input.botId === undefined ? bots : bots.filter((bot) => bot.id === input.botId);
    if (input.botId !== undefined && selected.length === 0) {
      return yield* makeBotCollabError("bot_not_found", `Bot ${input.botId} was not found.`);
    }
    const targets: Array<{ bot: BotRecord; patrol: boolean; tidy: boolean }> = [];
    for (const bot of selected) {
      const removed = yield* store.removeBotOverrides({
        botId: bot.id,
        keys: input.fields ?? BOT_OVERRIDE_KEYS,
        updatedAt: yield* nowIso,
      });
      if (removed.length === 0) continue;
      targets.push({ bot, patrol: removed.includes("patrol"), tidy: removed.includes("tidy") });
    }
    if (targets.length > 0) yield* resyncRoutines(targets);
    const reset = new Set(targets.map((target) => target.bot.id));
    const updated = (yield* store.listBots()).filter((bot) => reset.has(bot.id));
    return { ok: true as const, count: updated.length, bots: updated };
  });

  return {
    getStatusExtrasForCaller,
    setRepoSettings,
    listRepoSettings,
    resetRepoSettings,
    getGlobalDefaults,
    updateGlobalDefaults,
    resetGlobalDefaults,
    resetBotOverrides,
  };
};
