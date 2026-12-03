import { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotCollabStore from "./BotCollabStore.ts";
import * as BotHome from "./BotHome.ts";
import { ownerStartedTurn } from "./BotTurnOrigin.ts";
import * as BotVault from "./BotVault.ts";
import type { BotMemoryKind, BotMemoryLineRecord, BotRecord } from "./types.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import {
  makeBotCollabError,
  fileFailure,
  withKeyedLock,
  type KeyedLock,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";

export const makeBotMemory = (
  deps: {
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  } & Pick<
    ReturnType<typeof makeBotCollabContext>,
    "nowIso" | "store" | "newId" | "ensureHome" | "requireBot" | "todayYmd"
  > &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot">,
) => {
  const {
    nowIso,
    store,
    newId,
    ensureHome,
    requireBot,
    threadManagement,
    todayYmd,
    publishSnapshot,
  } = deps;

  /**
   * One tidy of lines saved before rules and notes were kept apart: a standing rule loses its date,
   * a repeated line is folded into the one it repeats, and a date stuck in the text moves onto the line.
   */
  const normalizeStoredMemory = Effect.fn("BotCollabService.normalizeStoredMemory")(function* (
    bot: BotRecord,
    lines: ReadonlyArray<BotMemoryLineRecord>,
  ) {
    const active = lines.filter((line) => line.kind !== "archived");
    const changes: Array<import("./types.ts").BotMemoryChangeItem> = [];
    const dropped = new Set<string>();
    // The input lines are sorted by creation time and id. Only compare against earlier lines.
    for (const [index, line] of active.entries()) {
      if (dropped.has(line.id)) continue;
      const cleaned = BotHome.stripMemoryDatePrefix(line.text);
      const role = line.protectedRule ? "rule" : "note";
      const same = active
        .slice(0, index)
        .find((other) => !dropped.has(other.id) && memoryTextsOverlap(other.text, cleaned));
      if (same) {
        dropped.add(line.id);
        changes.push({
          op: "archive",
          lineId: line.id,
          text: cleaned,
          previousText: line.text,
          previousKind: line.kind,
          previousTopic: line.topic,
          date: line.date,
          reason: "Folded into an earlier line that says the same thing",
        });
        const merged =
          cleaned.length > BotHome.stripMemoryDatePrefix(same.text).length
            ? cleaned
            : BotHome.stripMemoryDatePrefix(same.text);
        if (merged !== same.text) {
          changes.push({
            op: "merge",
            lineId: same.id,
            text: merged,
            previousText: same.text,
            topic: same.topic,
            previousTopic: same.topic,
            date: same.protectedRule ? null : same.date,
          });
        }
        continue;
      }
      const nextDate = role === "rule" ? null : line.date;
      if (cleaned !== line.text || (role === "rule" && line.date !== null)) {
        changes.push({
          op: "edit",
          lineId: line.id,
          text: cleaned,
          previousText: line.text,
          date: nextDate,
        });
      }
    }
    if (changes.length === 0) return lines;
    const now = yield* nowIso;
    const applied = yield* store.applyMemoryChanges({
      batch: {
        id: yield* newId("botbatch"),
        botId: bot.id,
        source: "upkeep",
        summary: "Tidied memory · split rules from notes and folded repeats",
        threadId: bot.homeThreadId,
        runId: null,
        messageId: null,
        changes,
        revertsBatchId: null,
        createdAt: now,
      },
      now,
    });
    yield* publishMemoryLines(bot);
    return applied.lines;
  });

  /** Seeds DB memory lines from disk Markdown files if empty, keeping DB as single source of truth. */
  const ensureMemorySeeded = Effect.fn("BotCollabService.ensureMemorySeeded")(function* (
    bot: BotRecord,
  ) {
    const existing = yield* store.listMemoryLines(bot.id);
    if (existing.length > 0 || !bot.homeDir) return existing;
    const redact = yield* Effect.promise(() => BotVault.secretRedactor());
    const disk = yield* Effect.tryPromise({
      try: () => BotHome.readDiskMemoryForImport(bot.homeDir, redact),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!disk) return existing;
    const now = yield* nowIso;
    const seeded: Array<BotMemoryLineRecord> = [];
    for (const entry of disk.always) {
      seeded.push({
        id: yield* newId("botmem"),
        botId: bot.id,
        kind: "always",
        topic: null,
        topicTitle: null,
        text: entry.text,
        date: entry.date,
        source: "learned",
        protectedRule: entry.protectedRule,
        sourceQuote: null,
        batchId: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        archiveReason: null,
        archivedFromText: null,
      });
    }
    for (const topic of disk.topics) {
      for (const entry of topic.entries) {
        seeded.push({
          id: yield* newId("botmem"),
          botId: bot.id,
          kind: "topic",
          topic: topic.slug,
          topicTitle: topic.title,
          text: entry.text,
          date: entry.date,
          source: "learned",
          protectedRule: entry.protectedRule,
          sourceQuote: null,
          batchId: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          archiveReason: null,
          archivedFromText: null,
        });
      }
    }
    for (const entry of disk.archived) {
      seeded.push({
        id: yield* newId("botmem"),
        botId: bot.id,
        kind: "archived",
        topic: null,
        topicTitle: null,
        text: entry.text,
        date: entry.date,
        source: "learned",
        protectedRule: false,
        sourceQuote: null,
        batchId: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: now,
        archiveReason: "Imported from archive.md",
        archivedFromText: entry.text,
      });
    }
    if (seeded.length === 0) return existing;
    const stored = yield* store.seedMemoryLinesIfEmpty(bot.id, seeded);
    yield* publishMemoryLines(bot);
    return stored;
  });

  /**
   * A Bot's working habits are memory lines it and its owner can change, not built-in text. They
   * are added once; the batch marks that, so a default the owner dropped does not come back.
   */
  const ensureDefaultRules = Effect.fn("BotCollabService.ensureDefaultRules")(function* (
    bot: BotRecord,
    locale?: string,
  ) {
    const batchId = `botbatch_defaults_${bot.id}`;
    if (BotHome.defaultRules("en").length === 0) return;
    if ((yield* store.getMemoryBatch(batchId)) !== null) return;
    const soul =
      locale !== undefined || !bot.homeDir
        ? ""
        : yield* Effect.tryPromise({
            try: () => BotHome.readBotFiles(bot.homeDir),
            catch: fileFailure("read"),
          }).pipe(
            Effect.map((files) => files.soul),
            Effect.orElseSucceed(() => ""),
          );
    const now = yield* nowIso;
    yield* store.applyMemoryChanges({
      batch: {
        id: batchId,
        botId: bot.id,
        source: "default",
        summary: "Default rules",
        threadId: bot.homeThreadId,
        runId: null,
        messageId: null,
        changes: BotHome.defaultRules(locale ?? (/[\u4e00-\u9fff]/u.test(soul) ? "zh" : "en")).map(
          (text, index) => ({
            op: "add" as const,
            lineId: `botmem_default${String(index).padStart(2, "0")}_${bot.id}`,
            text,
            date: null,
          }),
        ),
        revertsBatchId: null,
        createdAt: now,
      },
      now,
    });
    yield* publishMemoryLines(bot);
  });

  const readBotFiles: BotCollabService["Service"]["readBotFiles"] = Effect.fn(
    "BotCollabService.readBotFiles",
  )(function* (botId) {
    const bot = yield* ensureHome(yield* requireBot(botId));
    yield* normalizeStoredMemory(bot, yield* ensureMemorySeeded(bot));
    if (memoryMirrorStale.has(bot.id)) yield* publishMemoryLines(bot);
    return yield* Effect.tryPromise({
      try: () => BotHome.readBotFiles(bot.homeDir),
      catch: fileFailure("read"),
    });
  });

  const writeBotFiles: BotCollabService["Service"]["writeBotFiles"] = Effect.fn(
    "BotCollabService.writeBotFiles",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    if (
      (input.soul?.length ?? 0) > BotHome.BOT_FILE_MAX_CHARS ||
      (input.memory?.length ?? 0) > BotHome.BOT_FILE_MAX_CHARS
    ) {
      return yield* makeBotCollabError("invalid_request", "That file is too long to save.");
    }
    if (input.memory !== undefined) {
      if (yield* Effect.promise(() => BotVault.containsAnySecret(input.memory!))) {
        return yield* makeBotCollabError(
          "secret_rejected",
          "Memory cannot store passwords, keys, or tokens. Put them in the vault instead.",
        );
      }
    }
    const changedFile = yield* Effect.tryPromise({
      try: () =>
        BotHome.writeBotFiles(bot.homeDir, {
          soul: input.soul,
          memory: input.memory,
          soulChangedAt: input.soulChangedAt,
          memoryChangedAt: input.memoryChangedAt,
        }),
      catch: fileFailure("save"),
    });
    if (changedFile !== null) {
      return yield* makeBotCollabError(
        "bot_files_changed",
        `${changedFile} changed while you were editing it. Reopen the settings to see the new text, then edit again.`,
      );
    }
    return yield* Effect.tryPromise({
      try: () => BotHome.readBotFiles(bot.homeDir),
      catch: fileFailure("read"),
    });
  });

  /** Two lines say the same thing when one holds nearly all of the other's words. */
  const memoryTextsOverlap = (left: string, right: string) => {
    const grams = (value: string) => {
      const chars = value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
      const out = new Set<string>();
      for (let i = 0; i < chars.length - 1; i++) out.add(chars.slice(i, i + 2));
      return out;
    };
    const a = grams(left);
    const b = grams(right);
    if (a.size === 0 || b.size === 0) return false;
    let shared = 0;
    for (const gram of a) if (b.has(gram)) shared += 1;
    const cover = shared / Math.min(a.size, b.size);
    return cover >= 0.8 && shared >= 4;
  };

  const memoryMirrorLocks = new Map<string, KeyedLock>();
  const memoryEditLocks = new Map<string, KeyedLock>();
  // Bots whose files are behind the saved record because the last write failed.
  const memoryMirrorStale = new Set<string>();

  /**
   * Brings MEMORY.md and memory/ in line with the saved record. The record is the authority; the
   * files are a mirror. Writes take turns per Bot and each one re-reads the record just before it
   * writes, so a slow older write can never land after a newer one. Lines the owner added by
   * editing a file are kept in the record first.
   */
  const publishMemoryLines = (bot: { readonly id: string; readonly homeDir: string }) =>
    bot.homeDir === ""
      ? Effect.void
      : withKeyedLock(
          memoryMirrorLocks,
          bot.id,
          Effect.gen(function* () {
            let lines = yield* store.listMemoryLines(bot.id);
            const now = yield* nowIso;
            const redact = yield* Effect.promise(() => BotVault.secretRedactor());
            const edits = yield* Effect.tryPromise({
              try: () => BotHome.collectOwnerMemoryEdits(bot.homeDir, lines, now, redact),
              catch: fileFailure("save"),
            });
            if (edits.editedFiles.length > 0) {
              const additions: Array<import("./types.ts").BotMemoryChangeItem> = [];
              for (const entry of edits.additions) {
                if (lines.some((line) => memoryTextsOverlap(line.text, entry.text))) {
                  continue;
                }
                additions.push({
                  op: "add",
                  lineId: yield* newId("botmem"),
                  text: entry.text,
                  topic: entry.topic,
                  date: entry.date,
                  reason: entry.topicTitle,
                });
              }
              if (additions.length > 0) {
                yield* store.applyMemoryChanges({
                  batch: {
                    id: yield* newId("botbatch"),
                    botId: bot.id,
                    source: "manual",
                    summary: `Kept ${additions.length} ${additions.length === 1 ? "line" : "lines"} added in ${edits.editedFiles.join(", ")}`,
                    threadId: null,
                    runId: null,
                    messageId: null,
                    changes: additions,
                    revertsBatchId: null,
                    createdAt: now,
                  },
                  now,
                });
                lines = yield* store.listMemoryLines(bot.id);
              }
              yield* Effect.promise(() =>
                BotHome.appendUpkeepLog(
                  bot.homeDir,
                  `${now} memory files edited by hand (${edits.editedFiles.join(", ")}): ${additions.length} new lines kept in the saved record, the rest rewritten from it; the edited copies are in memory-owner-edits/`,
                ),
              ).pipe(Effect.ignoreCause({ log: true }));
            }
            yield* Effect.tryPromise({
              try: () => BotHome.syncMemoryFilesFromLines(bot.homeDir, lines),
              catch: fileFailure("save"),
            });
          }),
        ).pipe(
          Effect.retry({ times: 1 }),
          Effect.tap(() => Effect.sync(() => memoryMirrorStale.delete(bot.id))),
          Effect.tapCause(() => Effect.sync(() => memoryMirrorStale.add(bot.id))),
          Effect.ignoreCause({ log: true }),
        );

  /** Whether the turn running now was started by its owner typing, not by a worker, a peer, a schedule or T3. */
  const ownerStartedLatestTurn = Effect.fn("BotCollabService.ownerStartedLatestTurn")(function* (
    homeThreadId: string,
  ) {
    const threadId = ThreadId.make(homeThreadId);
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell?.activeRunId == null) return false;
    const turn = yield* threadManagement
      .getThreadRecords(threadId, ["messages"], {
        messageRunIds: [RunId.make(shell.activeRunId)],
        messageRoles: ["user"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    return ownerStartedTurn(turn?.messages ?? []);
  });

  const memoryAddFromBot: BotCollabService["Service"]["memoryAddFromBot"] = Effect.fn(
    "BotCollabService.memoryAddFromBot",
  )(function* (input) {
    const bot = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!bot || bot.deletedAt !== null) {
      return yield* makeBotCollabError("unauthorized", "Only a Bot may record its own memory.");
    }
    // Text from a worker, a page, a peer or a schedule must not write the Bot's rules, so who
    // started the turn decides, not what the text says.
    const ownerTurn = yield* ownerStartedLatestTurn(bot.homeThreadId);
    const action = input.action ?? "add";
    if (action !== "add") {
      if (!ownerTurn) {
        return yield* makeBotCollabError(
          "invalid_request",
          "Nothing changed: a saved memory line is edited or forgotten only in a turn your owner started.",
        );
      }
      const line = input.lineId ? yield* store.getMemoryLine(bot.id, input.lineId) : null;
      if (!line || line.botId !== bot.id || line.kind === "archived") {
        return yield* makeBotCollabError(
          "invalid_request",
          "lineId is not one of your saved memory lines. Each line's id is in brackets at its end.",
        );
      }
      const changed =
        action === "forget"
          ? yield* forgetMemoryLine({ botId: bot.id, lineId: line.id, fromChat: true })
          : yield* editMemoryLine({
              botId: bot.id,
              lineId: line.id,
              text: input.text ?? "",
              fromChat: true,
            });
      return {
        lineId: line.id,
        batchId: changed.batch.id,
        kind: action === "forget" ? ("forgotten" as const) : line.kind,
      };
    }
    const text = BotHome.stripMemoryDatePrefix(input.text ?? "");
    if (!text) {
      return yield* makeBotCollabError("invalid_request", "Memory line text cannot be empty.");
    }
    if (yield* Effect.promise(() => BotVault.containsAnySecret(text))) {
      return yield* makeBotCollabError(
        "secret_rejected",
        "Secrets, keys, or tokens must NEVER be stored in memory. Use the vault instead.",
      );
    }
    const role = input.kind === "rule" ? "rule" : "note";
    const ensured = yield* ensureHome(bot);
    const suggested = !ownerTurn;
    const outcome = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      Effect.gen(function* () {
        const existing = yield* normalizeStoredMemory(ensured, yield* ensureMemorySeeded(ensured));
        const active = existing.filter((line) => line.kind !== "archived");
        const overlap = active.find((line) => memoryTextsOverlap(line.text, text));
        if (overlap && suggested) {
          return yield* makeBotCollabError(
            "invalid_request",
            "Nothing saved or changed: this turn was not started by your owner, so an existing memory line is not edited.",
          );
        }
        if (overlap) {
          const now = yield* nowIso;
          const batchId = yield* newId("botbatch");
          const topicSlug = input.topic ? BotHome.slugifyTopic(input.topic) : overlap.topic;
          const kind: BotMemoryKind = topicSlug ? "topic" : "always";
          const applied = yield* store.applyMemoryChanges({
            batch: {
              id: batchId,
              botId: bot.id,
              source: "chat",
              summary: `Merged: ${text.slice(0, 60)}`,
              threadId: bot.homeThreadId,
              runId: null,
              messageId: null,
              changes: [
                {
                  op: "merge",
                  lineId: overlap.id,
                  text,
                  previousText: overlap.text,
                  topic: topicSlug,
                  previousTopic: overlap.topic,
                  date: role === "rule" ? null : overlap.date,
                  reason: input.topicTitle?.trim() || topicSlug || undefined,
                },
              ],
              revertsBatchId: null,
              createdAt: now,
            },
            now,
          });
          return {
            changed: true as const,
            result: {
              lineId: overlap.id,
              batchId: applied.batch.id,
              kind,
            },
          };
        }
        if (suggested) {
          const pendingSuggestion = existing.find(
            (line) =>
              line.kind === "archived" &&
              line.archiveReason === BotCollabStore.MEMORY_SUGGESTED_REASON &&
              line.batchId !== null &&
              memoryTextsOverlap(line.text, text),
          );
          if (pendingSuggestion && pendingSuggestion.batchId !== null) {
            return {
              changed: false as const,
              result: {
                lineId: pendingSuggestion.id,
                batchId: pendingSuggestion.batchId,
                kind: "suggested" as const,
                note: "Already offered to your owner and still waiting for their answer; nothing new saved. Do not say it was remembered.",
              },
            };
          }
        }
        const homeShell = yield* threadManagement
          .getThreadShell(ThreadId.make(bot.homeThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        const now = yield* nowIso;
        const today = yield* todayYmd;
        const lineId = yield* newId("botmem");
        const batchId = yield* newId("botbatch");
        const topicSlug = input.topic ? BotHome.slugifyTopic(input.topic) : null;
        const kind: BotMemoryKind = topicSlug ? "topic" : "always";
        const applied = yield* store.applyMemoryChanges({
          batch: {
            id: batchId,
            botId: bot.id,
            source: "chat",
            summary: `${suggested ? "Suggested" : "Remembered"}: ${text.slice(0, 60)}`,
            threadId: bot.homeThreadId,
            runId: homeShell?.activeRunId ?? null,
            messageId: null,
            changes: [
              {
                op: "add",
                lineId,
                text,
                topic: topicSlug,
                date: role === "rule" ? null : today,
                reason: input.topicTitle?.trim() || topicSlug || undefined,
                ...(suggested ? { suggested: true } : {}),
              },
            ],
            revertsBatchId: null,
            createdAt: now,
          },
          now,
        });
        return {
          changed: true as const,
          result: suggested
            ? {
                lineId,
                batchId: applied.batch.id,
                kind: "suggested" as const,
                note: "Not saved yet: this turn was not started by your owner, so the line was only offered to them to keep or dismiss. Do not say it was remembered.",
              }
            : { lineId, batchId: applied.batch.id, kind },
        };
      }),
    );
    if (outcome.changed) {
      yield* publishMemoryLines(ensured);
      yield* publishSnapshot;
    }
    return outcome.result;
  });

  const addMemoryLine: BotCollabService["Service"]["addMemoryLine"] = Effect.fn(
    "BotCollabService.addMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const applied = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      Effect.gen(function* () {
        const existing = yield* ensureMemorySeeded(bot);
        const text = BotHome.stripMemoryDatePrefix(input.text);
        if (!text) {
          return yield* makeBotCollabError("invalid_request", "Memory line text cannot be empty.");
        }
        if (yield* Effect.promise(() => BotVault.containsAnySecret(text))) {
          return yield* makeBotCollabError(
            "secret_rejected",
            "Secrets, keys, or tokens cannot be saved to memory. Put them in the vault instead.",
          );
        }
        const overlap = existing.find(
          (line) => line.kind !== "archived" && memoryTextsOverlap(line.text, text),
        );
        if (overlap) {
          return yield* makeBotCollabError(
            "invalid_request",
            "That is already remembered. Edit the existing line instead of adding it again.",
          );
        }
        // A line the owner types by hand outside a topic is something they want followed.
        const role = (input.kind ?? (input.topic ? "note" : "rule")) === "rule" ? "rule" : "note";
        const now = yield* nowIso;
        const today = yield* todayYmd;
        const topicSlug = input.topic ? BotHome.slugifyTopic(input.topic) : null;
        const lineId = yield* newId("botmem");
        const batchId = yield* newId("botbatch");
        return yield* store.applyMemoryChanges({
          batch: {
            id: batchId,
            botId: bot.id,
            source: "manual",
            summary: `Added: ${text.slice(0, 60)}`,
            threadId: bot.homeThreadId,
            runId: null,
            messageId: null,
            changes: [
              {
                op: "add",
                lineId,
                text,
                topic: topicSlug,
                date: role === "rule" ? null : today,
                reason: input.topicTitle?.trim() || topicSlug || undefined,
              },
            ],
            revertsBatchId: null,
            createdAt: now,
          },
          now,
        });
      }),
    );
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const editMemoryLine: BotCollabService["Service"]["editMemoryLine"] = Effect.fn(
    "BotCollabService.editMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const text = BotHome.stripMemoryDatePrefix(input.text);
    if (!text) {
      return yield* makeBotCollabError("invalid_request", "Memory line text cannot be empty.");
    }
    if (yield* Effect.promise(() => BotVault.containsAnySecret(text))) {
      return yield* makeBotCollabError(
        "secret_rejected",
        "Secrets, keys, or tokens cannot be saved to memory. Put them in the vault instead.",
      );
    }
    // Two edits of one Bot take turns, so the version check and the write cannot be split.
    const applied = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      Effect.gen(function* () {
        const existing = yield* store.getMemoryLine(bot.id, input.lineId);
        if (!existing || (input.fromChat === true && existing.kind === "archived")) {
          return yield* makeBotCollabError("invalid_request", "Memory line was not found.");
        }
        if (
          input.expectedUpdatedAt !== undefined &&
          existing.updatedAt !== input.expectedUpdatedAt
        ) {
          return yield* makeBotCollabError(
            "invalid_state",
            "This memory line changed while you were editing it. Reopen it to see the new text, then edit again.",
          );
        }
        const now = yield* nowIso;
        const topicSlug =
          input.topic === undefined
            ? existing.topic
            : input.topic
              ? BotHome.slugifyTopic(input.topic)
              : null;
        return yield* store.applyMemoryChanges({
          batch: {
            id: yield* newId("botbatch"),
            botId: bot.id,
            source: input.fromChat === true ? "chat" : "manual",
            summary: `Edited: ${text.slice(0, 60)}`,
            threadId: bot.homeThreadId,
            runId: null,
            messageId: null,
            changes: [
              {
                op: "edit",
                lineId: existing.id,
                text,
                previousText: existing.text,
                topic: topicSlug,
                previousTopic: existing.topic,
                previousTopicTitle: existing.topicTitle,
                reason: input.topicTitle?.trim() || topicSlug || undefined,
              },
            ],
            revertsBatchId: null,
            createdAt: now,
          },
          now,
        });
      }),
    );
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const forgetMemoryLine: BotCollabService["Service"]["forgetMemoryLine"] = Effect.fn(
    "BotCollabService.forgetMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const applied = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      Effect.gen(function* () {
        const existing = yield* store.getMemoryLine(bot.id, input.lineId);
        if (!existing || (input.fromChat === true && existing.kind === "archived")) {
          return yield* makeBotCollabError("invalid_request", "Memory line was not found.");
        }
        const now = yield* nowIso;
        const batchId = yield* newId("botbatch");
        return yield* store.applyMemoryChanges({
          batch: {
            id: batchId,
            botId: bot.id,
            source: input.fromChat === true ? "chat" : "manual",
            summary: `Forgot: ${existing.text.slice(0, 60)}`,
            threadId: bot.homeThreadId,
            runId: null,
            messageId: null,
            changes: [
              {
                // Forgetting files the line in the archive word for word; only an archived line is removed.
                op: existing.kind === "archived" ? "forget" : "archive",
                ...(existing.kind === "archived" ? {} : { reason: "Forgotten" }),
                lineId: existing.id,
                text: existing.text,
                previousText: existing.text,
                previousTopic: existing.topic,
                previousKind: existing.kind,
                previousTopicTitle: existing.topicTitle,
                date: existing.date,
                sourceQuote: existing.sourceQuote,
              },
            ],
            revertsBatchId: null,
            createdAt: now,
          },
          now,
        });
      }),
    );
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const restoreMemoryLine: BotCollabService["Service"]["restoreMemoryLine"] = Effect.fn(
    "BotCollabService.restoreMemoryLine",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const applied = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      Effect.gen(function* () {
        const existing = yield* store.getMemoryLine(bot.id, input.lineId);
        if (existing?.kind !== "archived") {
          return yield* makeBotCollabError(
            "invalid_request",
            "No matching archived memory line was found.",
          );
        }
        const now = yield* nowIso;
        const batchId = yield* newId("botbatch");
        return yield* store.applyMemoryChanges({
          batch: {
            id: batchId,
            botId: bot.id,
            source: "manual",
            summary: `Restored: ${existing.text.slice(0, 60)}`,
            threadId: bot.homeThreadId,
            runId: null,
            messageId: null,
            changes: [
              {
                op: "restore",
                lineId: existing.id,
                text: existing.text,
                previousText: existing.text,
                topic: existing.topic,
              },
            ],
            revertsBatchId: null,
            createdAt: now,
          },
          now,
        });
      }),
    );
    yield* publishMemoryLines(bot);
    yield* publishSnapshot;
    return applied;
  });

  const undoMemoryBatch: BotCollabService["Service"]["undoMemoryBatch"] = Effect.fn(
    "BotCollabService.undoMemoryBatch",
  )(function* (input) {
    const bot = yield* ensureHome(yield* requireBot(input.botId));
    const now = yield* nowIso;
    const undoBatchId = yield* newId("botbatch");
    const result = yield* withKeyedLock(
      memoryEditLocks,
      bot.id,
      store.undoMemoryBatch({
        botId: bot.id,
        batchId: input.batchId,
        undoBatchId,
        now,
      }),
    );
    if (!result) {
      return yield* makeBotCollabError(
        "invalid_state",
        "This memory change cannot be undone or was already reverted.",
      );
    }
    yield* publishMemoryLines(bot);
    // If an upkeep timeline card referenced this batch, mark it undone cleanly.
    const snapshot = yield* store.getSnapshot({ coordinatorThreadId: bot.homeThreadId });
    for (const row of snapshot.timelineRecords) {
      if (row.relatedBatchId === input.batchId) {
        yield* store.updateTimelineRecord({
          id: row.id,
          status: "undone",
          now,
        });
      }
    }
    yield* publishSnapshot;
    return result;
  });

  return {
    ensureMemorySeeded,
    ensureDefaultRules,
    readBotFiles,
    writeBotFiles,
    publishMemoryLines,
    memoryAddFromBot,
    addMemoryLine,
    editMemoryLine,
    forgetMemoryLine,
    restoreMemoryLine,
    undoMemoryBatch,
  };
};
