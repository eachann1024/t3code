import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BotVault from "./BotVault.ts";
import type { BotItemRecord, BotRecord, BotTaskRecord } from "./types.ts";
import { clipText, type makeBotCollabContext } from "./BotCollabServiceShared.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";

export const makeBotActivity = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
    readonly projects: ProjectService.ProjectService["Service"];
  } & Pick<ReturnType<typeof makeBotCollabContext>, "store" | "nowIso" | "newId"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot">,
) => {
  const { store, threadManagement, nowIso, newId, publishSnapshot, projects } = deps;

  const resolveOwningBotForThread = Effect.fn("BotCollabService.resolveOwningBotForThread")(
    function* (threadId: string) {
      const directBot = yield* store.getBotByHomeThread(threadId);
      if (directBot && directBot.deletedAt === null) {
        return { bot: directBot, workerTask: null as BotTaskRecord | null, isSubagent: false };
      }
      const task = yield* store.getTaskByWorkerThread(threadId);
      if (task) {
        const run = yield* store.getRun(task.runId);
        if (run) {
          const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
          if (coordBot && coordBot.deletedAt === null) {
            return { bot: coordBot, workerTask: task, isSubagent: false };
          }
        }
      }
      // Walk subagent lineage up to 5 hops to catch delegate_task / spawn subagents owned by Bots.
      // A fork or side chat is the owner's own conversation: it never inherits the Bot's access.
      let cursorThreadId = threadId;
      for (let hop = 0; hop < 5; hop++) {
        const shell = yield* threadManagement
          .getThreadShell(ThreadId.make(cursorThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (shell?.lineage?.relationshipToParent !== "subagent") break;
        const parentId = shell.lineage.parentThreadId ?? null;
        if (!parentId) break;
        const parentBot = yield* store.getBotByHomeThread(parentId);
        if (parentBot && parentBot.deletedAt === null) {
          return {
            bot: parentBot,
            workerTask: null as BotTaskRecord | null,
            isSubagent: true,
          };
        }
        const parentTask = yield* store.getTaskByWorkerThread(parentId);
        if (parentTask) {
          const run = yield* store.getRun(parentTask.runId);
          if (run) {
            const coordBot = yield* store.getBotByHomeThread(run.coordinatorThreadId);
            if (coordBot && coordBot.deletedAt === null) {
              return { bot: coordBot, workerTask: parentTask, isSubagent: true };
            }
          }
        }
        cursorThreadId = parentId;
      }
      return null;
    },
  );

  const recordVaultSecretUsage = Effect.fn("BotCollabService.recordVaultSecretUsage")(function* (
    bot: BotRecord,
    secretName: string,
    relatedTask: BotTaskRecord | null,
  ) {
    const safeName = BotVault.looksLikeSecretText(secretName)
      ? "secret"
      : secretName.trim() || "secret";
    const homeShell = yield* threadManagement
      .getThreadShell(ThreadId.make(bot.homeThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    const now = yield* nowIso;
    const id = yield* newId("bottl");
    yield* store.insertTimelineRecord({
      id,
      botId: bot.id,
      threadId: bot.homeThreadId,
      kind: "vault_secret",
      anchorRunId: homeShell?.activeRunId ?? null,
      anchorMessageId: null,
      title: relatedTask ? `${relatedTask.title}` : bot.name,
      detail: `Used saved vault secret "${safeName}"`,
      secondaryDetail: null,
      status: "used",
      noActionNeeded: true,
      relatedTaskId: relatedTask?.id ?? null,
      relatedPeerBotId: null,
      relatedPeerRequestId: null,
      relatedBatchId: null,
      lookedAt: null,
      found: null,
      createdAt: now,
      updatedAt: now,
    });
    yield* publishSnapshot;
  });

  const drainVaultLogPass = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const entries = yield* Effect.promise(() => BotVault.drainUsageLog(nowMs));
    if (entries.length === 0) return;
    const activeTasks = yield* store.listActiveTasks();
    const allBots = yield* store.listBots();
    if (allBots.length === 0) return;
    const projectRootByBotId = new Map<string, string>();
    for (const bot of allBots) {
      const pOpt = yield* projects
        .getById(ProjectId.make(bot.projectId))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(pOpt)) {
        projectRootByBotId.set(bot.id, pOpt.value.workspaceRoot);
      }
    }
    for (const entry of entries) {
      let matchedBot: BotRecord | null = null;
      let matchedTask: BotTaskRecord | null = null;
      if (entry.pwd) {
        for (const task of activeTasks) {
          const matchPath = task.worktreePath ?? task.repoPath;
          if (matchPath && entry.pwd.startsWith(matchPath)) {
            const run = yield* store.getRun(task.runId);
            const coordBot = run ? yield* store.getBotByHomeThread(run.coordinatorThreadId) : null;
            if (coordBot) {
              matchedBot = coordBot;
              matchedTask = task;
              break;
            }
          }
        }
        if (!matchedBot) {
          for (const bot of allBots) {
            if (bot.homeDir && entry.pwd.startsWith(bot.homeDir)) {
              matchedBot = bot;
              break;
            }
            const root = projectRootByBotId.get(bot.id);
            if (root && entry.pwd.startsWith(root)) {
              matchedBot = bot;
              // Prefer an unpaused bot with active work if multiple bots share project.
              const shell = yield* threadManagement
                .getThreadShell(ThreadId.make(bot.homeThreadId))
                .pipe(Effect.orElseSucceed(() => null));
              if (shell?.activeRunId !== null) break;
            }
          }
        }
      }
      if (!matchedBot && allBots.length === 1) {
        matchedBot = allBots[0]!;
      }
      if (matchedBot) {
        yield* recordVaultSecretUsage(matchedBot, entry.secretName, matchedTask);
      }
    }
  }).pipe(Effect.ignoreCause({ log: true }));

  /**
   * An event the owner already sees on screen and the Bot need not act on: one line kept for the
   * Bot's next turn instead of a wake, plus an optional notice row in its conversation. A repeated
   * key records nothing and returns false.
   */
  const recordQuiet = Effect.fn("BotCollabService.recordQuiet")(function* (input: {
    readonly threadId: string;
    readonly dedupeKey: string;
    readonly line: string;
    readonly notice?:
      | {
          readonly title: string;
          readonly detail?: string | null | undefined;
          readonly status: "info" | "warn" | "failed";
          readonly taskId?: string | null | undefined;
          readonly kind?: "renamed" | undefined;
          readonly secondaryDetail?: string | null | undefined;
        }
      | undefined;
  }) {
    const now = yield* nowIso;
    const inserted = yield* store.addQuietEvent({
      id: yield* newId("botq"),
      threadId: input.threadId,
      dedupeKey: input.dedupeKey,
      text: clipText(input.line, 240),
      createdAt: now,
    });
    if (!inserted) return false;
    if (input.notice) {
      const bot = yield* store.getBotByHomeThread(input.threadId);
      if (bot && bot.deletedAt === null) {
        yield* store.insertTimelineRecord({
          id: yield* newId("bottl"),
          botId: bot.id,
          threadId: input.threadId,
          kind: input.notice.kind ?? "notice",
          anchorRunId: null,
          anchorMessageId: null,
          title: input.notice.title,
          detail: input.notice.detail ?? null,
          secondaryDetail: input.notice.secondaryDetail ?? null,
          status: input.notice.status,
          noActionNeeded: true,
          relatedTaskId: input.notice.taskId ?? null,
          relatedPeerBotId: null,
          relatedPeerRequestId: null,
          relatedBatchId: null,
          lookedAt: null,
          found: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    yield* publishSnapshot;
    return true;
  });

  /**
   * Tells the Bot that handed a job over how it ended. The lead is woken, because it is running
   * the job across Bots; a peer only reads it with its next turn, since the job stopped being its.
   */
  const reportHandoverClosed = Effect.fn("BotCollabService.reportHandoverClosed")(
    function* (item: BotItemRecord) {
      if (item.origin !== "handover" || item.sourceBotId === null) return;
      if (item.state !== "done" && item.state !== "dropped") return;
      const source = yield* store.getBot(item.sourceBotId);
      const owner = yield* store.getBot(item.botId);
      if (!source || source.deletedAt !== null || !owner) return;
      const outcome = item.state === "done" ? "finished" : "dropped";
      const result = clipText((item.conclusion ?? item.closeNote ?? "").trim(), 600);
      const closedKey = `handover-closed:${item.id}:${item.closedAt ?? item.updatedAt}`;
      if (source.role !== "lead" || source.paused) {
        yield* recordQuiet({
          threadId: source.homeThreadId,
          dedupeKey: closedKey,
          line: `${owner.name} ${outcome} the job you handed over ("${item.title}").${result ? ` ${result}` : ""}`,
        });
        return;
      }
      yield* threadManagement
        .sendToThread({
          projectId: ProjectId.make(source.projectId),
          commandId: CommandId.make(`bot:${closedKey}`),
          threadId: ThreadId.make(source.homeThreadId),
          senderThreadId: ThreadId.make(owner.homeThreadId),
          messageId: MessageId.make(`bot-msg:${closedKey}`),
          text: `[Handover ${outcome} by ${owner.name}]\nJob: ${item.title}\nItem on its plate: #${item.number} [${item.id}]\nResult: ${result || "(no note left)"}\n\nThis is the whole report. Carry on with whatever depended on it; ask ${owner.name} with \`bot_peer\` only if the result is not enough.`,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.retry({ times: 2 }));
    },
    Effect.ignoreCause({ log: true }),
  );

  return {
    resolveOwningBotForThread,
    recordVaultSecretUsage,
    drainVaultLogPass,
    recordQuiet,
    reportHandoverClosed,
  };
};
