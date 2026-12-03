import {
  ThreadId,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import { readBotGlobalDefaults, resolveEffectiveBot } from "./BotGlobalDefaults.ts";
import * as BotHome from "./BotHome.ts";
import { prepareBotWakes } from "./BotWakeQueue.ts";
import * as BotRepoWorkspace from "./BotRepoWorkspace.ts";
import type { BotItemRecord, BotRecord, BotTaskRecord, BotTaskStatus } from "./types.ts";
import { BotCollabError } from "./BotCollabServiceTypes.ts";

export const decodeTrimmedNonEmptyString = Schema.decodeEffect(TrimmedNonEmptyString);

// A Bot never waits for its owner, so its conversation and upkeep always run with full access.
export const BOT_RUNTIME_MODE: RuntimeMode = "full-access";

export function isPatrolWorkerTask(task: { readonly title: string }): boolean {
  return task.title.startsWith(BotHome.PATROL_WORKER_TITLE_PREFIX);
}

export function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function isRepoWriteTask(task: BotTaskRecord): boolean {
  return task.repoPath !== null && !BotRepoWorkspace.isReadOnlyTaskKind(task.kind);
}

export function makeBotCollabError(code: string, detail: string) {
  return new BotCollabError({ code, detail });
}

export function makeShortId(uuid: string, prefix: string): string {
  return `${prefix}_${uuid.replaceAll("-", "").slice(0, 16)}`;
}

export interface PendingUpkeepRun {
  readonly botId: string;
  /** The home timeline row that stands for this run, when it could be written. */
  readonly timelineId: string | null;
  readonly startedAt: string;
  readonly today: string;
  readonly ownerTexts: ReadonlyArray<string>;
}

export const nativeQuestionTimelineId = (requestId: string) => `bottl:native:${requestId}`;

export interface PendingNativeQuestion {
  readonly botId: string;
  readonly homeThreadId: string;
  readonly workerThreadId: string;
  readonly workerLabel: string;
  readonly relatedTaskId: string | null;
  readonly timelineId: string;
  readonly questionIds: ReadonlyArray<string>;
}

export const itemWorkerTaskIds = (item: BotItemRecord): ReadonlyArray<string> =>
  item.workerTaskIds && item.workerTaskIds.length > 0
    ? item.workerTaskIds
    : item.workerTaskId
      ? [item.workerTaskId]
      : [];

export const isRunningTaskStatus = (status: BotTaskStatus): boolean =>
  status === "running" || status === "waiting_reply" || status === "stuck";

export const OPEN_ITEM_STATES = new Set<BotItemRecord["state"]>([
  "in_progress",
  "waiting",
  "stale",
]);

export type KeyedLock = { readonly semaphore: Semaphore.Semaphore; users: number };

export const withKeyedLock = <A, E, R>(
  locks: Map<string, KeyedLock>,
  key: string,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lock = locks.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
      lock.users++;
      locks.set(key, lock);
      return lock;
    }),
    (lock) => lock.semaphore.withPermits(1)(effect),
    (lock) =>
      Effect.sync(() => {
        if (--lock.users === 0) locks.delete(key);
      }),
  );

export const repoLockKey = (task: BotTaskRecord) => BotRepoWorkspace.repoIdentity(task) ?? task.id;

export const fileFailure = (action: string) => (cause: unknown) =>
  makeBotCollabError(
    "bot_files_failed",
    `Could not ${action} the Bot's files: ${cause instanceof Error ? cause.message : String(cause)}`,
  );

export const readThreadRecords = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map((value) => ({ _tag: "present" as const, value })),
    Effect.orElseSucceed(() => ({ _tag: "unread" as const })),
  );

export const ACTIVE_TASK_STATUSES = new Set<BotTaskRecord["status"]>([
  "queued",
  "running",
  "waiting_reply",
  "waiting_gate",
  "stuck",
]);

export const makeBotCollabContext = (deps: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly serverConfig: ServerConfig.ServerConfig["Service"];
  readonly rawStore: BotCollabStore.BotCollabStore["Service"];
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly environmentId: EnvironmentId | null;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly gitDriver: GitVcsDriver.GitVcsDriver["Service"];
  readonly botPaths: ReturnType<typeof BotHome.botPaths>;
}) => {
  const {
    fs,
    pathService,
    serverConfig,
    rawStore,
    threadManagement,
    environmentId,
    random,
    gitDriver,
    botPaths,
  } = deps;

  const readGlobalDefaults = readBotGlobalDefaults(fs, pathService, serverConfig.stateDir);
  const effectiveBots = (bots: ReadonlyArray<BotRecord>) =>
    readGlobalDefaults.pipe(
      Effect.map((defaults) => bots.map((bot) => resolveEffectiveBot(bot, defaults))),
    );
  const effectiveStoredBot = (bot: BotRecord) =>
    readGlobalDefaults.pipe(Effect.map((defaults) => resolveEffectiveBot(bot, defaults)));
  const effectiveBot = (bot: BotRecord | null) =>
    bot === null ? Effect.succeed(null) : effectiveStoredBot(bot);
  // Every Bot read here sees the settings it runs with; `rawStore` holds only the Bot's own.
  // Untraced: the store operation underneath already has the span.
  const store = BotCollabStore.BotCollabStore.of({
    ...rawStore,
    getBot: Effect.fnUntraced(function* (botId: string) {
      return yield* effectiveBot(yield* rawStore.getBot(botId));
    }),
    getBotByHomeThread: Effect.fnUntraced(function* (threadId: string) {
      return yield* effectiveBot(yield* rawStore.getBotByHomeThread(threadId));
    }),
    listBots: Effect.fnUntraced(function* () {
      return yield* effectiveBots(yield* rawStore.listBots());
    }),
    insertBot: Effect.fnUntraced(function* (bot: BotRecord) {
      return yield* effectiveStoredBot(yield* rawStore.insertBot(bot));
    }),
    updateBot: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["updateBot"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.updateBot(input));
    }),
    recordTidyRunCompletion: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["recordTidyRunCompletion"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.recordTidyRunCompletion(input));
    }),
    recordPatrolRunCompletion: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["recordPatrolRunCompletion"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.recordPatrolRunCompletion(input));
    }),
    setRoutineTaskId: Effect.fnUntraced(function* (
      input: Parameters<BotCollabStore.BotCollabStore["Service"]["setRoutineTaskId"]>[0],
    ) {
      return yield* effectiveBot(yield* rawStore.setRoutineTaskId(input));
    }),
    getSnapshot: Effect.fnUntraced(function* (
      filter?: Parameters<BotCollabStore.BotCollabStore["Service"]["getSnapshot"]>[0],
    ) {
      const snapshot = yield* rawStore.getSnapshot(filter);
      return { ...snapshot, bots: yield* effectiveBots(snapshot.bots) };
    }),
  });

  const prepareWakes = prepareBotWakes(store, threadManagement);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const workerThreadLink = (threadId: string | null, label: string) =>
    threadId === null
      ? "(no worker thread)"
      : environmentId === null
        ? threadId
        : formatThreadLink({ environmentId, threadId: ThreadId.make(threadId) }, label);
  const todayYmd = Effect.map(DateTime.now, (dt) => DateTime.formatIsoDateUtc(dt));
  const newId = (prefix: string) =>
    random.uuidV4().pipe(Effect.map((uuid) => makeShortId(uuid, prefix)));

  const isBotPausedForThread = Effect.fn("BotCollabService.isBotPausedForThread")(function* (
    threadId: string,
  ) {
    const bot = yield* store.getBotByHomeThread(threadId);
    return bot !== null && bot.deletedAt === null && bot.paused;
  });

  const hasUnfinishedWork = Effect.fn("BotCollabService.hasUnfinishedWork")(function* (
    threadId: string,
  ) {
    const run = yield* store.getActiveRunByCoordinator(threadId);
    if (!run) return false;
    const tasks = yield* store.listTasksByRun(run.id);
    return tasks.some((task) => task.status !== "completed" && task.status !== "failed");
  });

  /**
   * A successful read of a missing or deleted thread is absent. A failed read is unread.
   * `getThreadShell` returns null when the row is gone; it fails with `OrchestratorProjectionError`
   * when the read itself fails. `getThreadRecords` fails for both, so callers use it only after a
   * present shell and treat a failure as unread.
   */
  const readThreadShell = (threadId: string) =>
    threadManagement.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.map((shell) =>
        shell === null ? ({ _tag: "absent" } as const) : { _tag: "present" as const, shell },
      ),
      Effect.orElseSucceed(() => ({ _tag: "unread" }) as const),
    );

  const gitText = (cwd: string, args: ReadonlyArray<string>) =>
    gitDriver
      .execute({
        operation: "BotCollab.wrapUp",
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );

  /** `true`/`false` from `merge-base --is-ancestor`; `null` when git could not answer. */
  const gitIsAncestor = (cwd: string, commit: string, ref: string) =>
    gitDriver
      .execute({
        operation: "BotCollab.wrapUp",
        cwd,
        args: ["merge-base", "--is-ancestor", commit, ref],
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? true : result.exitCode === 1 ? false : null,
        ),
        Effect.orElseSucceed(() => null),
      );

  /** Gives a Bot from before home folders its folder, and seeds files that are missing. */
  const ensureHome = Effect.fn("BotCollabService.ensureHome")(function* (bot: BotRecord) {
    const homeDir = bot.homeDir || BotHome.botHomeDir(botPaths, bot.id);
    yield* Effect.tryPromise({
      try: () => BotHome.ensureBotHome(homeDir, bot),
      catch: fileFailure("create"),
    });
    if (homeDir === bot.homeDir) return bot;
    const stored = yield* store.updateBot({ botId: bot.id, homeDir, updatedAt: bot.updatedAt });
    return stored ?? { ...bot, homeDir };
  });

  const requireBot = Effect.fn("BotCollabService.requireBot")(function* (botId: string) {
    const bot = yield* store.getBot(botId);
    if (!bot) return yield* makeBotCollabError("bot_not_found", `Bot ${botId} was not found.`);
    return bot;
  });

  return {
    readGlobalDefaults,
    store,
    prepareWakes,
    nowIso,
    workerThreadLink,
    todayYmd,
    newId,
    isBotPausedForThread,
    hasUnfinishedWork,
    readThreadShell,
    gitText,
    gitIsAncestor,
    ensureHome,
    requireBot,
  };
};
